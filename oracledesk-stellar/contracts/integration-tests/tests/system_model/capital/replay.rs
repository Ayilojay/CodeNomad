//! The reference model.
//!
//! One rule decides what moves a total: **market-core cash records do, and
//! nothing else does.** The treasury's own accounting events
//! (`TradeAuthorized`, `NetExposureUpdated`) only confirm totals; when they
//! disagree the model reports a finding and keeps its own number. A
//! transaction whose cash side cannot be trusted (missing events, a token flow
//! that does not match, shares the treasury never held) is quarantined whole.

use super::journal::{amount, digest, units, Event, Journal, Resolution, Side, Tx, SCHEMA_VERSION};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const BPS: i128 = 10_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Missing,
    Duplicate,
    Inconsistent,
    OutOfOrder,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Finding {
    pub kind: Kind,
    /// Operation (or transaction) the finding is about.
    pub op: String,
    pub detail: String,
    /// `false` only for an exact redelivery, which changes nothing.
    pub blocking: bool,
}

/// Reference state of one market. Keyed by `core#id`: ids restart in every
/// market-core.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Market {
    /// Everything ever sent into the market. Never decreases.
    #[serde(with = "amount")]
    pub lifetime_spend: i128,
    /// The part of `lifetime_spend` that predates this journal.
    #[serde(with = "amount")]
    pub opening_spend: i128,
    /// Sent in and received back since net accounting (re)started.
    #[serde(with = "amount")]
    pub collateral_in: i128,
    #[serde(with = "amount")]
    pub collateral_out: i128,
    /// Net exposure that left with a migration to a successor treasury.
    #[serde(with = "amount")]
    pub released: i128,
    #[serde(with = "amount")]
    pub yes: i128,
    #[serde(with = "amount")]
    pub no: i128,
    pub lp: bool,
}

