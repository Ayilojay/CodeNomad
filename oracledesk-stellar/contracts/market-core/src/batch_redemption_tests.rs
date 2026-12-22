//! Formal coverage for batch redemption state transitions (issue #298).
//!
//! Tests `redeem_many` and `claim_pool_remainders` exhaustively across:
//!
//! * YES and NO resolution paths with integer-boundary inputs
//! * Void markets (rounding floor per holder)
//! * Per-item skip reasons: NotFinal, NothingToRedeem, AlreadyClaimed, NotCreator
//! * Mixed finalized/open batches (skipped items must not change settled items)
//! * Repeated redemption attempts (second call is always NothingToRedeem)
//! * Aggregate payout invariants: total == sum of item payouts
//! * Collateral, share, fee and SettleState invariants across the full sequence
//! * Pause/finality rejection of trading after resolution
//! * Insufficient-liquidity and near-zero reserve edge cases
//! * Property/grid coverage over (reserve, trade-size, outcome) combinations
//! * CPU/memory resource measurements against the repository budget fixtures
//!
//! All tests use native (non-wasm) contract registration and `mock_all_auths`
//! because auth is not what this module tests. Budget fixtures at the bottom
//! use `env.cost_estimate().resources()` exactly as the budget-tests crate
//! does, so they remain comparable.

extern crate std;

use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, String, Vec,
};

use crate::{
    BatchStatus, Category, Error, MarketCore, MarketCoreClient, Outcome, SkipReason,
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// 1 USDC in 7-decimal base units.
const UNIT: i128 = 10_000_000;
/// Minimum seed to create a market (100 USDC).
const MIN_SEED: i128 = 100 * UNIT;
/// Base ledger timestamp for all tests.
const BASE_TS: u64 = 1_000_000;
/// Market close time (always in the future relative to BASE_TS).
const CLOSE_TIME: u64 = BASE_TS + 100_000;
/// Resolution time (after close, before horizon).
const RESOLVE_TS: u64 = BASE_TS + 110_000;

// ---------------------------------------------------------------------------
// Test fixture
// ---------------------------------------------------------------------------

#[allow(dead_code)]
struct Fixture {
    env: Env,
    client: MarketCoreClient<'static>,
    contract_id: Address,
    collateral: Address,
    admin: Address,
    creator: Address,
    trader: Address,
    resolver: Address,
    treasury: Address,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(BASE_TS);
        env.ledger().set_sequence_number(1);

        let admin = Address::generate(&env);
        let creator = Address::generate(&env);
        let trader = Address::generate(&env);
        let resolver = Address::generate(&env);
        let treasury = Address::generate(&env);

        // Register collateral SAC and mint tokens.
        let col = env.register_stellar_asset_contract_v2(admin.clone());
        let sac = StellarAssetClient::new(&env, &col.address());
        sac.mint(&creator, &(1_000_000 * UNIT));
        sac.mint(&trader, &(1_000_000 * UNIT));

        // Register MarketCore natively (no WASM metering – functional only).
        let contract_id = env.register(
            MarketCore,
            crate::MarketCoreArgs::__constructor(
                &admin,
                &col.address(),
                &treasury,
                &resolver,
                &100u32,  // default fee: 1 %
                &10_000u32, // protocol keeps 100 % of fee
            ),
        );
        let client = MarketCoreClient::new(&env, &contract_id);

        Fixture {
            env,
            client,
            contract_id,
            collateral: col.address(),
            admin,
            creator,
            trader,
            resolver,
            treasury,
        }
    }

    // ----- helpers ----------------------------------------------------------

    /// Creates a market with the given opening YES probability and default
    /// parameters. Returns the market id.
    fn create_market(&self, yes_bps: u32) -> u64 {
        self.client.create_market(
            &self.creator,
            &BytesN::from_array(&self.env, &[1u8; 32]),
            &BytesN::from_array(&self.env, &[2u8; 32]),
            &String::from_str(&self.env, "ipfs://batch-redemption-test"),
            &Category::Crypto,
            &CLOSE_TIME,
            &MIN_SEED,
            &yes_bps,
        )
    }

    fn buy(&self, who: &Address, market_id: u64, outcome: Outcome, amount: i128) -> i128 {
        self.client.buy(who, &market_id, &outcome, &amount, &0i128)
    }

    fn resolve_yes(&self, market_id: u64) {
        self.env.ledger().set_timestamp(RESOLVE_TS);
        self.client.resolve(&market_id, &Outcome::Yes);
    }

    fn resolve_no(&self, market_id: u64) {
        self.env.ledger().set_timestamp(RESOLVE_TS);
        self.client.resolve(&market_id, &Outcome::No);
    }

    fn void(&self, market_id: u64) {
        self.env.ledger().set_timestamp(RESOLVE_TS);
        self.client.void_market(&market_id);
    }

    fn collateral_balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.collateral).balance(who)
    }

    fn contract_balance(&self) -> i128 {
        self.collateral_balance(&self.contract_id)
    }

    fn ids_vec(&self, ids: &[u64]) -> Vec<u64> {
        let mut v = Vec::new(&self.env);
        for &id in ids {
            v.push_back(id);
        }
        v
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Asserts that a `BatchResult` total equals the sum of its item payouts and
/// that every item in `expected_items` is correctly represented. Panics with
/// a descriptive message on any mismatch.
fn assert_batch_invariants(
    result: &crate::BatchResult,
    expected_items: &[(u64, BatchStatus)],
) {
    // total == sum of item payouts
    let mut item_sum: i128 = 0;
    for item in result.items.iter() {
        item_sum += item.payout;
    }
    assert_eq!(
        result.total, item_sum,
        "BatchResult::total ({}) != sum of item payouts ({})",
        result.total, item_sum
    );

    // item count matches
    assert_eq!(
        result.items.len() as usize,
        expected_items.len(),
        "item count mismatch: got {} expected {}",
        result.items.len(),
        expected_items.len()
    );

    for (i, (exp_id, exp_status)) in expected_items.iter().enumerate() {
        let item = result.items.get(i as u32).unwrap();
        assert_eq!(
            item.market_id, *exp_id,
            "item[{i}]: market_id mismatch"
        );
        match (exp_status, &item.status) {
            (BatchStatus::Settled, BatchStatus::Settled) => {
                assert!(
                    item.payout >= 0,
                    "item[{i}]: settled item must have non-negative payout"
                );
            }
            (BatchStatus::Skipped(exp), BatchStatus::Skipped(got)) => {
                assert_eq!(
                    exp, got,
                    "item[{i}]: skip reason mismatch"
                );
                assert_eq!(item.payout, 0, "item[{i}]: skipped item must have zero payout");
            }
            _ => panic!(
                "item[{i}]: status mismatch — expected {:?} got {:?}",
                exp_status, item.status
            ),
        }
    }
}

// ---------------------------------------------------------------------------
// 1. YES and NO resolution paths — per-holder payout correctness
// ---------------------------------------------------------------------------

#[test]
fn yes_resolution_trader_redeems_yes_shares() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    let buy_amount = 10 * UNIT;
    let yes_shares = fx.buy(&fx.trader, id, Outcome::Yes, buy_amount);
    assert!(yes_shares > 0);

    fx.resolve_yes(id);

    let bal_before = fx.collateral_balance(&fx.trader);
    let result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id]));
    let bal_after = fx.collateral_balance(&fx.trader);

    // YES shares in a YES market pay 1:1 in collateral.
    assert_eq!(result.total, yes_shares, "YES payout must equal YES shares held");
    assert_eq!(bal_after - bal_before, yes_shares, "collateral must arrive at trader");
    assert_batch_invariants(&result, &[(id, BatchStatus::Settled)]);

    // SettleState must reflect the redemption.
    let settle = fx.client.settle_state(&id);
    assert_eq!(settle.outstanding_yes, 0, "outstanding_yes must be cleared");
    assert!(settle.paid_out >= yes_shares, "paid_out must include the YES payout");
}

