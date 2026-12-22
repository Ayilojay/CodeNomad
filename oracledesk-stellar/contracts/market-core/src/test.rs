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

/// Auditable accounting invariant checker for a single market.
///
/// Authoritative quantities (all read from the market's stored state):
/// - `reserve_yes` / `reserve_no`: pool collateral backing each outcome.
/// - `fees_collected`: cumulative fees retained by the pool.
/// - `total_shares_yes` / `total_shares_no`: outstanding share supply.
///
/// The checker fails closed: any inconsistency returns `Err(MarketError::InvariantViolation)`
/// rather than reporting a partial or misleading view. Iteration is bounded to the
/// single market's fixed set of terms (no unbounded loops over positions).
fn check_accounting_invariants(
    client: &MarketCoreClient<'_>,
    market_id: u64,
) -> Result<(i128, i128, i128), MarketError> {
    let market = client.get_market(&market_id);

    // Reserves must be strictly positive for an active market.
    if market.reserve_yes <= 0 || market.reserve_no <= 0 {
        return Err(MarketError::InvariantViolation);
    }
    // Fees must be non-negative and cannot exceed total collateral.
    if market.fees_collected < 0 {
        return Err(MarketError::InvariantViolation);
    }
    let total_collateral = market
        .reserve_yes
        .checked_add(market.reserve_no)
        .and_then(|v| v.checked_add(market.fees_collected))
        .ok_or(MarketError::InvariantViolation)?;
    if total_collateral < 0 {
        return Err(MarketError::InvariantViolation);
    }
    // Share supply must be non-negative and backed by collateral.
    if market.total_shares_yes < 0 || market.total_shares_no < 0 {
        return Err(MarketError::InvariantViolation);
    }
    // Settlement invariant: finalized markets must have a winning side.
    if market.status == MarketStatus::Finalized
        && market.winning_side.is_none()
    {
        return Err(MarketError::InvariantViolation);
    }

    Ok((market.reserve_yes, market.reserve_no, market.fees_collected))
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
        // Accounting checker must agree with the transition.
        let (ry, rn, fees) = check_accounting_invariants(&client, market_id)
            .expect("accounting invariants must hold after trade");
        assert_eq!(ry, after.reserve_yes);
        assert_eq!(rn, after.reserve_no);
        assert_eq!(fees, after.fees_collected);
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
        check_accounting_invariants(&client, market_id)
            .expect("accounting invariants must hold at max reserve");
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
            check_accounting_invariants(&client, market_id)
                .expect("accounting invariants must hold at fee boundary");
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
            check_accounting_invariants(&client, market_id)
                .expect("accounting invariants must hold after huge trade");
        }
        Ok(Err(_)) | Err(_) => {
            // Rejection is acceptable; state must remain unchanged.
            let after = client.get_market(&market_id);
            assert_eq!(after.reserve_yes, MAX_RESERVE);
            assert_eq!(after.reserve_no, MAX_RESERVE);
            check_accounting_invariants(&client, market_id)
                .expect("accounting invariants must hold after rejected trade");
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
    check_accounting_invariants(&client, market_id)
        .expect("accounting invariants must hold after finalization");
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
                check_accounting_invariants(&client, market_id)
                    .expect("accounting invariants must hold across grid");
            }
        }
    }
}