impl Market {
    /// `max(0, in - out)`: profit in one market never offsets another.
    pub fn net_exposure(&self) -> i128 {
        (self.collateral_in - self.collateral_out).max(0)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpKind {
    Seed,
    Buy,
    Sell,
    Redeem,
    ClaimRemainder,
    ClaimLpFees,
}

impl OpKind {
    pub fn is_spend(self) -> bool {
        matches!(self, OpKind::Seed | OpKind::Buy)
    }
}

/// An applied capital movement, stored under its operation id.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Op {
    pub market: String,
    pub kind: OpKind,
    #[serde(with = "amount")]
    pub amount: i128,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Seen {
    pub digest: String,
    pub quarantined: bool,
}

/// Complete replay state; also the body of a checkpoint.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Replay {
    pub treasury: String,
    pub active_core: String,
    pub cores: BTreeSet<String>,
    /// `(ledger, tx_index)` of the last transaction consumed.
    pub cursor: Option<(u32, u32)>,
    pub through_ledger: u32,
    #[serde(with = "amount")]
    pub idle: i128,
    pub markets: BTreeMap<String, Market>,
    pub resolutions: BTreeMap<String, Resolution>,
    pub operations: BTreeMap<String, Op>,
    pub transactions: BTreeMap<String, Seen>,
    /// Last known gap between a treasury-reported counter and the model, so
    /// one lost record is reported once and not on every later event.
    pub drift: BTreeMap<String, String>,
    pub findings: Vec<Finding>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Checkpoint {
    schema_version: u32,
    checksum: String,
    state: Replay,
}

/// A market-core cash record waiting for the treasury to account for it.
struct Pending {
    op: String,
    key: String,
    market: u64,
    amount: i128,
    needs_authorization: bool,
}

/// Collateral between the treasury and its market-cores within one
/// transaction, as stated by the token and by market-core.
#[derive(Default)]
struct Flows {
    token_in: i128,
    token_out: i128,
    cash_in: i128,
    cash_out: i128,
}

fn finding(kind: Kind, op: &str, detail: impl Into<String>) -> Finding {
    Finding {
        kind,
        op: op.to_string(),
        detail: detail.into(),
        blocking: true,
    }
}

fn add(total: &mut i128, amount: i128, op: &str) -> Result<(), Finding> {
    *total = total
        .checked_add(amount)
        .ok_or_else(|| finding(Kind::Inconsistent, op, "amount overflows i128"))?;
    Ok(())
}

pub fn market_key(core: &str, market: u64) -> String {
    format!("{core}#{market}")
}

impl Replay {
    /// A treasury with no history. Pre-existing state is supplied by filling
    /// in `markets` and `idle` before the first `run`.
    pub fn new(treasury: &str, core: &str) -> Self {
        Replay {
            treasury: treasury.into(),
            active_core: core.into(),
            cores: BTreeSet::from([core.to_string()]),
            cursor: None,
            through_ledger: 0,
            idle: 0,
            markets: BTreeMap::new(),
            resolutions: BTreeMap::new(),
            operations: BTreeMap::new(),
            transactions: BTreeMap::new(),
            drift: BTreeMap::new(),
            findings: Vec::new(),
        }
    }

    pub fn net_total(&self) -> i128 {
        self.markets.values().map(Market::net_exposure).sum()
    }

    pub fn blocking(&self) -> Vec<&Finding> {
        self.findings.iter().filter(|f| f.blocking).collect()
    }

    pub fn run(&mut self, journal: &Journal) -> Result<(), String> {
        if journal.schema_version != SCHEMA_VERSION {
            return Err(format!(
                "journal schema {} is not {SCHEMA_VERSION}",
                journal.schema_version
            ));
        }
        for tx in &journal.transactions {
            self.ingest(tx);
        }
        self.through_ledger = self.through_ledger.max(journal.through_ledger);
        Ok(())
    }

    /// Consumes one transaction. All or nothing: totals move only when every
    /// cash record in it was applied.
    pub fn ingest(&mut self, tx: &Tx) {
        let id = format!("{}/{}", tx.ledger, tx.tx_hash);
        let content = digest(tx);
        if let Some(seen) = self.transactions.get(&tx.tx_hash) {
            let same = seen.digest == content;
            self.report(Finding {
                kind: if same {
                    Kind::Duplicate
                } else {
                    Kind::Inconsistent
                },
                op: id,
                detail: if same {
                    "transaction delivered again; not applied twice".into()
                } else {
                    "transaction delivered again with different content; first copy kept".into()
                },
                blocking: !same,
            });
            return;
        }
        let position = (tx.ledger, tx.tx_index);
        if self.cursor.is_some_and(|c| position <= c) {
            self.report(finding(
                Kind::OutOfOrder,
                &id,
                "arrived after a later transaction; not applied, replay from an earlier checkpoint",
            ));
            return;
        }

        let mut next = self.clone();
        let quarantined = match check_structure(tx, &id).and_then(|()| next.apply(tx)) {
            Ok(()) => {
                *self = next;
                false
            }
            Err(mut f) => {
                f.detail.push_str("; transaction quarantined");
                self.report(f);
                true
            }
        };
        self.cursor = Some(position);
        self.through_ledger = self.through_ledger.max(tx.ledger);
        self.transactions.insert(
            tx.tx_hash.clone(),
            Seen {
                digest: content,
                quarantined,
            },
        );
    }

    fn report(&mut self, f: Finding) {
        if !self.findings.contains(&f) {
            self.findings.push(f);
        }
    }

    fn apply(&mut self, tx: &Tx) -> Result<(), Finding> {
        let me = self.treasury.clone();
        let mut pending: Option<Pending> = None;
        let mut flows = Flows::default();
        let mut last_core = self.active_core.clone();
        let mut cleared = BTreeSet::new();

        for (i, record) in tx.events.iter().enumerate() {
            let op = tx.op_id(record.index);
            if let Some(core) = self.core_touching_me(&record.event) {
                if !self.cores.contains(core) {
                    return Err(finding(
                        Kind::Inconsistent,
                        &op,
                        format!("market-core {core} was never configured on this treasury"),
                    ));
                }
                last_core = core.to_string();
            }
            match &record.event {
                Event::Transfer { from, to, amount } => {
                    positive(*amount, &op)?;
                    if *to == me {
                        add(&mut self.idle, *amount, &op)?;
                        if self.cores.contains(from) {
                            add(&mut flows.token_in, *amount, &op)?;
                        }
                    }
                    if *from == me {
                        add(&mut self.idle, -*amount, &op)?;
                        if self.cores.contains(to) {
                            add(&mut flows.token_out, *amount, &op)?;
                        }
                    }
                }

                Event::MarketCreated {
                    core,
                    market,
                    creator,
                    seed,
                    yes_bps,
                } if *creator == me => {
                    let (yes, no) = seed_surplus(*seed, *yes_bps, &op)?;
                    let key = market_key(core, *market);
                    self.move_shares(&key, yes, no, &op)?;
                    self.market(&key).lp = true;
                    self.settle_pending(&mut pending);
                    pending =
                        Some(self.cash(&op, core, *market, OpKind::Seed, *seed, &mut flows)?);
                }
                Event::Trade {
                    core,
                    market,
                    trader,
                    side,
                    is_buy,
                    collateral,
                    shares,
                } if *trader == me => {
                    positive(*shares, &op)?;
                    let signed = if *is_buy { *shares } else { -*shares };
                    self.move_side(&market_key(core, *market), *side, signed, &op)?;
                    let kind = if *is_buy { OpKind::Buy } else { OpKind::Sell };
                    self.settle_pending(&mut pending);
                    pending = Some(self.cash(&op, core, *market, kind, *collateral, &mut flows)?);
                }
                Event::MarketResolved {
                    core,
                    market,
                    resolution,
                } => {
                    self.resolutions
                        .insert(market_key(core, *market), *resolution);
                }
                Event::Redeemed {
                    core,
                    market,
                    holder,
                    payout,
                } if *holder == me => {
                    let key = market_key(core, *market);
                    let resolution = *self.resolutions.get(&key).ok_or_else(|| {
                        finding(
                            Kind::Missing,
                            &op,
                            format!("{key} redeemed without a MarketResolved record"),
                        )
                    })?;
                    let m = self.market(&key);
                    let due = settle_value(resolution, m.yes, m.no);
                    if *payout != due {
                        return Err(finding(
                            Kind::Inconsistent,
                            &op,
                            format!("{key} paid {} but the shares held are worth {}", units(*payout), units(due)),
                        ));
                    }
                    (m.yes, m.no) = (0, 0);
                    if *payout != 0 {
                        self.settle_pending(&mut pending);
                        pending = Some(self.cash(
                            &op,
                            core,
                            *market,
                            OpKind::Redeem,
                            *payout,
                            &mut flows,
                        )?);
                    }
                }
                Event::PoolRemainderClaimed {
                    core,
                    market,
                    creator,
                    payout,
                } if *creator == me => {
                    let key = market_key(core, *market);
                    self.require_lp(&key, &op)?;
                    self.market(&key).lp = false;
                    if *payout != 0 {
                        self.settle_pending(&mut pending);
                        pending = Some(self.cash(
                            &op,
                            core,
                            *market,
                            OpKind::ClaimRemainder,
                            *payout,
                            &mut flows,
                        )?);
                    }
                }
                Event::LpFeesClaimed {
                    core,
                    market,
                    creator,
                    amount,
                } if *creator == me => {
                    self.require_lp(&market_key(core, *market), &op)?;
                    self.settle_pending(&mut pending);
                    pending = Some(self.cash(
                        &op,
                        core,
                        *market,
                        OpKind::ClaimLpFees,
                        *amount,
                        &mut flows,
                    )?);
                }
                // Protocol fees are income, not a return of capital: they
                // raise the idle balance and leave exposure alone.
                Event::FeesSweptTo {
                    recipient, amount, ..
                } if *recipient == me => add(&mut flows.cash_in, *amount, &op)?,

                // Ownership moves; no collateral does, so neither lifetime
                // spend nor net exposure changes here.
                Event::PositionTransferred {
                    core,
                    market,
                    from,
                    to,
                    side,
                    amount,
                } => {
                    positive(*amount, &op)?;
                    let key = market_key(core, *market);
                    if *from == me {
                        self.move_side(&key, *side, -*amount, &op)?;
                    }
                    if *to == me {
                        self.move_side(&key, *side, *amount, &op)?;
                    }
                }
                Event::LpTransferred {
                    core,
                    market,
                    from,
                    to,
                } => {
                    let key = market_key(core, *market);
                    if *from == me {
                        self.require_lp(&key, &op)?;
                        self.market(&key).lp = false;
                    }
                    if *to == me {
                        self.market(&key).lp = true;
                    }
                }

                Event::TradeAuthorized {
                    treasury,
                    market,
                    amount,
                    market_total,
                } if *treasury == me => match &mut pending {
                    Some(p)
                        if p.needs_authorization && p.market == *market && p.amount == *amount =>
                    {
                        p.needs_authorization = false;
                        let key = p.key.clone();
                        let expected = self.market(&key).lifetime_spend;
                        self.confirm(&op, &format!("lifetime:{key}"), *market_total, expected);
                    }
                    _ => self.report(finding(
                        Kind::Missing,
                        &op,
                        format!("TradeAuthorized for market {market}, amount {}, has no matching market-core record", units(*amount)),
                    )),
                },
                Event::NetExposureUpdated {
                    treasury,
                    market,
                    net_market,
                    net_total,
                } if *treasury == me => {
                    let migrating = tx.events[i..].iter().any(|r| {
                        matches!(&r.event, Event::MarketMigrated { treasury, market: m, .. }
                            if *treasury == me && m == market)
                    });
                    let key = if pending.as_ref().is_some_and(|p| p.market == *market) {
                        let p = pending.take().expect("checked above");
                        self.require_authorized(&p);
                        p.key
                    } else if migrating {
                        let key = market_key(&last_core, *market);
                        self.release(&key);
                        cleared.insert(*market);
                        key
                    } else {
                        self.report(finding(
                            Kind::Missing,
                            &op,
                            format!("NetExposureUpdated for market {market} has no matching market-core record"),
                        ));
                        continue;
                    };
                    let expected = self.market(&key).net_exposure();
                    self.confirm(&op, &format!("net:{key}"), *net_market, expected);
                    self.confirm(&op, "net:total", *net_total, self.net_total());
                }
                Event::MarketMigrated {
                    treasury, market, ..
                } if *treasury == me => {
                    let key = market_key(&last_core, *market);
                    if !cleared.remove(market) {
                        self.report(finding(
                            Kind::Missing,
                            &op,
                            format!("{key} migrated without a NetExposureUpdated record"),
                        ));
                        self.release(&key);
                    }
                    let m = self.market(&key);
                    if m.yes != 0 || m.no != 0 || m.lp {
                        return Err(finding(
                            Kind::Inconsistent,
                            &op,
                            format!("{key} migrated but its transfers do not cover the holdings"),
                        ));
                    }
                }
                Event::ConfigExecuted { treasury, core } if *treasury == me => {
                    self.active_core = core.clone();
                    self.cores.insert(core.clone());
                }

                _ => {}
            }
        }
        self.settle_pending(&mut pending);

        let id = format!("{}/{}", tx.ledger, tx.tx_hash);
        if flows.token_in != flows.cash_in || flows.token_out != flows.cash_out {
            return Err(finding(
                Kind::Inconsistent,
                &id,
                format!(
                    "token moved {} in / {} out but market-core recorded {} in / {} out",
                    units(flows.token_in),
                    units(flows.token_out),
                    units(flows.cash_in),
                    units(flows.cash_out)
                ),
            ));
        }
        if self.idle < 0 {
            return Err(finding(
                Kind::Inconsistent,
                &id,
                "idle balance would be negative",
            ));
        }
        Ok(())
    }

    /// The emitting core, when the event changes something this treasury owns.
    fn core_touching_me<'a>(&self, event: &'a Event) -> Option<&'a str> {
        let me = &self.treasury;
        match event {
            Event::MarketCreated {
                core, creator: who, ..
            }
            | Event::Trade {
                core, trader: who, ..
            }
            | Event::Redeemed {
                core, holder: who, ..
            }
            | Event::PoolRemainderClaimed {
                core, creator: who, ..
            }
            | Event::LpFeesClaimed {
                core, creator: who, ..
            }
            | Event::PositionTransferred {
                core, from: who, ..
            }
            | Event::LpTransferred {
                core, from: who, ..
            } if who == me => Some(core),
            _ => None,
        }
    }

