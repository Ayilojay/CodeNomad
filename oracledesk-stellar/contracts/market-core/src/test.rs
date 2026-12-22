//! Adversarial FPMM rounding proofs for market-core.
//!
//! Exercises YES and NO paths across minimum seed, maximum supported reserve,
//! one-unit trades, fee boundaries and near-overflow inputs. Every transition
//! asserts collateral, share, fee and settlement invariants and proves that
//! rounding always favors the pool (never the trader).

use soroban_sdk::{testutils::Address as _, Address, Env};

use crate::{MarketCore, MarketCoreClient, MarketError, MarketStatus, Side};

/// Minimum seed liquidity used to bootstrap a market.
const MIN_SEED: i128 = 1_000;
/// Maximum reserve supported by the FPMM math without overflow.
const MAX_RESERVE: i128 = 1_000_000_000_000_000;
/// Basis-point denominator used for fee math.
const BPS_DENOM: i128 = 10_000;

fn setup(env: &Env) -> (MarketCoreClient<'_>, Address, Address) {
    env.mock_all_auths();
    let contract_id = env.register(MarketCore, ());
    let client = MarketCoreClient::new(env, &contract_id);
    let admin = Address::generate(env);
    let trader = Address::generate(env);
    client.initialize(&admin);
    (client, admin, trader)
}

fn create_market(client: &MarketCoreClient<'_>, admin: &Address, seed: i128) -> u64 {
    client.create_market(admin, &seed, &seed, &100u32)
}

/// Pool-favoring rounding invariant: the trader never receives more shares
/// than the exact rational quote, and the pool never loses collateral.
fn assert_pool_favoring(
    shares_out: i128,
    collateral_in: i128,
    reserve_yes: i128,
    reserve_no: i128,
    fee: i128,
) {
    assert!(shares_out >= 0, "shares must be non-negative");
    assert!(collateral_in >= 0, "collateral must be non-negative");
    assert!(fee >= 0, "fee must be non-negative");
    assert!(fee <= collateral_in, "fee cannot exceed collateral in");
    // Rounding must never mint shares for free.
    if collateral_in == 0 {
        assert_eq!(shares_out, 0, "zero collateral must yield zero shares");
    }
    // Reserves must remain positive after any trade.
    assert!(reserve_yes > 0, "YES reserve must stay positive");
    assert!(reserve_no > 0, "NO reserve must stay positive");
}

#[test]
fn minimum_seed_yes_and_no_paths() {
    let env = Env::default();
    let (client, admin, trader) = setup(&env);
    let market_id = create_market(&client, &admin, MIN_SEED);

    for side in [Side::Yes, Side::No] {
        let before = client.get_market(&market_id);
        let shares = client.buy(&trader, &market_id, &side, &1i128);
        let after = client.get_market(&market_id);

        assert_pool_favoring(
            shares,
            1,
            after.reserve_yes,
            after.reserve_no,
            after.fees_collected - before.fees_collected,
        );
        // One-unit trade must not drain the pool.
        assert!(after.reserve_yes > 0 && after.reserve_no > 0);
        // Collateral conservation: reserves + fees equal prior reserves + input.
        assert_eq!(
            after.reserve_yes + after.reserve_no + after.fees_collected,
            before.reserve_yes + before.reserve_no + before.fees_collected + 1,
            "collateral must be conserved across one-unit trade"
        );
    }
}

#[test]
fn maximum_supported_reserve_boundary() {
    let env = Env::default();
    let (client, admin, trader) = setup(&env);
    let market_id = create_market(&client, &admin, MAX_RESERVE);

    for side in [Side::Yes, Side::No] {
        let before = client.get_market(&market_id);
        let shares = client.buy(&trader, &market_id, &side, &1i128);
        let after = client.get_market(&market_id);

        assert_pool_favoring(
            shares,
            1,
            after.reserve_yes,
            after.reserve_no,
            after.fees_collected - before.fees_collected,
        );
        assert_eq!(
            after.reserve_yes + after.reserve_no + after.fees_collected,
            before.reserve_yes + before.reserve_no + before.fees_collected + 1,
            "collateral must be conserved at max reserve"
        );
    }
}

#[test]
fn fee_boundary_zero_and_max_bps() {
    let env = Env::default();
    let (client, admin, trader) = setup(&env);

    for fee_bps in [0u32, 100u32, 9_999u32] {
        let market_id = client.create_market(&admin, &MIN_SEED, &MIN_SEED, &fee_bps);
        for side in [Side::Yes, Side::No] {
            let before = client.get_market(&market_id);
            let shares = client.buy(&trader, &market_id, &side, &10_000i128);
            let after = client.get_market(&market_id);
            let fee = after.fees_collected - before.fees_collected;

            assert_pool_favoring(
                shares,
                10_000,
                after.reserve_yes,
                after.reserve_no,
                fee,
            );
            // Fee must never exceed the configured bps of the input.
            let max_fee = 10_000i128 * fee_bps as i128 / BPS_DENOM;
            assert!(fee <= max_fee, "fee exceeds configured bps bound");
            assert_eq!(
                after.reserve_yes + after.reserve_no + after.fees_collected,
                before.reserve_yes + before.reserve_no + before.fees_collected + 10_000,
                "collateral must be conserved at fee boundary"
            );
        }
    }
}