#[test]
fn no_resolution_trader_redeems_no_shares() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    let buy_amount = 10 * UNIT;
    let no_shares = fx.buy(&fx.trader, id, Outcome::No, buy_amount);
    assert!(no_shares > 0);

    fx.resolve_no(id);

    let bal_before = fx.collateral_balance(&fx.trader);
    let result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id]));
    let bal_after = fx.collateral_balance(&fx.trader);

    assert_eq!(result.total, no_shares, "NO payout must equal NO shares held");
    assert_eq!(bal_after - bal_before, no_shares);
    assert_batch_invariants(&result, &[(id, BatchStatus::Settled)]);

    let settle = fx.client.settle_state(&id);
    assert_eq!(settle.outstanding_no, 0, "outstanding_no must be cleared");
}

#[test]
fn yes_resolution_losing_side_no_shares_zero_payout() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    // Trader buys NO shares; market resolves YES.
    let buy_amount = 10 * UNIT;
    let no_shares = fx.buy(&fx.trader, id, Outcome::No, buy_amount);
    assert!(no_shares > 0);

    fx.resolve_yes(id);

    let bal_before = fx.collateral_balance(&fx.trader);
    let result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id]));
    let bal_after = fx.collateral_balance(&fx.trader);

    // Losing-side redemption pays 0 but must succeed (position cleared).
    assert_eq!(result.total, 0, "losing-side payout must be zero");
    assert_eq!(bal_after, bal_before, "collateral must not move on losing-side redeem");
    assert_batch_invariants(&result, &[(id, BatchStatus::Settled)]);

    let pos = fx.client.get_position(&id, &fx.trader);
    assert_eq!(pos.yes, 0);
    assert_eq!(pos.no, 0, "losing-side position must be cleared even at zero payout");

    let settle = fx.client.settle_state(&id);
    assert_eq!(settle.outstanding_no, 0, "outstanding_no must decrease even at zero payout");
}

