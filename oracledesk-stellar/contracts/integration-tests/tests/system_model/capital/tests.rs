use super::chain::{Chain, USDC};
use super::journal::{units, Event, Journal, Resolution, Side, Tx};
use super::replay::{settle_value, Kind, Market, Replay};
use super::report::{reconcile, Snapshot};
use proptest::prelude::*;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

/// A committed scenario: where the replay starts, what happened, and what the
/// contracts held afterwards.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Fixture {
    description: String,
    opening: Replay,
    journal: Journal,
    snapshot: Snapshot,
}

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/capital")
        .join(name)
}

/// Compares with the committed file, or rewrites it when
/// `UPDATE_CAPITAL_FIXTURES=1`.
fn assert_committed(name: &str, actual: &str) {
    let path = fixture_path(name);
    if std::env::var_os("UPDATE_CAPITAL_FIXTURES").is_some() {
        fs::write(&path, actual).expect("write fixture");
        return;
    }
    let committed = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{name}: {e}"));
    assert!(
        committed == actual,
        "{name} is out of date; review, then rerun with UPDATE_CAPITAL_FIXTURES=1.\n{actual}"
    );
}

fn json<T: Serialize>(value: &T) -> String {
    serde_json::to_string_pretty(value).unwrap() + "\n"
}