    fn market(&mut self, key: &str) -> &mut Market {
        self.markets.entry(key.to_string()).or_default()
    }

    /// Books one market-core cash record: the only place totals move.
    fn cash(
        &mut self,
        op: &str,
        core: &str,
        market: u64,
        kind: OpKind,
        amount: i128,
        flows: &mut Flows,
    ) -> Result<Pending, Finding> {
        positive(amount, op)?;
        let key = market_key(core, market);
        let m = self.market(&key);
        if kind.is_spend() {
            add(&mut m.lifetime_spend, amount, op)?;
            add(&mut m.collateral_in, amount, op)?;
            add(&mut flows.cash_out, amount, op)?;
        } else {
            add(&mut m.collateral_out, amount, op)?;
            add(&mut flows.cash_in, amount, op)?;
        }
        let previous = self.operations.insert(
            op.to_string(),
            Op {
                market: key.clone(),
                kind,
                amount,
            },
        );
        assert!(previous.is_none(), "operation {op} applied twice");
        Ok(Pending {
            op: op.to_string(),
            key,
            market,
            amount,
            needs_authorization: kind.is_spend(),
        })
    }

    fn require_authorized(&mut self, p: &Pending) {
        if p.needs_authorization {
            self.report(finding(
                Kind::Missing,
                &p.op,
                format!("{}: spend has no TradeAuthorized record", p.key),
            ));
        }
    }