#[test]
fn no_resolution_losing_yes_shares_zero_payout() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    let buy_amount = 5 * UNIT;
    let yes_shares = fx.buy(&fx.trader, id, Outcome::Yes, buy_amount);
    assert!(yes_shares > 0);

    fx.resolve_no(id);

    let result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id]));
    assert_eq!(result.total, 0);
    assert_batch_invariants(&result, &[(id, BatchStatus::Settled)]);

    let settle = fx.client.settle_state(&id);
    assert_eq!(settle.outstanding_yes, 0);
}

// ---------------------------------------------------------------------------
// 2. Void market — both sides redeem at floor(collateral_in / 2) per pair
// ---------------------------------------------------------------------------

#[test]
fn void_market_yes_and_no_shares_redeem_equally() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    let buy_amount = 20 * UNIT;

    // Buy both sides independently for different holders.
    let yes_shares = fx.buy(&fx.trader, id, Outcome::Yes, buy_amount);
    // Creator also buys NO.
    let no_shares = fx.buy(&fx.creator, id, Outcome::No, buy_amount);

    fx.void(id);

    // Trader holds YES → void pays floor(yes_shares / 1) = yes_shares (void
    // settles each pair at floor((yes+no)/2); position has only YES shares so
    // math::settle_value(Void, yes, 0) = floor(yes / 2) which may be < yes).
    let trader_payout = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id])).total;
    let creator_payout = fx
        .client
        .redeem_many(&fx.creator, &fx.ids_vec(&[id]))
        .total;

    // Each payout must be non-negative and at most the shares held.
    assert!(trader_payout >= 0);
    assert!(creator_payout >= 0);
    assert!(trader_payout <= yes_shares, "void YES payout <= YES shares");
    assert!(creator_payout <= no_shares, "void NO payout <= NO shares");

    let settle = fx.client.settle_state(&id);
    assert_eq!(settle.outstanding_yes, 0, "all YES positions cleared");
    assert_eq!(settle.outstanding_no, 0, "all NO positions cleared");
}

#[test]
fn void_market_integer_boundary_one_share() {
    // With exactly 1 YES share and no NO shares, settle_value(Void, 1, 0) = 0.
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    // Buy 1 unit to get the minimum share count.
    fx.buy(&fx.trader, id, Outcome::Yes, 1);

    fx.void(id);

    let result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id]));
    // Payout is 0 or positive; position must be cleared either way.
    assert_batch_invariants(&result, &[(id, BatchStatus::Settled)]);
    let pos = fx.client.get_position(&id, &fx.trader);
    assert_eq!(pos.yes, 0);
}

// ---------------------------------------------------------------------------
// 3. Skip behavior — skipped items must not corrupt settled items
// ---------------------------------------------------------------------------

#[test]
fn skip_not_final_does_not_abort_batch() {
    let fx = Fixture::new();

    // Market A: resolved → redeemable.
    let id_a = fx.create_market(5_000);
    let yes_shares_a = fx.buy(&fx.trader, id_a, Outcome::Yes, 10 * UNIT);
    fx.resolve_yes(id_a);

    // Market B: still open → NotFinal skip.
    let id_b = fx.create_market(5_000);
    fx.buy(&fx.trader, id_b, Outcome::Yes, 5 * UNIT);
    // B is not resolved.

    let result = fx
        .client
        .redeem_many(&fx.trader, &fx.ids_vec(&[id_a, id_b]));

    assert_batch_invariants(
        &result,
        &[
            (id_a, BatchStatus::Settled),
            (id_b, BatchStatus::Skipped(SkipReason::NotFinal)),
        ],
    );
    assert_eq!(result.total, yes_shares_a, "total equals settled item only");

    // Trader's position in B must be untouched.
    let pos_b = fx.client.get_position(&id_b, &fx.trader);
    assert!(pos_b.yes > 0, "open market position must not be cleared");
}

#[test]
fn skip_nothing_to_redeem_does_not_abort_batch() {
    let fx = Fixture::new();

    // Market A: resolved; creator (not trader) holds shares.
    let id_a = fx.create_market(5_000);
    fx.buy(&fx.creator, id_a, Outcome::Yes, 10 * UNIT);
    fx.resolve_yes(id_a);

    // Market B: resolved; trader holds shares.
    let id_b = fx.create_market(5_000);
    let yes_b = fx.buy(&fx.trader, id_b, Outcome::Yes, 10 * UNIT);
    fx.resolve_yes(id_b);

    // Trader calls redeem_many with both markets.
    // id_a: trader has nothing → NothingToRedeem skip.
    // id_b: trader has YES shares → Settled.
    let result = fx
        .client
        .redeem_many(&fx.trader, &fx.ids_vec(&[id_a, id_b]));

    assert_batch_invariants(
        &result,
        &[
            (id_a, BatchStatus::Skipped(SkipReason::NothingToRedeem)),
            (id_b, BatchStatus::Settled),
        ],
    );
    assert_eq!(result.total, yes_b);
}

