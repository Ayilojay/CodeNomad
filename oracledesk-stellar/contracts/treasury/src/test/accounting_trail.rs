//! Accounting trail tests. Every scenario drives the real contract, captures
//! the `AccountingRecord` events as XDR and checks, record by record, that the
//! trail is gapless and adds up to the contract's own balances.
//!
//! The captured trails are also the event-replay fixtures of the off-chain
//! reconciler (`agents/accounting`): `contracts/treasury/fixtures/accounting`.
//! A scenario that no longer matches its committed fixture fails here, so the
//! two sides cannot drift apart. After an intended change, regenerate with
//!
//! ```text
//! UPDATE_FIXTURES=1 cargo test -p treasury accounting_trail
//! ```

use super::*;
use crate::accounting::AccountingState;
use soroban_sdk::{
    symbol_short,
    xdr::{ContractEvent, ContractEventBody, Limits, ScVal, WriteXdr},
    Map, TryFromVal,
};
use std::{format, string::String as StdString, vec::Vec as StdVec};

const USDC: i128 = 10_000_000;

fn base64(bytes: &[u8]) -> StdString {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = StdString::new();
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() {
                out.push(T[(n >> (18 - 6 * i)) as usize & 63] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

fn xdr64(v: &ScVal) -> StdString {
    base64(&WriteXdr::to_xdr(v, Limits::none()).unwrap())
}

/// A decoded `AccountingRecord`.
#[derive(Clone, Debug)]
struct Rec {
    op_id: u64,
    kind: StdString,
    delta: Balances,
    booked: Balances,
    realized_pnl: i128,
    legs: StdVec<(u64, i128)>,
    party: Option<Address>,
    ticket_id: u64,
}

fn decode(env: &Env, event: &ContractEvent) -> Option<Rec> {
    let ContractEventBody::V0(body) = &event.body;
    let is_record = matches!(body.topics.first(), Some(ScVal::Symbol(s)) if s.0.as_slice() == b"accounting_record");
    if !is_record {
        return None;
    }
    let val = |v: &ScVal| Val::try_from_val(env, v).unwrap();
    let data = Map::<Symbol, Val>::try_from_val(env, &val(&body.data)).unwrap();
    let field = |name: &str| data.get(Symbol::new(env, name)).unwrap();
    let ScVal::Symbol(kind) = &body.topics[2] else {
        panic!("kind topic must be a symbol")
    };
    Some(Rec {
        op_id: u64::try_from_val(env, &val(&body.topics[1])).unwrap(),
        kind: StdString::from_utf8(kind.0.to_vec()).unwrap(),
        delta: Balances::try_from_val(env, &field("delta")).unwrap(),
        booked: Balances::try_from_val(env, &field("booked")).unwrap(),
        realized_pnl: i128::try_from_val(env, &field("realized_pnl")).unwrap(),
        legs: Vec::<(u64, i128)>::try_from_val(env, &field("legs"))
            .unwrap()
            .iter()
            .collect(),
        party: Option::<Address>::try_from_val(env, &field("party")).unwrap(),
        ticket_id: u64::try_from_val(env, &field("ticket_id")).unwrap(),
    })
}

/// Collects the treasury's records, one ledger per step.
struct Trail {
    f: Fixture,
    records: StdVec<Rec>,
    json: StdVec<StdString>,
}

impl Trail {
    fn new(f: Fixture) -> Trail {
        let genesis = f.genesis_events.clone();
        let mut t = Trail {
            f,
            records: StdVec::new(),
            json: StdVec::new(),
        };
        t.absorb(&genesis);
        t
    }

    /// Closes a ledger, runs one invocation and collects what it recorded.
    fn step<R>(&mut self, call: impl FnOnce(&Fixture) -> R) -> R {
        let sequence = self.f.env.ledger().sequence() + 1;
        self.f.env.ledger().set_sequence_number(sequence);
        self.f
            .env
            .ledger()
            .set_timestamp(self.f.env.ledger().timestamp() + 5);
        let out = call(&self.f);
        let events = self
            .f
            .env
            .events()
            .all()
            .filter_by_contract(&self.f.treasury_id)
            .events()
            .to_vec();
        self.absorb(&events);
        out
    }

    fn absorb(&mut self, events: &[ContractEvent]) {
        let env = &self.f.env;
        let ledger = env.ledger().sequence();
        let closed_at = env.ledger().timestamp();
        for (index, event) in events.iter().enumerate() {
            let Some(rec) = decode(env, event) else {
                continue;
            };
            let ContractEventBody::V0(body) = &event.body;
            let topics: StdVec<StdString> = body
                .topics
                .iter()
                .map(|t| format!("\"{}\"", xdr64(t)))
                .collect();
            // Same shape as an RPC event id: TOID (ledger, tx 1, op 0), index.
            self.json.push(format!(
                "    {{\"id\": \"{:019}-{index:010}\", \"ledger\": {ledger}, \"closedAt\": {closed_at}, \"topic\": [{}], \"value\": \"{}\"}}",
                (ledger as u64) << 32 | 1 << 12,
                topics.join(", "),
                xdr64(&body.data),
            ));
            self.records.push(rec);
        }
    }

    fn kinds(&self) -> StdVec<&str> {
        self.records.iter().map(|r| r.kind.as_str()).collect()
    }

    fn last(&self) -> &Rec {
        self.records.last().unwrap()
    }

    /// The replay invariants an indexer relies on.
    fn verify(&self) -> AccountingState {
        let mut booked = Balances::default();
        let mut pnl = 0i128;
        for (i, r) in self.records.iter().enumerate() {
            assert_eq!(r.op_id, i as u64 + 1, "ids must be gapless");
            booked.liquid += r.delta.liquid;
            booked.yield_principal += r.delta.yield_principal;
            booked.shares += r.delta.shares;
            booked.queue_reserved += r.delta.queue_reserved;
            pnl += r.realized_pnl;
            assert_eq!(r.booked, booked, "op {} ({})", r.op_id, r.kind);
            if !r.legs.is_empty() {
                let legs: i128 = r.legs.iter().map(|l| l.1).sum();
                let expected = if r.kind == "pnl" {
                    r.realized_pnl
                } else {
                    r.delta.liquid
                };
                assert_eq!(legs, expected, "op {} ({})", r.op_id, r.kind);
            }
        }
        let state = self.f.treasury.accounting_checkpoint().state;
        assert_eq!(state.last_op_id, self.records.len() as u64);
        assert_eq!(state.booked, booked);
        assert_eq!(state.realized_pnl, pnl);
        state
    }

    /// `verify`, and nothing moved since the last record.
    fn verify_reconciled(&self) {
        let state = self.verify();
        let cp = self.f.treasury.accounting_checkpoint();
        assert_eq!(state.booked, cp.actual);
        assert_eq!(cp.actual.liquid, self.f.treasury.liquid_capital());
        assert_eq!(cp.actual.shares, self.f.treasury.total_shares());
        assert_eq!(cp.actual.queue_reserved, self.f.treasury.queue_reserved());
    }

    /// Compares with (or, under `UPDATE_FIXTURES`, writes) the fixture.
    fn check_fixture(&self, name: &str, about: &str) {
        let env = &self.f.env;
        let cp: Val = self.f.treasury.accounting_checkpoint().into_val(env);
        let id: ScVal = ScVal::try_from_val(env, &self.f.treasury_id.to_val()).unwrap();
        let text = format!(
            "{{\n  \"scenario\": \"{name}\",\n  \"about\": \"{about}\",\n  \"contract\": \"{}\",\n  \"events\": [\n{}\n  ],\n  \"checkpoint\": \"{}\"\n}}\n",
            xdr64(&id),
            self.json.join(",\n"),
            xdr64(&ScVal::try_from_val(env, &cp).unwrap()),
        );
        let path = format!(
            "{}/fixtures/accounting/{name}.json",
            env!("CARGO_MANIFEST_DIR")
        );
        if std::env::var_os("UPDATE_FIXTURES").is_some() {
            std::fs::write(&path, text).unwrap();
            return;
        }
        let committed = std::fs::read_to_string(&path).unwrap_or_default();
        assert!(
            committed == text,
            "{path} no longer matches the contract; if intended, run \
             `UPDATE_FIXTURES=1 cargo test -p treasury accounting_trail`"
        );
    }
}

fn seed_market(f: &Fixture, tag: u8) -> u64 {
    f.treasury.agent_create_market(
        &f.agent,
        &BytesN::from_array(&f.env, &[tag; 32]),
        &BytesN::from_array(&f.env, &[tag + 100; 32]),
        &String::from_str(&f.env, "ipfs://seeded"),
        &Category::Crypto,
        &MARKET_CLOSE,
        &(100 * USDC),
        &5000u32,
    )
}

fn donate(f: &Fixture, amount: i128) {
    StellarAssetClient::new(&f.env, &f.token).mint(&f.treasury_id, &amount);
}

/// Accrues fees in `market_id` by trading as an outsider.
fn outside_trade(f: &Fixture, market_id: u64) {
    let trader = Address::generate(&f.env);
    StellarAssetClient::new(&f.env, &f.token).mint(&trader, &(10 * USDC));
    f.market_core
        .buy(&trader, &market_id, &Outcome::No, &(10 * USDC), &0);
}

#[test]
fn lifecycle_links_every_flow_to_the_balances() {
    let f = fixture_with_caps(100 * USDC, 200 * USDC, 400 * USDC);
    f.market_core.set_protocol_fee_share_bps(&5_000);
    let pool = f.env.register(MockBlendPool, ());
    let mut t = Trail::new(f);
    assert_eq!(t.kinds(), ["genesis"]);
    assert_eq!(t.last().party, Some(t.f.admin.clone()));

    let alice = Address::generate(&t.f.env);
    StellarAssetClient::new(&t.f.env, &t.f.token).mint(&alice, &(100 * USDC));
    t.step(|f| f.treasury.deposit(&alice, &(100 * USDC)));

    // Trading, with a market the treasury seeds itself.
    let market = t.f.market_id;
    t.step(|f| {
        f.treasury
            .agent_buy(&f.agent, &market, &Outcome::Yes, &(30 * USDC), &0)
    });
    t.step(|f| {
        f.treasury
            .agent_sell(&f.agent, &market, &Outcome::Yes, &(10 * USDC), &i128::MAX)
    });
    let seeded = t.step(|f| seed_market(f, 1));
    outside_trade(&t.f, seeded);

    // Blend: supply, admin recall, and interest on top of the principal.
    t.step(|f| f.treasury.set_yield_venue(&pool, &(700 * USDC)));
    t.step(|f| f.treasury.allocate_to_yield(&(500 * USDC)));
    t.step(|f| f.treasury.recall_from_yield(&(100 * USDC)));
    StellarAssetClient::new(&t.f.env, &t.f.token).mint(&pool, &(7 * USDC));

    // Fees: the LP share, the protocol share, and one that anyone swept
    // straight into the treasury without a treasury call.
    t.step(|f| f.treasury.agent_claim_lp_fees(&f.agent, &seeded));
    assert_eq!(t.last().kind, "lp_fee");
    t.step(|f| f.treasury.collect_market_fees(&seeded));
    assert_eq!(t.last().kind, "protocol_fee");
    t.f.market_core.sweep_fees(&market);
    t.step(|f| {
        f.treasury
            .agent_buy(&f.agent, &market, &Outcome::No, &(5 * USDC), &0)
    });
    let n = t.records.len();
    assert_eq!(t.records[n - 2].kind, "unattributed");
    assert!(t.records[n - 2].delta.liquid > 0);
    assert_eq!(t.records[n - 1].kind, "buy");

    // The admin recalls a payment larger than what is liquid (JIT recall),
    // then the principal in full plus the interest.
    let liquid = t.f.treasury.liquid_capital();
    let treasurer = Address::generate(&t.f.env);
    t.step(|f| f.treasury.withdraw(&treasurer, &(liquid + 20 * USDC)));
    let n = t.records.len();
    assert_eq!(t.records[n - 2].kind, "yield_recall");
    assert_eq!(t.records[n - 1].kind, "admin_withdraw");
    let principal = t.f.treasury.capital_breakdown().yield_principal;
    t.step(|f| f.treasury.recall_from_yield(&(principal + 7 * USDC)));
    assert_eq!(t.last().delta.yield_principal, -principal);
    assert_eq!(t.last().delta.liquid, principal + 7 * USDC);

    // Lock liquidity away so a withdrawal has to queue.
    let free = t.f.treasury.liquid_capital();
    t.step(|f| f.treasury.withdraw(&treasurer, &(free - USDC)));
    let half = t.f.treasury.shares_of(&alice) / 2;
    let (paid, ticket) = t.step(|f| f.treasury.request_withdraw(&alice, &half));
    assert!(paid >= 0 && ticket != 0);
    assert_eq!(t.last().ticket_id, ticket);
    assert!(t.last().delta.queue_reserved > 0);

    // Settlement: redemption, LP remainder and realized PnL.
    t.f.env.ledger().set_timestamp(MARKET_CLOSE);
    for m in [market, seeded] {
        t.f.market_core.resolve(&m, &Outcome::Yes);
        t.step(|f| f.treasury.settle_market(&f.agent, &m));
        assert_eq!(t.last().kind, "pnl");
        assert_eq!(
            t.last().realized_pnl,
            t.f.treasury.market_pnl(&m).proceeds - t.f.treasury.market_pnl(&m).cost
        );
    }
    t.step(|f| f.treasury.claim_withdraw(&ticket));
    assert_eq!(t.last().kind, "claim");
    assert_eq!(t.last().party, Some(alice.clone()));

    t.step(|f| f.treasury.set_paused(&true));
    let rest = t.f.treasury.shares_of(&alice);
    t.step(|f| f.treasury.emergency_withdraw(&alice, &rest));
    assert_eq!(t.last().kind, "emergency_withdraw");

    t.verify_reconciled();
    t.check_fixture(
        "lifecycle",
        "Deposits, trading, fees, Blend, settlement and withdrawals of a new treasury",
    );
}

/// A treasury upgraded from code without a trail: funds, shares and open
/// positions exist, records do not.
#[test]
fn upgraded_treasury_opens_with_an_explicit_baseline() {
    let f = fixture_with_caps(100 * USDC, 200 * USDC, 400 * USDC);
    f.treasury
        .agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(30 * USDC), &0);
    f.env.as_contract(&f.treasury_id, || {
        f.env.storage().instance().remove(&symbol_short!("ACCT"));
    });
    let before = f.treasury.accounting_checkpoint();
    assert_eq!(before.state.last_op_id, 0);

    let mut t = Trail::new(f);
    t.records.clear();
    t.json.clear();
    let bob = Address::generate(&t.f.env);
    StellarAssetClient::new(&t.f.env, &t.f.token).mint(&bob, &(50 * USDC));
    t.step(|f| f.treasury.deposit(&bob, &(50 * USDC)));
    assert_eq!(t.kinds(), ["baseline", "deposit"]);
    // Everything held before the first recorded operation, not after it.
    assert_eq!(t.records[0].delta, before.actual);
    assert_eq!(t.records[0].party, None);

    // The market bought before the upgrade settles after it, so its realized
    // PnL includes a cost the trail never saw.
    let market = t.f.market_id;
    t.f.env.ledger().set_timestamp(MARKET_CLOSE);
    t.f.market_core.resolve(&market, &Outcome::Yes);
    t.step(|f| f.treasury.redeem(&f.agent, &market));
    let shares = t.f.treasury.shares_of(&bob);
    t.step(|f| f.treasury.request_withdraw(&bob, &shares));

    t.verify_reconciled();
    t.check_fixture(
        "migration",
        "Treasury upgraded with funds and an open position: starts at a baseline record",
    );
}

/// `redeem_many` pays the treasury without booking per-market proceeds, so a
/// later `realize` reports the full cost as a loss. The trail keeps both
/// facts, which is how the reconciler exposes the mismatch.
#[test]
fn batch_redemption_is_recorded_per_market() {
    let f = fixture_with_caps(100 * USDC, 200 * USDC, 400 * USDC);
    let second = extra_market(&f, 77);
    let mut t = Trail::new(f);
    let first = t.f.market_id;
    for m in [first, second] {
        t.step(|f| {
            f.treasury
                .agent_buy(&f.agent, &m, &Outcome::Yes, &(20 * USDC), &0)
        });
    }
    t.f.env.ledger().set_timestamp(MARKET_CLOSE);
    for m in [first, second] {
        t.f.market_core.resolve(&m, &Outcome::Yes);
    }
    let ids = Vec::from_array(&t.f.env, [first, second]);
    let result = t.step(|f| f.treasury.redeem_many(&f.agent, &ids));
    assert_eq!(t.last().kind, "redeem_batch");
    assert_eq!(t.last().delta.liquid, result.total);
    assert_eq!(t.last().legs.len(), 2);

    // Nothing left to pay: no empty record.
    let n = t.records.len();
    t.step(|f| f.treasury.redeem_many(&f.agent, &ids));
    assert_eq!(t.records.len(), n);

    t.step(|f| f.treasury.realize(&first));
    assert_eq!(t.last().realized_pnl, -20 * USDC);

    t.verify_reconciled();
    t.check_fixture(
        "batch_redeem",
        "Batch redemption whose proceeds the realized PnL of market 1 misses",
    );
}

/// Collateral that arrived after the last record is not booked yet: the
/// checkpoint must show the difference instead of hiding it.
#[test]
fn unbooked_transfer_shows_up_in_the_checkpoint() {
    let mut t = Trail::new(fixture());
    donate(&t.f, 3 * USDC);
    let cp = t.f.treasury.accounting_checkpoint();
    assert_eq!(cp.actual.liquid - cp.state.booked.liquid, 3 * USDC);
    t.verify();
    t.check_fixture(
        "unbooked_transfer",
        "Collateral sent straight to the contract after the last record",
    );

    // The next operation books it on its own, leaving that record's delta
    // as what the operation itself moved.
    let to = Address::generate(&t.f.env);
    t.step(|f| f.treasury.withdraw(&to, &USDC));
    assert_eq!(t.kinds(), ["genesis", "unattributed", "admin_withdraw"]);
    assert_eq!(t.records[1].delta, Balances::liquid(3 * USDC));
    assert_eq!(t.last().delta, Balances::liquid(-USDC));
    t.verify_reconciled();
}

#[test]
fn blend_underpayment_is_booked_as_received() {
    let f = fixture();
    let pool = f.env.register(MockBlendPool, ());
    let mut t = Trail::new(f);
    t.step(|f| f.treasury.set_yield_venue(&pool, &(200 * USDC)));
    t.step(|f| f.treasury.allocate_to_yield(&(100 * USDC)));
    t.f.env.as_contract(&pool, || {
        t.f.env.storage().instance().set(&101u32, &true);
    });
    t.step(|f| f.treasury.recall_from_yield(&(40 * USDC)));
    // The pool sent one stroop less than the principal it released.
    assert_eq!(t.last().delta.liquid, 40 * USDC - 1);
    assert_eq!(t.last().delta.yield_principal, -40 * USDC);
    t.verify_reconciled();
}

#[test]
fn failed_operations_leave_no_record() {
    let mut t = Trail::new(fixture());
    let before = t.f.treasury.accounting_checkpoint().state;
    let to = Address::generate(&t.f.env);
    assert!(t
        .step(|f| f.treasury.try_withdraw(&to, &(5_000 * USDC)))
        .is_err());
    assert!(t
        .step(|f| f
            .treasury
            .try_agent_buy(&f.agent, &f.market_id, &Outcome::Yes, &(21 * USDC), &0))
        .is_err());
    assert_eq!(t.f.treasury.accounting_checkpoint().state, before);
    assert_eq!(t.kinds(), ["genesis"]);
}

#[test]
fn migrating_a_market_leaves_a_record_without_moving_collateral() {
    let f = fixture();
    let successor = Address::generate(&f.env);
    f.treasury.set_successor(&successor);
    let mut t = Trail::new(f);
    let market = t.f.market_id;
    t.step(|f| {
        f.treasury
            .agent_buy(&f.agent, &market, &Outcome::Yes, &(10 * USDC), &0)
    });
    t.step(|f| f.treasury.migrate_market(&market));
    assert_eq!(t.last().kind, "migrate_out");
    assert_eq!(t.last().party, Some(successor));
    assert_eq!(t.last().legs, [(market, 0)]);
    assert_eq!(t.last().delta, Balances::default());
    t.verify_reconciled();
}