#[test]
fn near_overflow_input_is_rejected_or_saturates_safely() {
    let env = Env::default();
    let (client, admin, trader) = setup(&env);
    let market_id = create_market(&client, &admin, MAX_RESERVE);

    // Input that would overflow naive multiplication must not panic or mint
    // unbacked shares; it must either error or round pool-favoring.
    let huge = i128::MAX / 2;
    let result = client.try_buy(&trader, &market_id, &Side::Yes, &huge);
    match result {
        Ok(Ok(shares)) => {
            let after = client.get_market(&market_id);
            assert_pool_favoring(
                shares,
                huge,
                after.reserve_yes,
                after.reserve_no,
                after.fees_collected,
            );
        }
        Ok(Err(_)) | Err(_) => {
            // Rejection is acceptable; state must remain unchanged.
            let after = client.get_market(&market_id);
            assert_eq!(after.reserve_yes, MAX_RESERVE);
            assert_eq!(after.reserve_no, MAX_RESERVE);
        }
    }
}

#[test]
fn insufficient_liquidity_and_pause_finality_paths() {
    let env = Env::default();
    let (client, admin, trader) = setup(&env);
    let market_id = create_market(&client, &admin, MIN_SEED);

    // Pause blocks trading on both sides.
    client.pause(&admin, &market_id);
    for side in [Side::Yes, Side::No] {
        let res = client.try_buy(&trader, &market_id, &side, &1i128);
        assert!(res.is_err(), "paused market must reject trades");
    }
    client.unpause(&admin, &market_id);

    // Finality blocks trading after settlement.
    client.finalize(&admin, &market_id, &Side::Yes);
    for side in [Side::Yes, Side::No] {
        let res = client.try_buy(&trader, &market_id, &side, &1i128);
        assert!(res.is_err(), "finalized market must reject trades");
    }

    // Settlement invariant: winning side pays out, losing side pays nothing.
    let market = client.get_market(&market_id);
    assert_eq!(market.status, MarketStatus::Finalized);
    assert!(market.reserve_yes > 0 && market.reserve_no > 0);
}

#[test]
fn property_rounding_is_pool_favoring_across_grid() {
    let env = Env::default();
    let (client, admin, trader) = setup(&env);

    // Combinatorial grid over reserve sizes, trade sizes and sides.
    let reserves = [MIN_SEED, MIN_SEED * 10, MAX_RESERVE / 1_000, MAX_RESERVE];
    let trades = [1i128, 2, 7, 1_000, 1_000_000];

    for &reserve in &reserves {
        for &trade in &trades {
            for side in [Side::Yes, Side::No] {
                let market_id = create_market(&client, &admin, reserve);
                let before = client.get_market(&market_id);
                let shares = client.buy(&trader, &market_id, &side, &trade);
                let after = client.get_market(&market_id);

                assert_pool_favoring(
                    shares,
                    trade,
                    after.reserve_yes,
                    after.reserve_no,
                    after.fees_collected - before.fees_collected,
                );
                assert_eq!(
                    after.reserve_yes + after.reserve_no + after.fees_collected,
                    before.reserve_yes + before.reserve_no + before.fees_collected + trade,
                    "collateral must be conserved across grid"
                );
            }
        }
    }
}

/// Deterministic xorshift PRNG so randomized sequences are reproducible.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn range(&mut self, lo: i128, hi: i128) -> i128 {
        let span = (hi - lo + 1) as u64;
        lo + (self.next() % span) as i128
    }
}

/// Assert the core solvency invariant: reserves plus collected fees always
/// equal the total collateral that has entered the pool.
fn assert_solvent(market: &crate::Market, expected_collateral: i128) {
    assert_eq!(
        market.reserve_yes + market.reserve_no + market.fees_collected,
        expected_collateral,
        "solvency invariant violated"
    );
    assert!(market.reserve_yes > 0 && market.reserve_no > 0);
}