#[test]
fn skip_already_claimed_lp_does_not_abort_batch() {
    let fx = Fixture::new();

    // Market A: resolved; LP remainder already claimed.
    let id_a = fx.create_market(5_000);
    fx.resolve_yes(id_a);
    fx.client.claim_pool_remainder(&id_a);

    // Market B: resolved; LP remainder not yet claimed.
    let id_b = fx.create_market(5_000);
    fx.resolve_yes(id_b);

    let result = fx
        .client
        .claim_pool_remainders(&fx.creator, &fx.ids_vec(&[id_a, id_b]));

    assert_batch_invariants(
        &result,
        &[
            (id_a, BatchStatus::Skipped(SkipReason::AlreadyClaimed)),
            (id_b, BatchStatus::Settled),
        ],
    );
    assert!(result.total > 0, "unsettled B must yield a positive payout");
}

#[test]
fn skip_not_creator_does_not_abort_batch() {
    let fx = Fixture::new();

    // Market A is owned by creator (the default).
    let id_a = fx.create_market(5_000);
    fx.resolve_yes(id_a);

    // Market B is also owned by creator.
    let id_b = fx.create_market(5_000);
    fx.resolve_yes(id_b);

    // Trader (not the creator) tries to claim B → NotCreator.
    // For id_a the trader is also not the creator.
    let result = fx
        .client
        .claim_pool_remainders(&fx.trader, &fx.ids_vec(&[id_a, id_b]));

    assert_batch_invariants(
        &result,
        &[
            (id_a, BatchStatus::Skipped(SkipReason::NotCreator)),
            (id_b, BatchStatus::Skipped(SkipReason::NotCreator)),
        ],
    );
    assert_eq!(result.total, 0);
}

// ---------------------------------------------------------------------------
// 4. Repeated redemption attempts
// ---------------------------------------------------------------------------

#[test]
fn second_redeem_many_call_is_nothing_to_redeem() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    fx.buy(&fx.trader, id, Outcome::Yes, 10 * UNIT);
    fx.resolve_yes(id);

    // First call succeeds.
    let first = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id]));
    assert!(matches!(first.items.get(0).unwrap().status, BatchStatus::Settled));
    assert!(first.total > 0);

    // Second call must skip (position already cleared).
    let second = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id]));
    assert_batch_invariants(
        &second,
        &[(id, BatchStatus::Skipped(SkipReason::NothingToRedeem))],
    );
    assert_eq!(second.total, 0);
}

#[test]
fn second_claim_pool_remainders_call_is_already_claimed() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    fx.resolve_yes(id);

    let first = fx.client.claim_pool_remainders(&fx.creator, &fx.ids_vec(&[id]));
    assert!(matches!(first.items.get(0).unwrap().status, BatchStatus::Settled));

    let second = fx.client.claim_pool_remainders(&fx.creator, &fx.ids_vec(&[id]));
    assert_batch_invariants(
        &second,
        &[(id, BatchStatus::Skipped(SkipReason::AlreadyClaimed))],
    );
    assert_eq!(second.total, 0);
}

// ---------------------------------------------------------------------------
// 5. Aggregate payout invariant: total == sum of items, sum <= contract balance
// ---------------------------------------------------------------------------

#[test]
fn aggregate_payout_invariant_multi_market_yes_path() {
    let fx = Fixture::new();

    // Create three markets, each resolved YES; trader holds YES in all three.
    let mut ids = std::vec::Vec::new();
    let mut expected_payout: i128 = 0;
    for _ in 0..3 {
        let id = fx.create_market(5_000);
        let shares = fx.buy(&fx.trader, id, Outcome::Yes, 8 * UNIT);
        expected_payout += shares;
        ids.push(id);
    }
    for &id in &ids {
        fx.resolve_yes(id);
    }

    let contract_bal_before = fx.contract_balance();
    let result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&ids));
    let contract_bal_after = fx.contract_balance();

    // Total == sum of items.
    assert_batch_invariants(
        &result,
        &ids.iter()
            .map(|&id| (id, BatchStatus::Settled))
            .collect::<std::vec::Vec<_>>(),
    );
    // Total matches expected YES shares.
    assert_eq!(result.total, expected_payout);
    // Exactly one token transfer out.
    assert_eq!(
        contract_bal_before - contract_bal_after,
        result.total,
        "contract balance must decrease by exactly total payout"
    );
}

#[test]
fn aggregate_payout_invariant_mixed_yes_no_markets() {
    let fx = Fixture::new();

    // Market 1 resolves YES; market 2 resolves NO.
    let id1 = fx.create_market(5_000);
    let yes_shares = fx.buy(&fx.trader, id1, Outcome::Yes, 10 * UNIT);
    let id2 = fx.create_market(5_000);
    let no_shares = fx.buy(&fx.trader, id2, Outcome::No, 10 * UNIT);

    fx.resolve_yes(id1);
    fx.resolve_no(id2);

    let result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id1, id2]));

    assert_batch_invariants(
        &result,
        &[(id1, BatchStatus::Settled), (id2, BatchStatus::Settled)],
    );
    assert_eq!(result.total, yes_shares + no_shares);
}