    /// Closes a cash record that the treasury never accounted for.
    fn settle_pending(&mut self, pending: &mut Option<Pending>) {
        if let Some(p) = pending.take() {
            self.require_authorized(&p);
            self.report(finding(
                Kind::Missing,
                &p.op,
                format!(
                    "{}: {} moved but the treasury emitted no NetExposureUpdated",
                    p.key,
                    units(p.amount)
                ),
            ));
        }
    }

    /// Compares a treasury-reported counter with the model without changing
    /// the model.
    fn confirm(&mut self, op: &str, counter: &str, reported: i128, expected: i128) {
        let gap = (reported - expected).to_string();
        let known = self.drift.get(counter).map_or("0", String::as_str);
        if gap == known {
            return;
        }
        self.drift.insert(counter.to_string(), gap);
        self.report(finding(
            Kind::Inconsistent,
            op,
            format!(
                "{counter}: treasury reports {}, replay gives {}",
                units(reported),
                units(expected)
            ),
        ));
    }

    fn release(&mut self, key: &str) {
        let m = self.market(key);
        m.released += m.net_exposure();
        (m.collateral_in, m.collateral_out) = (0, 0);
    }

    fn require_lp(&mut self, key: &str, op: &str) -> Result<(), Finding> {
        if self.market(key).lp {
            return Ok(());
        }
        Err(finding(
            Kind::Inconsistent,
            op,
            format!("{key}: LP role used but not held"),
        ))
    }