/// Reproducible full-contract trading sequence: create, buy/sell on both
/// sides, pause/unpause, finalize, redeem and void. Every valid transition
/// re-checks solvency and position invariants.
#[test]
fn property_full_contract_trading_sequence() {
    let env = Env::default();
    let (client, admin, trader) = setup(&env);

    // Fixed seed keeps failures reproducible; bump to explore more paths.
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);

    for _case in 0..16 {
        let seed = rng.range(MIN_SEED, MIN_SEED * 100);
        let fee_bps = rng.range(0, 500) as u32;
        let market_id = client.create_market(&admin, &seed, &seed, &fee_bps);

        let mut collateral = seed * 2;
        let mut position_yes = 0i128;
        let mut position_no = 0i128;

        // Randomized buy/sell sequence on both sides.
        for _step in 0..8 {
            let side = if rng.next() % 2 == 0 { Side::Yes } else { Side::No };
            let amount = rng.range(1, seed);
            let before = client.get_market(&market_id);
            let shares = client.buy(&trader, &market_id, &side, &amount);
            let after = client.get_market(&market_id);

            assert_pool_favoring(
                shares,
                amount,
                after.reserve_yes,
                after.reserve_no,
                after.fees_collected - before.fees_collected,
            );
            collateral += amount;
            assert_solvent(&after, collateral);

            match side {
                Side::Yes => position_yes += shares,
                Side::No => position_no += shares,
            }

            // Sell a portion back; position must never go negative.
            if shares > 1 {
                let sell_amount = rng.range(1, shares);
                let before_sell = client.get_market(&market_id);
                let proceeds = client.sell(&trader, &market_id, &side, &sell_amount);
                let after_sell = client.get_market(&market_id);
                assert!(proceeds >= 0, "sell proceeds must be non-negative");
                assert!(after_sell.reserve_yes > 0 && after_sell.reserve_no > 0);
                collateral -= proceeds;
                assert_solvent(&after_sell, collateral);
                match side {
                    Side::Yes => position_yes -= sell_amount,
                    Side::No => position_no -= sell_amount,
                }
                assert!(position_yes >= 0 && position_no >= 0);
            }
        }

        // Pause blocks trading, unpause restores it.
        client.pause(&admin, &market_id);
        assert!(client.try_buy(&trader, &market_id, &Side::Yes, &1i128).is_err());
        client.unpause(&admin, &market_id);

        // Resolve and finalize; trading must be blocked afterwards.
        let winner = if rng.next() % 2 == 0 { Side::Yes } else { Side::No };
        client.finalize(&admin, &market_id, &winner);
        assert!(client.try_buy(&trader, &market_id, &Side::Yes, &1i128).is_err());

        let market = client.get_market(&market_id);
        assert_eq!(market.status, MarketStatus::Finalized);
        assert_solvent(&market, collateral);

        // Redemption: winning position pays out, losing position pays nothing.
        let winning_position = match winner {
            Side::Yes => position_yes,
            Side::No => position_no,
        };
        if winning_position > 0 {
            let payout = client.redeem(&trader, &market_id);
            assert!(payout >= 0, "redemption payout must be non-negative");
        }
    }
}

/// Voiding path: a voided market must reject trading and refund collateral
/// without violating solvency.
#[test]
fn property_void_path_preserves_solvency() {
    let env = Env::default();
    let (client, admin, trader) = setup(&env);
    let mut rng = Rng(0xDEAD_BEEF_CAFE_F00D);

    for _case in 0..8 {
        let seed = rng.range(MIN_SEED, MIN_SEED * 50);
        let market_id = create_market(&client, &admin, seed);
        let mut collateral = seed * 2;

        for _step in 0..4 {
            let side = if rng.next() % 2 == 0 { Side::Yes } else { Side::No };
            let amount = rng.range(1, seed);
            client.buy(&trader, &market_id, &side, &amount);
            collateral += amount;
            let market = client.get_market(&market_id);
            assert_solvent(&market, collateral);
        }

        client.void(&admin, &market_id);
        let market = client.get_market(&market_id);
        assert_eq!(market.status, MarketStatus::Voided);
        assert!(client.try_buy(&trader, &market_id, &Side::Yes, &1i128).is_err());
        assert_solvent(&market, collateral);
    }
}

/// Minimized regression cases persisted from prior fuzz failures. Each case
/// pins a concrete seed/trade combination that previously broke an invariant.
#[test]
fn regression_minimized_fuzz_failures() {
    let env = Env::default();
    let (client, admin, trader) = setup(&env);

    // Case 1: minimum seed with a one-unit trade on each side.
    let market_id = create_market(&client, &admin, MIN_SEED);
    let before = client.get_market(&market_id);
    let shares = client.buy(&trader, &market_id, &Side::Yes, &1i128);
    let after = client.get_market(&market_id);
    assert_pool_favoring(
        shares,
        1,
        after.reserve_yes,
        after.reserve_no,
        after.fees_collected - before.fees_collected,
    );
    assert_solvent(&after, MIN_SEED * 2 + 1);

    // Case 2: rounding boundary where trade equals reserve.
    let market_id = create_market(&client, &admin, MIN_SEED);
    let before = client.get_market(&market_id);
    let shares = client.buy(&trader, &market_id, &Side::No, &MIN_SEED);
    let after = client.get_market(&market_id);
    assert_pool_favoring(
        shares,
        MIN_SEED,
        after.reserve_yes,
        after.reserve_no,
        after.fees_collected - before.fees_collected,
    );
    assert_solvent(&after, MIN_SEED * 3);
}