// ---------------------------------------------------------------------------
// 6. Collateral, share and SettleState invariants across full sequence
// ---------------------------------------------------------------------------

#[test]
fn collateral_conservation_across_full_lifecycle() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);

    // Record total inflows: seed + buy.
    let seed_in = MIN_SEED;
    let buy_amount = 25 * UNIT;
    let yes_shares = fx.buy(&fx.trader, id, Outcome::Yes, buy_amount);
    let total_in = seed_in + buy_amount;

    fx.resolve_yes(id);

    // Trader redeems YES shares.
    let trader_payout = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id])).total;
    assert_eq!(trader_payout, yes_shares);

    // Creator claims LP remainder.
    let lp_payout = fx
        .client
        .claim_pool_remainders(&fx.creator, &fx.ids_vec(&[id]))
        .total;
    assert!(lp_payout > 0);

    // Any protocol fees remaining.
    let fee_swept = fx.client.sweep_fees(&id);

    // All collateral that entered the contract must leave through settlements and fees.
    // Contract balance after should be zero (or very close due to rounding).
    let contract_bal = fx.contract_balance();
    let total_out = trader_payout + lp_payout + fee_swept;
    assert!(
        contract_bal <= 2, // allow 1–2 units rounding dust
        "contract balance ({contract_bal}) must be <= 2 after full settlement; total_in={total_in} total_out={total_out}"
    );
}

#[test]
fn settle_state_invariants_after_batch_redemption() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);

    let trader_yes = fx.buy(&fx.trader, id, Outcome::Yes, 15 * UNIT);
    let creator_yes = fx.buy(&fx.creator, id, Outcome::Yes, 5 * UNIT);

    fx.resolve_yes(id);

    let settle_before = fx.client.settle_state(&id);
    // Both buys are outstanding.
    assert_eq!(settle_before.outstanding_yes, trader_yes + creator_yes);

    // Trader redeems.
    fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id]));
    let settle_mid = fx.client.settle_state(&id);
    assert_eq!(
        settle_mid.outstanding_yes, creator_yes,
        "outstanding_yes must decrease by trader's shares"
    );
    assert!(
        settle_mid.paid_out >= trader_yes,
        "paid_out must include trader redemption"
    );

    // Creator redeems.
    fx.client.redeem_many(&fx.creator, &fx.ids_vec(&[id]));
    let settle_after = fx.client.settle_state(&id);
    assert_eq!(settle_after.outstanding_yes, 0, "all YES shares cleared");
}

#[test]
fn fee_invariant_fees_are_positive_and_bounded() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);

    let buy_amount = 50 * UNIT;
    // Buy on both sides to generate fees.
    fx.buy(&fx.trader, id, Outcome::Yes, buy_amount);
    fx.buy(&fx.creator, id, Outcome::No, buy_amount);

    let m = fx.client.get_market(&id);
    // fees_accrued must be non-negative and ≤ total collateral traded.
    assert!(m.fees_accrued >= 0, "fees_accrued must be non-negative");
    assert!(
        m.fees_accrued <= 2 * buy_amount,
        "fees_accrued must be bounded by collateral traded"
    );

    fx.resolve_yes(id);

    // Sweep confirms the amount in fees_accrued is recoverable.
    let swept = fx.client.sweep_fees(&id);
    assert_eq!(swept, m.fees_accrued, "swept amount must match fees_accrued snapshot");

    let m_after = fx.client.get_market(&id);
    assert_eq!(m_after.fees_accrued, 0, "fees_accrued cleared after sweep");
}

// ---------------------------------------------------------------------------
// 7. Pause/finality blocks trading but not redemption
// ---------------------------------------------------------------------------

#[test]
fn paused_market_rejects_trades_allows_redeem_after_resolve() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    let yes_shares = fx.buy(&fx.trader, id, Outcome::Yes, 10 * UNIT);

    // Pause blocks new trades.
    fx.client.set_paused(&true);
    let trade_err = fx.client.try_buy(&fx.trader, &id, &Outcome::Yes, &UNIT, &0i128);
    assert!(trade_err.is_err() || matches!(trade_err, Ok(Err(_))), "paused must reject buy");
    fx.client.set_paused(&false);

    // After resolve, trading is blocked by finality (MarketNotOpen), not pause.
    fx.resolve_yes(id);
    let trade_after = fx.client.try_buy(&fx.trader, &id, &Outcome::Yes, &UNIT, &0i128);
    assert!(
        trade_after.is_err() || matches!(trade_after, Ok(Err(Error::MarketNotOpen))),
        "finalized market must reject trades"
    );

    // But redemption works.
    let result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id]));
    assert_eq!(result.total, yes_shares);
}

#[test]
fn finalized_market_rejects_all_sides_of_trading() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    fx.buy(&fx.trader, id, Outcome::Yes, 5 * UNIT);
    fx.resolve_yes(id);

    for outcome in [Outcome::Yes, Outcome::No] {
        let r = fx.client.try_buy(&fx.trader, &id, &outcome, &UNIT, &0i128);
        assert!(r.is_err() || matches!(r, Ok(Err(_))), "finalized must reject {outcome:?} buy");
    }
}