    fn move_side(&mut self, key: &str, side: Side, delta: i128, op: &str) -> Result<(), Finding> {
        match side {
            Side::Yes => self.move_shares(key, delta, 0, op),
            Side::No => self.move_shares(key, 0, delta, op),
        }
    }

    fn move_shares(&mut self, key: &str, yes: i128, no: i128, op: &str) -> Result<(), Finding> {
        let m = self.market(key);
        add(&mut m.yes, yes, op)?;
        add(&mut m.no, no, op)?;
        if m.yes < 0 || m.no < 0 {
            return Err(finding(
                Kind::Inconsistent,
                op,
                format!("{key}: more shares left than were held"),
            ));
        }
        Ok(())
    }

    /// Properties that must hold in every reachable state, re-derived from
    /// the operation log rather than from the running totals.
    pub fn assert_invariants(&self) {
        let mut spent: BTreeMap<&str, i128> = BTreeMap::new();
        for op in self.operations.values().filter(|o| o.kind.is_spend()) {
            *spent.entry(&op.market).or_default() += op.amount;
        }
        for (key, m) in &self.markets {
            assert_eq!(
                m.lifetime_spend,
                m.opening_spend + spent.get(key.as_str()).unwrap_or(&0),
                "{key}: lifetime spend is exactly the sum of its spends"
            );
            assert!(
                m.net_exposure() <= m.lifetime_spend,
                "{key}: net <= lifetime"
            );
            assert!(
                m.released + m.collateral_in <= m.lifetime_spend,
                "{key}: released and deployed capital was all spent"
            );
            assert!(
                m.collateral_in >= 0 && m.collateral_out >= 0 && m.yes >= 0 && m.no >= 0,
                "{key}: no negative balance"
            );
        }
        assert!(self.idle >= 0, "idle >= 0");
    }