fn load<T: DeserializeOwned>(name: &str) -> T {
    let text = fs::read_to_string(fixture_path(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn replay(opening: &Replay, journal: &Journal) -> Replay {
    let mut r = opening.clone();
    r.run(journal).expect("supported journal");
    r.assert_invariants();
    r
}

fn fresh() -> Replay {
    Replay::new("treasury", "core")
}

/// Totals only: what must match however the journal was delivered.
fn assert_same_totals(a: &Replay, b: &Replay) {
    assert_eq!(a.markets, b.markets);
    assert_eq!(a.idle, b.idle);
    assert_eq!(a.net_total(), b.net_total());
    assert_eq!(a.operations, b.operations);
    assert_eq!(a.blocking(), b.blocking());
}

fn assert_reconciled(r: &Replay, snapshot: &Snapshot) {
    let report = reconcile(r, snapshot);
    assert!(report.reconciled(), "{}", report.text);
}

/// Every kind of capital movement, including profit beyond cost, a gift, a
/// void with an odd share count, a migration and a market left open.
fn lifecycle() -> Chain {
    let mut c = Chain::new();
    assert!(c.deposit(10_000 * USDC));
    assert!(c.seed(1_000 * USDC, 6_000)); // 0: resolves YES
    assert!(c.seed(1_000 * USDC, 5_000)); // 1: void
    assert!(c.seed(1_000 * USDC, 4_000)); // 2: migrated
    assert!(c.seed(500 * USDC, 5_000)); // 3: stays open
    assert!(c.buy(0, Side::Yes, 40 * USDC));
    assert!(c.sell(0, Side::Yes, 15 * USDC));
    assert!(c.outsider_buy(0, Side::No, 20 * USDC));
    assert!(c.claim_lp_fees(0));
    assert!(c.sweep_fees(0));
    assert!(c.buy(1, Side::No, 30 * USDC + 1));
    assert!(c.outsider_buy(1, Side::Yes, 25 * USDC));
    // Makes the voided share count odd, so its payout rounds.
    let held = c.snapshot(&c.treasury).markets["core#1"].no;
    assert!(c.gift(1, Side::Yes, 7 * USDC + 1 - held % 2));
    assert!(c.buy(2, Side::Yes, 20 * USDC));
    assert!(c.migrate(2));
    assert!(c.buy(3, Side::Yes, 12 * USDC));
    assert!(c.sell(3, Side::Yes, 5 * USDC));
    assert!(c.close_trade(0));
    assert!(c.withdraw(100 * USDC));
    assert!(c.resolve(0, Resolution::Yes));
    assert!(c.resolve(1, Resolution::Void));
    assert!(c.redeem(0));
    assert!(c.claim(0));
    assert!(c.settle(&c.treasury.clone(), 1));
    c
}

// ----- agreement with the contracts ---------------------------------------------

#[test]
fn lifecycle_matches_chain_and_committed_fixture() {
    let c = lifecycle();
    let fixture = Fixture {
        description: "Seed, buy, sell, fees, gift, migration, resolution, void and settlement, \
                      captured from the compiled contracts."
            .into(),
        opening: fresh(),
        journal: c.journal.clone(),
        snapshot: c.snapshot(&c.treasury),
    };
    let r = replay(&fixture.opening, &fixture.journal);
    let report = reconcile(&r, &fixture.snapshot);
    assert!(report.reconciled(), "{}", report.text);
    assert!(report.findings.is_empty(), "{}", report.text);
    assert_committed("lifecycle.json", &json(&fixture));
    assert_committed("lifecycle.report.txt", &report.text);
}

#[test]
fn sells_and_redemptions_free_net_exposure_once_and_never_lifetime() {
    let mut c = Chain::new();
    assert!(c.deposit(5_000 * USDC));
    assert!(c.seed(1_000 * USDC, 5_000));
    assert!(c.buy(0, Side::Yes, 50 * USDC));
    let vault = c.treasury.clone();
    let market = |c: &Chain| c.snapshot(&vault).markets["core#0"].clone();
    let spent = 1_050 * USDC;

    assert!(c.sell(0, Side::Yes, 20 * USDC));
    let m = market(&c);
    assert_eq!((m.lifetime_spend, m.collateral_out), (spent, 20 * USDC));

    // Bookkeeping close: neither measure moves.
    assert!(c.close_trade(0));
    assert_eq!(market(&c), m);

    assert!(c.resolve(0, Resolution::Yes));
    let idle = c.snapshot(&vault).idle;
    assert!(c.settle(&vault, 0));
    let settled = c.snapshot(&vault);
    let m = settled.markets["core#0"].clone();
    assert_eq!(m.lifetime_spend, spent);
    assert_eq!(m.collateral_out - 20 * USDC, settled.idle - idle);

    // Every settlement path again: already settled, so nothing moves.
    let operations = replay(&fresh(), &c.journal).operations;
    c.settle(&vault, 0);
    c.redeem(0);
    c.claim(0);
    let again = c.snapshot(&vault);
    assert_eq!(
        (again.idle, again.net_total),
        (settled.idle, settled.net_total)
    );
    assert_eq!(again.markets, settled.markets);
    let r = replay(&fresh(), &c.journal);
    assert_eq!(r.operations, operations);
    assert_reconciled(&r, &again);
}

/// Shares cross treasuries; capital history does not.
#[test]
fn migration_moves_ownership_but_not_lifetime_spend_or_cost() {
    let mut c = Chain::new();
    assert!(c.deposit(5_000 * USDC));
    assert!(c.seed(1_000 * USDC, 5_000));
    assert!(c.buy(0, Side::Yes, 50 * USDC));
    assert!(c.migrate(0));
    assert!(c.resolve(0, Resolution::Yes));
    assert!(c.settle(&c.successor.clone(), 0));

    let old = replay(&fresh(), &c.journal);
    assert_reconciled(&old, &c.snapshot(&c.treasury));
    let m = &old.markets["core#0"];
    assert_eq!((m.lifetime_spend, m.net_exposure()), (1_050 * USDC, 0));
    assert_eq!(m.released, 1_050 * USDC);

    let new = replay(&Replay::new("successor", "core"), &c.journal);
    assert_reconciled(&new, &c.snapshot(&c.successor));
    let m = &new.markets["core#0"];
    assert_eq!((m.lifetime_spend, m.net_exposure()), (0, 0));
    assert_eq!(m.collateral_out, new.idle);
    assert!(new.idle > 0);
}

/// Market 0 exists in both cores. The treasury's events do not say which.
#[test]
fn same_market_id_in_two_cores_stays_separate() {
    let mut c = Chain::new();
    assert!(c.deposit(5_000 * USDC));
    assert!(c.seed(200 * USDC, 5_000));
    assert!(c.buy(0, Side::Yes, 5 * USDC));
    assert!(c.resolve(0, Resolution::Yes));
    c.switch_core("core2");
    assert_eq!(c.outsider_market(), 0);
    assert!(c.buy(0, Side::No, 3 * USDC));
    assert!(c.legacy_redeem("core", 0));

    let r = replay(&fresh(), &c.journal);
    assert_reconciled(&r, &c.snapshot(&c.treasury));
    assert_eq!(r.markets["core#0"].lifetime_spend, 205 * USDC);
    assert_eq!(r.markets["core2#0"].lifetime_spend, 3 * USDC);
}

/// A treasury upgraded from before net accounting: lifetime spend is known,
/// but old spends were never entered as net exposure and are not invented.
#[test]
fn upgrade_from_before_net_accounting() {
    let mut c = Chain::new();
    assert!(c.deposit(5_000 * USDC));
    assert!(c.seed(1_000 * USDC, 5_000));
    assert!(c.buy(0, Side::Yes, 60 * USDC));
    c.forget_net_accounting(&[0]);

    let before = c.snapshot(&c.treasury);
    let chain = &before.markets["core#0"];
    let mut opening = fresh();
    opening.idle = before.idle;
    opening.through_ledger = before.ledger;
    opening.markets.insert(
        "core#0".into(),
        Market {
            lifetime_spend: chain.lifetime_spend,
            opening_spend: chain.lifetime_spend,
            yes: chain.yes,
            no: chain.no,
            lp: chain.lp,
            ..Market::default()
        },
    );
    c.journal.transactions.clear();

    assert!(c.sell(0, Side::Yes, 10 * USDC));
    assert!(c.buy(0, Side::Yes, 25 * USDC));
    assert!(c.resolve(0, Resolution::No));
    assert!(c.redeem(0));
    assert!(c.claim(0));

    let fixture = Fixture {
        description: "Treasury upgraded from before net accounting: the market opens with \
                      lifetime spend and shares but no net entry."
            .into(),
        opening,
        journal: c.journal.clone(),
        snapshot: c.snapshot(&c.treasury),
    };
    let r = replay(&fixture.opening, &fixture.journal);
    assert_reconciled(&r, &fixture.snapshot);
    assert_eq!(r.markets["core#0"].lifetime_spend, 1_085 * USDC);
    assert_committed("upgrade.json", &json(&fixture));
}

#[derive(Clone, Debug)]
enum Step {
    Seed(u32),
    Buy(u64, Side, i128),
    Sell(u64, Side, i128),
    OutsiderBuy(u64, Side, i128),
    Gift(u64, Side, i128),
    LpFees(u64),
    Sweep(u64),
    Close(u64),
    Migrate(u64),
    Resolve(u64, Resolution),
    Redeem(u64),
    Claim(u64),
    Settle(u64),
    Withdraw(i128),
}

fn step() -> impl Strategy<Value = Step> {
    let side = || prop_oneof![Just(Side::Yes), Just(Side::No)];
    let market = || 0u64..3;
    // Down to single units, so floors land on odd amounts.
    let amount = || prop_oneof![1i128..50, 1i128..40 * USDC];
    let resolution = prop_oneof![
        Just(Resolution::Yes),
        Just(Resolution::No),
        Just(Resolution::Void)
    ];
    prop_oneof![
        1 => (3_000u32..7_000).prop_map(Step::Seed),
        5 => (market(), side(), amount()).prop_map(|(m, s, a)| Step::Buy(m, s, a)),
        5 => (market(), side(), amount()).prop_map(|(m, s, a)| Step::Sell(m, s, a)),
        2 => (market(), side(), amount()).prop_map(|(m, s, a)| Step::OutsiderBuy(m, s, a)),
        1 => (market(), side(), amount()).prop_map(|(m, s, a)| Step::Gift(m, s, a)),
        1 => market().prop_map(Step::LpFees),
        1 => market().prop_map(Step::Sweep),
        1 => market().prop_map(Step::Close),
        1 => market().prop_map(Step::Migrate),
        1 => (market(), resolution).prop_map(|(m, r)| Step::Resolve(m, r)),
        2 => market().prop_map(Step::Redeem),
        2 => market().prop_map(Step::Claim),
        2 => market().prop_map(Step::Settle),
        1 => amount().prop_map(Step::Withdraw),
    ]
}

fn execute(c: &mut Chain, step: &Step) -> bool {
    match *step {
        Step::Seed(bps) => c.seed(1_000 * USDC, bps),
        Step::Buy(m, s, a) => c.buy(m, s, a),
        Step::Sell(m, s, a) => c.sell(m, s, a),
        Step::OutsiderBuy(m, s, a) => c.outsider_buy(m, s, a),
        Step::Gift(m, s, a) => c.gift(m, s, a),
        Step::LpFees(m) => c.claim_lp_fees(m),
        Step::Sweep(m) => c.sweep_fees(m),
        Step::Close(m) => c.close_trade(m),
        Step::Migrate(m) => c.migrate(m),
        Step::Resolve(m, r) => c.resolve(m, r),
        Step::Redeem(m) => c.redeem(m),
        Step::Claim(m) => c.claim(m),
        Step::Settle(m) => c.settle(&c.treasury.clone(), m),
        Step::Withdraw(a) => c.withdraw(a),
    }
}

/// What a step may do to the stored counters, judged without the replay.
fn assert_step_effect(step: &Step, ok: bool, before: &Snapshot, after: &Snapshot) {
    for (key, b) in &before.markets {
        let a = after.markets.get(key).cloned().unwrap_or_default();
        let spent = a.lifetime_spend - b.lifetime_spend;
        match step {
            Step::Buy(m, _, amount) if ok && *key == format!("core#{m}") => {
                assert_eq!(spent, *amount);
                assert_eq!(a.collateral_in - b.collateral_in, *amount);
            }
            _ => assert_eq!(spent, 0, "{step:?} changed lifetime spend of {key}"),
        }
        if let Step::Sell(m, _, amount) = step {
            let expected = if ok && *key == format!("core#{m}") {
                *amount
            } else {
                0
            };
            assert_eq!(a.collateral_out - b.collateral_out, expected);
        }
    }
    let out = |s: &Snapshot| s.markets.values().map(|m| m.collateral_out).sum::<i128>();
    if matches!(step, Step::Redeem(_) | Step::Claim(_) | Step::Settle(_)) {
        assert_eq!(out(after) - out(before), after.idle - before.idle);
    }
    if !ok && !matches!(step, Step::Migrate(_)) {
        assert_eq!((&before.markets, before.idle), (&after.markets, after.idle));
    }
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 24,
        max_shrink_iters: 200,
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    /// After every step the replay equals the contracts' storage, and a
    /// replay interrupted at a random point ends in the same place.
    #[test]
    fn random_sequences_match_chain(
        steps in prop::collection::vec(step(), 1..30),
        cut in any::<prop::sample::Index>(),
    ) {
        let mut c = Chain::new();
        assert!(c.deposit(10_000 * USDC));
        assert!(c.seed(1_000 * USDC, 5_000) && c.seed(1_000 * USDC, 5_500));
        let vault = c.treasury.clone();
        let mut live = fresh();
        live.run(&c.journal).unwrap();
        let mut before = c.snapshot(&vault);
        for step in &steps {
            let consumed = c.journal.transactions.len();
            let ok = execute(&mut c, step);
            for tx in &c.journal.transactions[consumed..] {
                live.ingest(tx);
            }
            live.through_ledger = c.journal.through_ledger;
            live.assert_invariants();
            let after = c.snapshot(&vault);
            assert_reconciled(&live, &after);
            assert_step_effect(step, ok, &before, &after);
            before = after;
        }
        prop_assert!(live.findings.is_empty());

        let cut = cut.index(c.journal.transactions.len());
        let resumed = interrupted(&fresh(), &c.journal, cut, 2);
        assert_same_totals(&resumed, &live);
    }
}

// ----- interruption and recovery ---------------------------------------------------

/// Consumes `cut` transactions, saves, and resumes from the saved text with
/// the last `overlap` of them delivered again.
fn interrupted(opening: &Replay, journal: &Journal, cut: usize, overlap: usize) -> Replay {
    let mut first = opening.clone();
    for tx in &journal.transactions[..cut] {
        first.ingest(tx);
    }
    let mut resumed = Replay::resume(&first.checkpoint()).expect("checkpoint loads");
    assert_eq!(resumed, first);
    let mut rest = journal.clone();
    rest.transactions.drain(..cut.saturating_sub(overlap));
    resumed.run(&rest).unwrap();
    resumed.assert_invariants();
    resumed
}

#[test]
fn committed_fixtures_replay_the_same_from_every_restart_point() {
    for name in ["lifecycle.json", "upgrade.json"] {
        let f: Fixture = load(name);
        let clean = replay(&f.opening, &f.journal);
        assert_reconciled(&clean, &f.snapshot);
        assert_eq!(clean.net_total(), f.snapshot.net_total);
        for cut in 0..=f.journal.transactions.len() {
            for overlap in [0, 1, cut] {
                let resumed = interrupted(&f.opening, &f.journal, cut, overlap);
                assert_same_totals(&resumed, &clean);
                assert_reconciled(&resumed, &f.snapshot);
                // Redelivery is harmless but still visible.
                assert_eq!(resumed.findings.len(), overlap.min(cut));
                assert!(resumed.findings.iter().all(|x| x.kind == Kind::Duplicate));
            }
        }
    }
}

/// A checkpoint written by an earlier run, resumed by this build.
#[test]
fn committed_checkpoint_resumes() {
    let f: Fixture = load("lifecycle.json");
    let half = f.journal.transactions.len() / 2;
    let mut first = f.opening.clone();
    for tx in &f.journal.transactions[..half] {
        first.ingest(tx);
    }
    assert_committed("lifecycle.checkpoint.json", &(first.checkpoint() + "\n"));

    let saved = fs::read_to_string(fixture_path("lifecycle.checkpoint.json")).unwrap();
    let mut resumed = Replay::resume(&saved).unwrap();
    resumed.run(&f.journal).unwrap();
    assert_same_totals(&resumed, &replay(&f.opening, &f.journal));
    assert_reconciled(&resumed, &f.snapshot);
}

#[test]
fn damaged_checkpoints_are_refused() {
    let f: Fixture = load("lifecycle.json");
    let saved = replay(&f.opening, &f.journal).checkpoint();
    assert!(Replay::resume(&saved[..saved.len() / 2]).is_err());

    let mut value: serde_json::Value = serde_json::from_str(&saved).unwrap();
    value["state"]["idle"] = "1".into();
    let err = Replay::resume(&value.to_string()).unwrap_err();
    assert!(err.contains("checksum"), "{err}");

    let mut value: serde_json::Value = serde_json::from_str(&saved).unwrap();
    value["schema_version"] = 2.into();
    let err = Replay::resume(&value.to_string()).unwrap_err();
    assert!(err.contains("schema"), "{err}");
}

// ----- damaged journals ------------------------------------------------------------

/// Index of the first transaction holding an event that matches.
fn find(journal: &Journal, f: impl Fn(&Event) -> bool) -> usize {
    let mut txs = journal.transactions.iter();
    txs.position(|tx| tx.events.iter().any(|r| f(&r.event)))
        .expect("event is in the fixture")
}

fn is_sell(e: &Event) -> bool {
    matches!(e, Event::Trade { trader, is_buy: false, .. } if trader == "treasury")
}

fn is_redemption(e: &Event) -> bool {
    matches!(e, Event::Redeemed { holder, .. } if holder == "treasury")
}

fn is_net_update(e: &Event) -> bool {
    matches!(e, Event::NetExposureUpdated { .. })
}

/// Removes events as if they had never been emitted, leaving no index gap.
fn never_emitted(tx: &mut Tx, f: impl Fn(&Event) -> bool) {
    tx.events.retain(|r| !f(&r.event));
    for (i, r) in tx.events.iter_mut().enumerate() {
        r.index = i as u32;
    }
    tx.event_count = tx.events.len() as u32;
}

#[test]
fn dropping_any_event_is_reported_and_quarantines_its_transaction() {
    let f: Fixture = load("lifecycle.json");
    for (t, tx) in f.journal.transactions.iter().enumerate() {
        for e in 0..tx.events.len() {
            let mut broken = f.journal.clone();
            broken.transactions[t].events.remove(e);
            let r = replay(&f.opening, &broken);
            assert!(r.transactions[&tx.tx_hash].quarantined);
            assert!(r.blocking().iter().any(|x| x.kind == Kind::Missing));
            let prefix = format!("{}/{}/", tx.ledger, tx.tx_hash);
            assert!(!r.operations.keys().any(|op| op.starts_with(&prefix)));
        }
    }
}

/// Losing any transaction that mattered to this treasury must show up.
#[test]
fn dropping_any_relevant_transaction_is_reported() {
    let f: Fixture = load("lifecycle.json");
    let clean = replay(&f.opening, &f.journal);
    let mut caught = 0;
    for t in 0..f.journal.transactions.len() {
        let mut broken = f.journal.clone();
        broken.transactions.remove(t);
        let r = replay(&f.opening, &broken);
        let unaffected = r.markets == clean.markets && r.idle == clean.idle;
        assert_eq!(reconcile(&r, &f.snapshot).reconciled(), unaffected);
        caught += usize::from(!unaffected);
    }
    assert!(caught >= 15, "only {caught} transactions mattered");
}

#[test]
fn same_transaction_with_different_content_is_inconsistent() {
    let f: Fixture = load("lifecycle.json");
    let clean = replay(&f.opening, &f.journal);
    let mut forged = f.journal.transactions[find(&f.journal, is_sell)].clone();
    for r in &mut forged.events {
        if let Event::Trade { collateral, .. } = &mut r.event {
            *collateral += 1;
        }
    }
    let mut r = clean.clone();
    r.ingest(&forged);
    assert_eq!(r.blocking()[0].kind, Kind::Inconsistent);
    assert_eq!((&r.markets, r.idle), (&clean.markets, clean.idle));
}

/// The same sell or redemption under a new transaction hash.
#[test]
fn replayed_redemption_under_a_new_identity_is_refused() {
    let f: Fixture = load("lifecycle.json");
    let clean = replay(&f.opening, &f.journal);
    let mut copy = f.journal.transactions[find(&f.journal, is_redemption)].clone();
    copy.ledger = f.journal.through_ledger + 1;
    copy.tx_hash = "copy".into();
    let mut r = clean.clone();
    r.ingest(&copy);
    assert!(r.transactions["copy"].quarantined);
    assert!(r.blocking()[0]
        .detail
        .contains("shares held are worth 0.0000000"));
    assert_eq!((&r.markets, r.idle), (&clean.markets, clean.idle));
}

#[test]
fn late_transaction_is_reported_not_applied() {
    let f: Fixture = load("lifecycle.json");
    let sell = find(&f.journal, is_sell);
    let mut late = f.journal.clone();
    let tx = late.transactions.remove(sell);
    late.transactions.push(tx.clone());
    let r = replay(&f.opening, &late);
    assert!(r.blocking().iter().any(|x| x.kind == Kind::OutOfOrder));
    assert!(!r.transactions.contains_key(&tx.tx_hash));
}

#[test]
fn token_flow_must_match_market_core_records() {
    let f: Fixture = load("lifecycle.json");
    let mut broken = f.journal.clone();
    let sell = find(&broken, is_sell);
    never_emitted(&mut broken.transactions[sell], |e| {
        matches!(e, Event::Transfer { .. })
    });
    let r = replay(&f.opening, &broken);
    let hash = &broken.transactions[sell].tx_hash;
    assert!(r.transactions[hash].quarantined);
    assert!(r.blocking()[0].detail.contains("token moved 0.0000000 in"));
}

/// The defect in `Treasury::redeem_many` / `claim_pool_remainders`: market-core
/// pays out, but the treasury never calls `record_return`. The model must
/// follow the cash, name the operation, and show the stale on-chain counter.
#[test]
fn redemption_the_treasury_did_not_record_is_reported() {
    let f: Fixture = load("lifecycle.json");
    let mut batch = f.journal.clone();
    let redemption = find(&batch, is_redemption);
    let tx = &mut batch.transactions[redemption];
    never_emitted(tx, is_net_update);
    let position = tx.events.iter().position(|r| is_redemption(&r.event));
    let op = tx.op_id(position.unwrap() as u32);

    let r = replay(&f.opening, &batch);
    let clean = replay(&f.opening, &f.journal);
    assert_eq!((&r.markets, r.idle), (&clean.markets, clean.idle));
    let missing: Vec<_> = r.blocking().into_iter().filter(|x| x.op == op).collect();
    assert_eq!(missing.len(), 1);
    assert_eq!(missing[0].kind, Kind::Missing);
    assert!(missing[0].detail.contains("no NetExposureUpdated"));

    // On chain, `collateral_out` would lack the payout.
    let mut stale = f.snapshot.clone();
    let paid = r.operations[&op].amount;
    let market = stale.markets.get_mut(&r.operations[&op].market).unwrap();
    market.collateral_out -= paid;
    stale.net_total = stale
        .markets
        .values()
        .map(|m| (m.collateral_in - m.collateral_out).max(0))
        .sum();
    let report = reconcile(&r, &stale);
    assert!(!report.reconciled());
    assert!(report.text.contains("collateral out: replay"));
    assert_committed("unrecorded-redemption.report.txt", &report.text);
}

// ----- rules -----------------------------------------------------------------------

#[test]
fn rounding_rules() {
    assert_eq!(settle_value(Resolution::Void, 3, 4), 3);
    assert_eq!(settle_value(Resolution::Void, 1, 0), 0);
    assert_eq!(settle_value(Resolution::Yes, 3, 4), 3);
    assert_eq!(settle_value(Resolution::No, 3, 4), 4);
    assert_eq!(units(1), "0.0000001");
    assert_eq!(units(-15_000_000), "-1.5000000");
    let profit = Market {
        collateral_in: 100,
        collateral_out: 150,
        ..Market::default()
    };
    assert_eq!(profit.net_exposure(), 0);
}