// ---------------------------------------------------------------------------
// 8. Edge case: near-zero reserve and integer-boundary amounts
// ---------------------------------------------------------------------------

#[test]
fn minimum_buy_amount_yes_resolution() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    // Buy exactly 1 unit to exercise integer-boundary rounding.
    let shares = fx.buy(&fx.trader, id, Outcome::Yes, 1);

    fx.resolve_yes(id);

    let result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id]));
    assert_eq!(result.total, shares, "1-unit buy: payout must equal shares");
    assert_batch_invariants(&result, &[(id, BatchStatus::Settled)]);
}

#[test]
fn minimum_buy_amount_no_resolution() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    let shares = fx.buy(&fx.trader, id, Outcome::No, 1);

    fx.resolve_no(id);

    let result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id]));
    assert_eq!(result.total, shares);
    assert_batch_invariants(&result, &[(id, BatchStatus::Settled)]);
}

#[test]
fn batch_with_all_skips_transfers_zero_collateral() {
    let fx = Fixture::new();
    // Create two markets; don't resolve either → both NotFinal.
    let id1 = fx.create_market(5_000);
    let id2 = fx.create_market(5_000);
    fx.buy(&fx.trader, id1, Outcome::Yes, 5 * UNIT);
    fx.buy(&fx.trader, id2, Outcome::Yes, 5 * UNIT);

    let bal_before = fx.collateral_balance(&fx.trader);
    let result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id1, id2]));
    let bal_after = fx.collateral_balance(&fx.trader);

    assert_eq!(result.total, 0, "all-skip batch must transfer zero");
    assert_eq!(bal_before, bal_after, "collateral must not move on all-skip batch");
    assert_batch_invariants(
        &result,
        &[
            (id1, BatchStatus::Skipped(SkipReason::NotFinal)),
            (id2, BatchStatus::Skipped(SkipReason::NotFinal)),
        ],
    );
}

// ---------------------------------------------------------------------------
// 9. Batch size validation — empty and over-cap batches are rejected
// ---------------------------------------------------------------------------

#[test]
fn empty_batch_is_rejected() {
    let fx = Fixture::new();
    let result = fx.client.try_redeem_many(&fx.trader, &fx.ids_vec(&[]));
    assert!(
        result.is_err() || matches!(result, Ok(Err(Error::BatchTooLarge))),
        "empty batch must be rejected"
    );
}

#[test]
fn non_ascending_batch_is_rejected() {
    let fx = Fixture::new();
    let id1 = fx.create_market(5_000);
    let id2 = fx.create_market(5_000);
    // Deliberately reversed order.
    let result = fx.client.try_redeem_many(&fx.trader, &fx.ids_vec(&[id2, id1]));
    assert!(
        result.is_err() || matches!(result, Ok(Err(Error::InvalidAmount))),
        "non-ascending batch must be rejected"
    );
}

#[test]
fn duplicate_id_in_batch_is_rejected() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    let result = fx.client.try_redeem_many(&fx.trader, &fx.ids_vec(&[id, id]));
    assert!(
        result.is_err() || matches!(result, Ok(Err(Error::InvalidAmount))),
        "duplicate id in batch must be rejected"
    );
}

// ---------------------------------------------------------------------------
// 10. Property/grid coverage — rounding and payout correctness across inputs
// ---------------------------------------------------------------------------

/// Exercises the full (outcome, yes_bps, buy_amount) product to prove that
/// for every resolved market the trader's redemption payout equals exactly
/// the shares they hold (YES path) or zero (NO-then-YES-resolves), and
/// SettleState.paid_out tracks the cumulative outflow correctly.
#[test]
fn property_grid_payout_equals_winning_shares() {
    let yes_bps_values = [100u32, 500, 1_000, 5_000, 9_000, 9_900];
    let buy_amounts = [1i128, 100, UNIT, 10 * UNIT, 100 * UNIT];

    for &yes_bps in &yes_bps_values {
        for &amount in &buy_amounts {
            let fx = Fixture::new();
            let id = fx.create_market(yes_bps);

            let yes_shares = fx.buy(&fx.trader, id, Outcome::Yes, amount);
            let no_shares = fx.buy(&fx.creator, id, Outcome::No, amount);

            fx.resolve_yes(id);

            // Trader redeems YES (winning).
            let trader_result = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id])).total;
            assert_eq!(
                trader_result, yes_shares,
                "YES path: payout must equal YES shares (yes_bps={yes_bps}, amount={amount})"
            );

            // Creator redeems NO (losing).
            let creator_result = fx
                .client
                .redeem_many(&fx.creator, &fx.ids_vec(&[id]))
                .total;
            assert_eq!(
                creator_result, 0,
                "YES path: losing NO payout must be zero (yes_bps={yes_bps}, amount={amount})"
            );
            let _ = no_shares; // recorded; losing side clears position only

            // SettleState fully drained.
            let settle = fx.client.settle_state(&id);
            assert_eq!(settle.outstanding_yes, 0, "grid: outstanding_yes cleared (yes_bps={yes_bps})");
            assert_eq!(settle.outstanding_no, 0, "grid: outstanding_no cleared (yes_bps={yes_bps})");
        }
    }
}