    pub fn checkpoint(&self) -> String {
        serde_json::to_string_pretty(&Checkpoint {
            schema_version: SCHEMA_VERSION,
            checksum: digest(self),
            state: self.clone(),
        })
        .expect("checkpoint serializes")
    }

    /// Refuses a torn, edited or foreign checkpoint instead of resuming from
    /// totals nobody can vouch for.
    pub fn resume(checkpoint: &str) -> Result<Self, String> {
        let c: Checkpoint =
            serde_json::from_str(checkpoint).map_err(|e| format!("unreadable checkpoint: {e}"))?;
        if c.schema_version != SCHEMA_VERSION {
            return Err(format!(
                "checkpoint schema {} is not {SCHEMA_VERSION}",
                c.schema_version
            ));
        }
        if digest(&c.state) != c.checksum {
            return Err("checkpoint checksum mismatch".into());
        }
        Ok(c.state)
    }
}

fn check_structure(tx: &Tx, id: &str) -> Result<(), Finding> {
    let mut seen = BTreeSet::new();
    for r in &tx.events {
        if !seen.insert(r.index) {
            return Err(finding(
                Kind::Duplicate,
                id,
                format!("event index {} appears twice", r.index),
            ));
        }
    }
    let missing: Vec<u32> = (0..tx.event_count).filter(|i| !seen.contains(i)).collect();
    if !missing.is_empty() {
        return Err(finding(
            Kind::Missing,
            id,
            format!("event indexes {missing:?} of {} are absent", tx.event_count),
        ));
    }
    if tx.events.len() != tx.event_count as usize {
        return Err(finding(
            Kind::Inconsistent,
            id,
            format!("holds events beyond its count of {}", tx.event_count),
        ));
    }
    if tx.events.windows(2).any(|w| w[0].index > w[1].index) {
        return Err(finding(
            Kind::OutOfOrder,
            id,
            "events are not in index order",
        ));
    }
    Ok(())
}

fn positive(amount: i128, op: &str) -> Result<(), Finding> {
    if amount > 0 {
        return Ok(());
    }
    Err(finding(
        Kind::Inconsistent,
        op,
        format!("amount {} is not positive", units(amount)),
    ))
}

/// market-core `settle_value`: the only rounding on a payout. A void pays half
/// a unit per share, floored once on the holder's combined shares.
pub fn settle_value(resolution: Resolution, yes: i128, no: i128) -> i128 {
    match resolution {
        Resolution::Yes => yes,
        Resolution::No => no,
        Resolution::Void => (yes + no) / 2,
    }
}

/// Shares the creator keeps when seeding away from 50% (market-core
/// `seed_reserves`). No event states them. The pool's smaller reserve is
/// floored, so the odd unit goes to the creator.
fn seed_surplus(seed: i128, yes_bps: u32, op: &str) -> Result<(i128, i128), Finding> {
    let p = i128::from(yes_bps);
    let bad = || finding(Kind::Inconsistent, op, "invalid seed terms");
    if seed <= 0 || p <= 0 || p >= BPS {
        return Err(bad());
    }
    let keep = |num: i128, den: i128| {
        seed.checked_mul(num)
            .map(|x| seed - x / den)
            .ok_or_else(bad)
    };
    if p >= BPS / 2 {
        Ok((keep(BPS - p, p)?, 0))
    } else {
        Ok((0, keep(p, BPS - p)?))
    }
}
