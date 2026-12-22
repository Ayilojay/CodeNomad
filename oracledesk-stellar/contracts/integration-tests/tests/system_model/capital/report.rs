//! Compares the replayed reference with an on-chain snapshot and renders the
//! result for an operator.

use super::journal::{amount, units};
use super::replay::{Finding, Kind, Replay};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

/// What the contracts store for one market.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChainMarket {
    /// Treasury `MarketExposure.amount`.
    #[serde(with = "amount")]
    pub lifetime_spend: i128,
    /// Treasury `NetPosition`.
    #[serde(with = "amount")]
    pub collateral_in: i128,
    #[serde(with = "amount")]
    pub collateral_out: i128,
    /// market-core `Position` of the treasury.
    #[serde(with = "amount")]
    pub yes: i128,
    #[serde(with = "amount")]
    pub no: i128,
    /// The treasury is the market's creator and has not claimed yet.
    pub lp: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub ledger: u32,
    /// Token balance of the treasury.
    #[serde(with = "amount")]
    pub idle: i128,
    /// Treasury `net_exposure()`.
    #[serde(with = "amount")]
    pub net_total: i128,
    pub markets: BTreeMap<String, ChainMarket>,
}

pub struct Report {
    pub findings: Vec<Finding>,
    pub text: String,
}

impl Report {
    pub fn reconciled(&self) -> bool {
        self.findings.iter().all(|f| !f.blocking)
    }
}

const RULES: &str = "\
RULES
  Units      Whole collateral units (1 = 0.0000001). Nothing here is rounded;
             figures show all 7 decimals.
  Lifetime   Sum of seeds and buys, fees included. Sells, claims, redemptions,
             transfers and settlement never lower it.
  Net        max(0, in - out) per market, then summed. Out is the exact
             collateral received from sells, redemptions, pool remainders and
             LP fees. Profit in one market never offsets another.
  Rounding   Only market-core rounds. Void payout: floor((yes + no) / 2), once
             per holder. Seed: the pool's smaller reserve is floored and the
             creator keeps the odd unit.
  Ownership  Capital belongs to the treasury that spent it. Shares received by
             transfer carry no cost. Migration releases this treasury's net
             exposure, keeps its lifetime spend, and gives the successor
             neither.
  Fees       Swept protocol fees are income: they raise idle, not Out.
  Markets    Keyed core#id, because ids restart in every market-core.
  Identity   Operation id = ledger/transaction hash/event index.
  Conflicts  Totals follow market-core cash records. A record that disagrees is
             listed below; no total is adjusted to fit.
";

pub fn reconcile(replay: &Replay, chain: &Snapshot) -> Report {
    let mut findings = replay.findings.clone();
    let mut compare = |scope: &str, what: &str, replayed: String, on_chain: String| {
        if replayed != on_chain {
            findings.push(Finding {
                kind: Kind::Inconsistent,
                op: scope.to_string(),
                detail: format!("{what}: replay {replayed}, chain {on_chain}"),
                blocking: true,
            });
        }
    };

    compare(
        "snapshot",
        "ledger",
        replay.through_ledger.to_string(),
        chain.ledger.to_string(),
    );
    compare("treasury", "idle", units(replay.idle), units(chain.idle));
    compare(
        "treasury",
        "net exposure",
        units(replay.net_total()),
        units(chain.net_total),
    );

    let keys: BTreeSet<&String> = replay.markets.keys().chain(chain.markets.keys()).collect();
    let mut table = String::new();
    for key in keys {
        let r = replay.markets.get(key).cloned().unwrap_or_default();
        let c = chain.markets.get(key).cloned().unwrap_or_default();
        for (what, a, b) in [
            ("lifetime spend", r.lifetime_spend, c.lifetime_spend),
            ("collateral in", r.collateral_in, c.collateral_in),
            ("collateral out", r.collateral_out, c.collateral_out),
            ("YES shares", r.yes, c.yes),
            ("NO shares", r.no, c.no),
        ] {
            compare(key, what, units(a), units(b));
        }
        compare(key, "LP role", r.lp.to_string(), c.lp.to_string());

        let chain_net = (c.collateral_in - c.collateral_out).max(0);
        writeln!(table, "  {key}").unwrap();
        let mut row = |name: &str, a: i128, b: Option<i128>| {
            let b = b.map_or("-".to_string(), units);
            writeln!(table, "    {name:<22}{:>20}{b:>20}", units(a)).unwrap();
        };
        row("lifetime spend", r.lifetime_spend, Some(c.lifetime_spend));
        if r.opening_spend != 0 {
            row("  before this journal", r.opening_spend, None);
        }
        row("in", r.collateral_in, Some(c.collateral_in));
        row("out", r.collateral_out, Some(c.collateral_out));
        row("net exposure", r.net_exposure(), Some(chain_net));
        if r.released != 0 {
            row("released by migration", r.released, None);
        }
        row("YES shares", r.yes, Some(c.yes));
        row("NO shares", r.no, Some(c.no));
        let lp = |held: bool| if held { "held" } else { "none" };
        writeln!(
            table,
            "    {:<22}{:>20}{:>20}",
            "LP role",
            lp(r.lp),
            lp(c.lp)
        )
        .unwrap();
    }

    let blocking = findings.iter().filter(|f| f.blocking).count();
    let quarantined = replay
        .transactions
        .values()
        .filter(|t| t.quarantined)
        .count();
    let mut text = String::new();
    writeln!(text, "CAPITAL RECONCILIATION: {}", replay.treasury).unwrap();
    let status = if blocking == 0 {
        "RECONCILED".to_string()
    } else {
        format!("NOT RECONCILED ({blocking} to resolve)")
    };
    writeln!(text, "Status: {status}").unwrap();
    writeln!(
        text,
        "Through ledger {}: {} transactions, {} capital operations, {} quarantined\n",
        replay.through_ledger,
        replay.transactions.len(),
        replay.operations.len(),
        quarantined
    )
    .unwrap();

    writeln!(text, "FINDINGS").unwrap();
    if findings.is_empty() {
        writeln!(text, "  none").unwrap();
    }
    for f in &findings {
        let kind = match f.kind {
            Kind::Missing => "MISSING",
            Kind::Duplicate => "DUPLICATE",
            Kind::Inconsistent => "INCONSISTENT",
            Kind::OutOfOrder => "OUT OF ORDER",
        };
        let note = if f.blocking {
            ""
        } else {
            " (no action needed)"
        };
        writeln!(text, "  {kind}{note}  {}\n    {}", f.op, f.detail).unwrap();
    }

    writeln!(text, "\nTOTALS{:>40}{:>20}", "REPLAY", "CHAIN").unwrap();
    for (name, a, b) in [
        ("idle", replay.idle, chain.idle),
        ("net exposure", replay.net_total(), chain.net_total),
    ] {
        writeln!(text, "    {name:<22}{:>20}{:>20}", units(a), units(b)).unwrap();
    }
    writeln!(text, "\nMARKETS").unwrap();
    text.push_str(&table);
    write!(text, "\n{RULES}").unwrap();
    Report { findings, text }
}