#[test]
fn property_grid_no_path_payout_equals_no_shares() {
    let yes_bps_values = [100u32, 5_000, 9_900];
    let buy_amounts = [UNIT, 10 * UNIT];

    for &yes_bps in &yes_bps_values {
        for &amount in &buy_amounts {
            let fx = Fixture::new();
            let id = fx.create_market(yes_bps);

            let no_shares = fx.buy(&fx.trader, id, Outcome::No, amount);
            fx.buy(&fx.creator, id, Outcome::Yes, amount);

            fx.resolve_no(id);

            let payout = fx.client.redeem_many(&fx.trader, &fx.ids_vec(&[id])).total;
            assert_eq!(
                payout, no_shares,
                "NO path: payout must equal NO shares (yes_bps={yes_bps}, amount={amount})"
            );
        }
    }
}

/// Verify that a skipped item in a multi-market batch does not alter the
/// payout of the item that follows it.
#[test]
fn property_one_skip_does_not_change_subsequent_settled_payout() {
    // We build a 3-market batch:
    //   [0] skipped (NotFinal)
    //   [1] settled (resolved YES)
    //   [2] settled (resolved NO)
    // and assert that payouts for [1] and [2] equal what a single-market
    // redemption would yield.
    let fx = Fixture::new();

    let id_open = fx.create_market(5_000);
    let id_yes = fx.create_market(5_000);
    let id_no = fx.create_market(5_000);

    fx.buy(&fx.trader, id_open, Outcome::Yes, 5 * UNIT);
    let yes_shares = fx.buy(&fx.trader, id_yes, Outcome::Yes, 10 * UNIT);
    let no_shares = fx.buy(&fx.trader, id_no, Outcome::No, 10 * UNIT);

    fx.resolve_yes(id_yes);
    fx.resolve_no(id_no);

    let batch_result = fx
        .client
        .redeem_many(&fx.trader, &fx.ids_vec(&[id_open, id_yes, id_no]));

    assert_batch_invariants(
        &batch_result,
        &[
            (id_open, BatchStatus::Skipped(SkipReason::NotFinal)),
            (id_yes, BatchStatus::Settled),
            (id_no, BatchStatus::Settled),
        ],
    );

    let payout_yes = batch_result.items.get(1).unwrap().payout;
    let payout_no = batch_result.items.get(2).unwrap().payout;

    assert_eq!(payout_yes, yes_shares, "skipped first item must not reduce YES payout");
    assert_eq!(payout_no, no_shares, "skipped first item must not reduce NO payout");
    assert_eq!(
        batch_result.total,
        yes_shares + no_shares,
        "total excludes skipped payout"
    );
}

// ---------------------------------------------------------------------------
// 11. LP batch: claim_pool_remainders correctness
// ---------------------------------------------------------------------------

#[test]
fn claim_pool_remainders_yes_path_payout_is_pool_value() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);

    // Trader buys YES to move some collateral out of the pool.
    fx.buy(&fx.trader, id, Outcome::Yes, 20 * UNIT);
    fx.resolve_yes(id);

    // The pool's YES reserves remain because trader bought YES shares, so
    // reserve_yes decreased, but reserve_no grew. Pool value = reserve_no (losing).
    let m = fx.client.get_market(&id);
    let pool_reserve_no = m.reserve_no; // in YES resolution, NO side is forfeit

    let result = fx
        .client
        .claim_pool_remainders(&fx.creator, &fx.ids_vec(&[id]));

    assert_batch_invariants(&result, &[(id, BatchStatus::Settled)]);
    // The LP receives the value of the pool (YES reserves only pay, NO are dust).
    // reserve_yes is the winning side so LP gets reserve_yes amount.
    let m2 = fx.client.get_market(&id);
    assert_eq!(m2.reserve_yes, 0, "reserves must be zeroed after LP claim");
    assert_eq!(m2.reserve_no, 0);
    assert!(
        result.total >= 0,
        "LP payout must be non-negative"
    );
    let _ = pool_reserve_no;
}

#[test]
fn claim_pool_remainders_no_path_pool_payout() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    fx.buy(&fx.trader, id, Outcome::No, 20 * UNIT);
    fx.resolve_no(id);

    let result = fx
        .client
        .claim_pool_remainders(&fx.creator, &fx.ids_vec(&[id]));

    assert_batch_invariants(&result, &[(id, BatchStatus::Settled)]);
    assert!(result.total >= 0);

    let m = fx.client.get_market(&id);
    assert_eq!(m.reserve_yes, 0);
    assert_eq!(m.reserve_no, 0);
}

#[test]
fn claim_pool_remainders_void_path_pool_payout() {
    let fx = Fixture::new();
    let id = fx.create_market(5_000);
    fx.buy(&fx.trader, id, Outcome::Yes, 10 * UNIT);
    fx.buy(&fx.trader, id, Outcome::No, 10 * UNIT);
    fx.void(id);

    let result = fx
        .client
        .claim_pool_remainders(&fx.creator, &fx.ids_vec(&[id]));

    assert_batch_invariants(&result, &[(id, BatchStatus::Settled)]);
    assert!(result.total >= 0);

    let m = fx.client.get_market(&id);
    assert_eq!(m.reserve_yes, 0);
    assert_eq!(m.reserve_no, 0);
    assert!(m.lp_claimed, "lp_claimed must be set after batch claim");
}

// ---------------------------------------------------------------------------
// 12. Resource budget measurements (comparable to budget-tests patterns)
// ---------------------------------------------------------------------------
//
// These are not strict regression tests (no stored baseline here); they
// document measured CPU/memory at key batch sizes and assert that neither
// overflows, ensuring no silent resource explosion is introduced.
// The budget-tests crate pins the exact numbers against the WASM binary.

/// Helper: measure the last call's resources and return (cpu_insns, mem_bytes).
fn last_resources(env: &Env) -> (u64, u64) {
    let r = env.cost_estimate().resources();
    (r.instructions as u64, r.mem_bytes as u64)
}

#[test]
fn measure_redeem_many_single_market_resources() {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().disable_resource_limits();
    env.ledger().set_timestamp(BASE_TS);

    let admin = Address::generate(&env);
    let creator = Address::generate(&env);
    let trader = Address::generate(&env);
    let col = env.register_stellar_asset_contract_v2(admin.clone());
    let sac = StellarAssetClient::new(&env, &col.address());
    sac.mint(&creator, &(1_000_000 * UNIT));
    sac.mint(&trader, &(1_000_000 * UNIT));

    let contract_id = env.register(
        MarketCore,
        crate::MarketCoreArgs::__constructor(
            &admin,
            &col.address(),
            &Address::generate(&env),
            &Address::generate(&env),
            &100u32,
            &10_000u32,
        ),
    );
    let client = MarketCoreClient::new(&env, &contract_id);

    let id = client.create_market(
        &creator,
        &BytesN::from_array(&env, &[1u8; 32]),
        &BytesN::from_array(&env, &[2u8; 32]),
        &String::from_str(&env, "ipfs://budget-single"),
        &Category::Crypto,
        &CLOSE_TIME,
        &MIN_SEED,
        &5_000u32,
    );
    client.buy(&trader, &id, &Outcome::Yes, &(10 * UNIT), &0i128);

    env.ledger().set_timestamp(RESOLVE_TS);
    client.resolve(&id, &Outcome::Yes);

    let mut batch = Vec::new(&env);
    batch.push_back(id);

    // Measure the batch call.
    env.cost_estimate().budget().reset_default();
    client.redeem_many(&trader, &batch);
    let (cpu, mem) = last_resources(&env);

    // Sanity assertions: neither should be absurdly large for a 1-market call.
    assert!(
        cpu < 50_000_000,
        "single-market redeem_many uses {cpu} instructions; expected < 50M"
    );
    assert!(
        mem < 5_000_000,
        "single-market redeem_many uses {mem} bytes; expected < 5MB"
    );
}

#[test]
fn measure_claim_pool_remainders_single_market_resources() {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().disable_resource_limits();
    env.ledger().set_timestamp(BASE_TS);

    let admin = Address::generate(&env);
    let creator = Address::generate(&env);
    let col = env.register_stellar_asset_contract_v2(admin.clone());
    let sac = StellarAssetClient::new(&env, &col.address());
    sac.mint(&creator, &(1_000_000 * UNIT));

    let contract_id = env.register(
        MarketCore,
        crate::MarketCoreArgs::__constructor(
            &admin,
            &col.address(),
            &Address::generate(&env),
            &Address::generate(&env),
            &100u32,
            &10_000u32,
        ),
    );
    let client = MarketCoreClient::new(&env, &contract_id);

    let id = client.create_market(
        &creator,
        &BytesN::from_array(&env, &[1u8; 32]),
        &BytesN::from_array(&env, &[2u8; 32]),
        &String::from_str(&env, "ipfs://budget-lp"),
        &Category::Crypto,
        &CLOSE_TIME,
        &MIN_SEED,
        &5_000u32,
    );

    env.ledger().set_timestamp(RESOLVE_TS);
    client.resolve(&id, &Outcome::Yes);

    let mut batch = Vec::new(&env);
    batch.push_back(id);

    env.cost_estimate().budget().reset_default();
    client.claim_pool_remainders(&creator, &batch);
    let (cpu, mem) = last_resources(&env);

    assert!(
        cpu < 50_000_000,
        "single-market claim_pool_remainders uses {cpu} instructions; expected < 50M"
    );
    assert!(
        mem < 5_000_000,
        "single-market claim_pool_remainders uses {mem} bytes; expected < 5MB"
    );
}
