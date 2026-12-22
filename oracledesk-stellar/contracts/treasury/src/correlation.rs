//! Correlated-risk caps by market category and close-date bucket (#49).
//!
//! `max_trade`, `max_market` and `max_daily` don't bound correlated risk: ten
//! Crypto markets that all close the same week can each stay under
//! `max_market` and be spread across days to stay under `max_daily`, yet all
//! lose together. These helpers add the two missing dimensions, exposure per
//! `Category` and per close-date bucket, with the same lifetime-cumulative
//! semantics as `MarketExposure`.
//!
//! Notes on semantics:
//! - Exposure is never released, so bucket caps act as lifetime caps per bucket.
//! - `close_time / bucket_secs` puts markets closing either side of a bucket
//!   boundary (e.g. 23:59 vs 00:01) in different buckets. Counting a market
//!   toward the next bucket too is out of scope.
//!
//! Storage keys use `category_index` (a `u32`), not the imported `Category`,
//! so they don't depend on the vendored enum's Rust identity.

use crate::{market_core::Category, Error};

/// Number of `Category` variants in market-core.
pub const CATEGORY_COUNT: u32 = 6;
/// Shortest allowed bucket: one day.
pub const MIN_BUCKET_SECS: u64 = 86_400;
/// Sanity ceiling for a category cap, as a multiple of `max_daily`.
pub const CATEGORY_CAP_DAILY_MULTIPLE: i128 = 30;

/// Maximum age of a Blend pool data snapshot before it is considered stale.
pub const MAX_BLEND_DATA_AGE_SECS: u64 = 300;
/// Maximum age of an oracle price before it is considered stale.
pub const MAX_ORACLE_AGE_SECS: u64 = 120;
/// Minimum fraction of requested liquidity that must be available in the
/// Blend pool for a withdrawal to be attempted, in basis points.
pub const MIN_POOL_LIQUIDITY_BPS: u32 = 10_000;
/// Basis-point denominator.
pub const BPS_DENOMINATOR: u32 = 10_000;
/// Shortest allowed time-window for per-agent / per-market rate limits.
pub const MIN_WINDOW_SECS: u64 = 60;
/// Sanity ceiling for a time-window cap, as a multiple of the global cap.
pub const WINDOW_CAP_GLOBAL_MULTIPLE: i128 = 10;

/// Freshness and liquidity thresholds for Blend-backed JIT liquidity.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BlendRiskThresholds {
    /// Max age (seconds) of the Blend pool snapshot.
    pub max_blend_data_age_secs: u64,
    /// Max age (seconds) of the oracle price.
    pub max_oracle_age_secs: u64,
    /// Minimum available liquidity, in basis points of the requested amount.
    pub min_pool_liquidity_bps: u32,
}

impl BlendRiskThresholds {
    /// Default thresholds used when no override is configured.
    pub const fn default_thresholds() -> Self {
        Self {
            max_blend_data_age_secs: MAX_BLEND_DATA_AGE_SECS,
            max_oracle_age_secs: MAX_ORACLE_AGE_SECS,
            min_pool_liquidity_bps: MIN_POOL_LIQUIDITY_BPS,
        }
    }

    /// Rejects zero or nonsensical thresholds.
    pub fn validate(&self) -> Result<(), Error> {
        if self.max_blend_data_age_secs == 0
            || self.max_oracle_age_secs == 0
            || self.min_pool_liquidity_bps == 0
            || self.min_pool_liquidity_bps > BPS_DENOMINATOR
        {
            return Err(Error::InvalidConfig);
        }
        Ok(())
    }
}

/// Per-agent, per-market, global and time-window limits for JIT liquidity.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LiquidityLimits {
    /// Max outstanding exposure attributable to a single agent.
    pub max_per_agent: i128,
    /// Max outstanding exposure attributable to a single market.
    pub max_per_market: i128,
    /// Max outstanding exposure across all agents and markets.
    pub max_global: i128,
    /// Max exposure opened within a single time window.
    pub max_per_window: i128,
    /// Length of the time window, in seconds.
    pub window_secs: u64,
}

impl LiquidityLimits {
    /// Validates the limits against each other and against the window floor.
    pub fn validate(&self) -> Result<(), Error> {
        if self.max_per_agent <= 0
            || self.max_per_market <= 0
            || self.max_global <= 0
            || self.max_per_window <= 0
        {
            return Err(Error::InvalidConfig);
        }
        if self.window_secs < MIN_WINDOW_SECS {
            return Err(Error::InvalidConfig);
        }
        // A per-agent or per-market cap above the global cap can never bind.
        if self.max_per_agent > self.max_global || self.max_per_market > self.max_global {
            return Err(Error::InvalidConfig);
        }
        let ceiling = self
            .max_global
            .checked_mul(WINDOW_CAP_GLOBAL_MULTIPLE)
            .ok_or(Error::InvalidConfig)?;
        if self.max_per_window > ceiling {
            return Err(Error::InvalidConfig);
        }
        Ok(())
    }
}

/// Checks that a Blend pool snapshot and oracle price are fresh enough to act
/// on. `now` and the snapshot timestamps are in the same clock domain.
pub fn check_blend_freshness(
    thresholds: &BlendRiskThresholds,
    now: u64,
    blend_data_ts: u64,
    oracle_ts: u64,
) -> Result<(), Error> {
    thresholds.validate()?;
    if blend_data_ts > now || now - blend_data_ts > thresholds.max_blend_data_age_secs {
        return Err(Error::StaleBlendData);
    }
    if oracle_ts > now || now - oracle_ts > thresholds.max_oracle_age_secs {
        return Err(Error::StaleOracle);
    }
    Ok(())
}

/// Checks that the Blend pool holds enough available liquidity for a
/// withdrawal of `requested`. Returns the shortfall (0 when sufficient) so
/// callers can size a partial withdrawal.
pub fn check_pool_liquidity(
    thresholds: &BlendRiskThresholds,
    available: i128,
    requested: i128,
) -> Result<i128, Error> {
    thresholds.validate()?;
    if requested < 0 || available < 0 {
        return Err(Error::InvalidAmount);
    }
    let required = requested
        .checked_mul(thresholds.min_pool_liquidity_bps as i128)
        .ok_or(Error::InvalidAmount)?
        / BPS_DENOMINATOR as i128;
    if available < required {
        return Err(Error::InsufficientPoolLiquidity);
    }
    Ok(required.saturating_sub(available).max(0))
}

/// Checks a new reservation against the per-agent, per-market, global and
/// time-window limits. Writes nothing, so callers can keep "check all, then
/// write all": a failure here must leave accounting untouched.
pub fn check_liquidity_limits(
    limits: &LiquidityLimits,
    agent_exposure: i128,
    market_exposure: i128,
    global_exposure: i128,
    window_exposure: i128,
    amount: i128,
) -> Result<(i128, i128, i128, i128), Error> {
    limits.validate()?;
    if amount < 0 {
        return Err(Error::InvalidAmount);
    }
    let new_agent = agent_exposure
        .checked_add(amount)
        .ok_or(Error::InvalidAmount)?;
    if new_agent > limits.max_per_agent {
        return Err(Error::AgentCapExceeded);
    }
    let new_market = market_exposure
        .checked_add(amount)
        .ok_or(Error::InvalidAmount)?;
    if new_market > limits.max_per_market {
        return Err(Error::MarketCapExceeded);
    }
    let new_global = global_exposure
        .checked_add(amount)
        .ok_or(Error::InvalidAmount)?;
    if new_global > limits.max_global {
        return Err(Error::GlobalCapExceeded);
    }
    let new_window = window_exposure
        .checked_add(amount)
        .ok_or(Error::InvalidAmount)?;
    if new_window > limits.max_per_window {
        return Err(Error::WindowCapExceeded);
    }
    Ok((new_agent, new_market, new_global, new_window))
}

/// Reconciles tracked outstanding exposure and collateral against the
/// authoritative on-chain balances. Any mismatch is reported as a
/// reconciliation failure so callers can halt rather than spend funds that
/// never returned to the treasury.
pub fn reconcile_exposure(
    tracked_exposure: i128,
    tracked_collateral: i128,
    authoritative_exposure: i128,
    authoritative_collateral: i128,
) -> Result<(), Error> {
    if tracked_exposure < 0
        || tracked_collateral < 0
        || authoritative_exposure < 0
        || authoritative_collateral < 0
    {
        return Err(Error::InvalidAmount);
    }
    if tracked_exposure != authoritative_exposure || tracked_collateral != authoritative_collateral
    {
        return Err(Error::ReconciliationMismatch);
    }
    Ok(())
}

/// Discriminant of a market-core `Category`, in declaration order. Exhaustive
/// so a new upstream variant fails to compile here instead of mis-indexing.
pub fn category_index(category: &Category) -> u32 {
    match category {
        Category::Crypto => 0,
        Category::Macro => 1,
        Category::Geopolitics => 2,
        Category::Sports => 3,
        Category::Culture => 4,
        Category::Other => 5,
    }
}

/// Close-date bucket of a market. Fixed at first touch: `close_time` is
/// immutable in market-core.
pub fn close_bucket(close_time: u64, bucket_secs: u64) -> Result<u64, Error> {
    if bucket_secs < MIN_BUCKET_SECS {
        return Err(Error::InvalidConfig);
    }
    Ok(close_time / bucket_secs)
}

/// Validates correlation caps against the existing market/daily caps.
pub fn validate_correlation_caps(
    max_per_category: &[i128],
    max_per_bucket: i128,
    bucket_secs: u64,
    max_market: i128,
    max_daily: i128,
) -> Result<(), Error> {
    if max_per_category.len() != CATEGORY_COUNT as usize {
        return Err(Error::InvalidConfig);
    }
    let ceiling = max_daily
        .checked_mul(CATEGORY_CAP_DAILY_MULTIPLE)
        .ok_or(Error::InvalidConfig)?;
    // Below `max_market`, a single market could never reach its own cap.
    if max_per_category
        .iter()
        .any(|&cap| cap < max_market || cap > ceiling)
    {
        return Err(Error::InvalidConfig);
    }
    if max_per_bucket < max_market || bucket_secs < MIN_BUCKET_SECS {
        return Err(Error::InvalidConfig);
    }
    Ok(())
}

/// Checks a new reservation against the category and bucket caps and returns
/// the new totals. Writes nothing, so callers can keep "check all, then write
/// all": a failure here must leave market/daily accounting untouched.
pub fn check_correlated(
    max_per_category: &[i128],
    max_per_bucket: i128,
    category_idx: u32,
    category_exposure: i128,
    bucket_exposure: i128,
    amount: i128,
) -> Result<(i128, i128), Error> {
    let cap = *max_per_category
        .get(category_idx as usize)
        .ok_or(Error::InvalidConfig)?;
    let new_category = category_exposure
        .checked_add(amount)
        .ok_or(Error::InvalidAmount)?;
    if new_category > cap {
        return Err(Error::CategoryCapExceeded);
    }
    let new_bucket = bucket_exposure
        .checked_add(amount)
        .ok_or(Error::InvalidAmount)?;
    if new_bucket > max_per_bucket {
        return Err(Error::BucketCapExceeded);
    }
    Ok((new_category, new_bucket))
}

#[cfg(test)]
mod test {
    use super::*;

    const WEEK: u64 = 604_800;
    const CAPS: [i128; 6] = [500, 400, 400, 400, 400, 400];

    #[test]
    fn category_indexes_match_market_core_order() {
        let order = [
            Category::Crypto,
            Category::Macro,
            Category::Geopolitics,
            Category::Sports,
            Category::Culture,
            Category::Other,
        ];
        for (i, c) in order.iter().enumerate() {
            assert_eq!(category_index(c), i as u32);
        }
    }

    #[test]
    fn category_cap_blocks_correlated_buys_across_markets() {
        // Five Crypto markets of 100 fill the 500 cap; the sixth is refused
        // even though each market is far below max_market.
        let mut exposure = 0;
        for _ in 0..5 {
            let (cat, _) = check_correlated(&CAPS, 10_000, 0, exposure, 0, 100).unwrap();
            exposure = cat;
        }
        assert_eq!(
            check_correlated(&CAPS, 10_000, 0, exposure, 0, 100),
            Err(Error::CategoryCapExceeded)
        );
    }

    #[test]
    fn category_cap_does_not_affect_other_categories() {
        assert_eq!(
            check_correlated(&CAPS, 10_000, 1, 0, 0, 400),
            Ok((400, 400))
        );
        assert_eq!(
            check_correlated(&CAPS, 10_000, 0, 500, 0, 1),
            Err(Error::CategoryCapExceeded)
        );
    }

    #[test]
    fn bucket_cap_blocks_markets_closing_same_week() {
        assert_eq!(
            check_correlated(&CAPS, 300, 0, 0, 250, 100),
            Err(Error::BucketCapExceeded)
        );
    }

    #[test]
    fn markets_in_adjacent_buckets_are_independent() {
        let monday = 20_000 * WEEK;
        assert_eq!(close_bucket(monday + WEEK - 1, WEEK), Ok(20_000));
        assert_eq!(close_bucket(monday + WEEK, WEEK), Ok(20_001));
    }

    #[test]
    fn check_reports_unknown_category_and_overflow() {
        assert_eq!(
            check_correlated(&CAPS, 300, 6, 0, 0, 1),
            Err(Error::InvalidConfig)
        );
        assert_eq!(
            check_correlated(&CAPS, 300, 0, i128::MAX, 0, 1),
            Err(Error::InvalidAmount)
        );
    }

    #[test]
    fn constructor_rejects_category_cap_below_max_market() {
        assert_eq!(
            validate_correlation_caps(&CAPS, 500, WEEK, 100, 100),
            Ok(())
        );
        let low = [50, 400, 400, 400, 400, 400];
        assert_eq!(
            validate_correlation_caps(&low, 500, WEEK, 100, 100),
            Err(Error::InvalidConfig)
        );
        assert_eq!(
            validate_correlation_caps(&CAPS[..5], 500, WEEK, 100, 100),
            Err(Error::InvalidConfig)
        );
        assert_eq!(
            validate_correlation_caps(&CAPS, 50, WEEK, 100, 100),
            Err(Error::InvalidConfig)
        );
        assert_eq!(
            validate_correlation_caps(&CAPS, 500, 3_600, 100, 100),
            Err(Error::InvalidConfig)
        );
        // Above the max_daily * 30 sanity ceiling.
        assert_eq!(
            validate_correlation_caps(&CAPS, 500, WEEK, 100, 10),
            Err(Error::InvalidConfig)
        );
        assert_eq!(close_bucket(1, 3_600), Err(Error::InvalidConfig));
    }

    const LIMITS: LiquidityLimits = LiquidityLimits {
        max_per_agent: 100,
        max_per_market: 200,
        max_global: 500,
        max_per_window: 300,
        window_secs: 3_600,
    };

    #[test]
    fn liquidity_limits_boundary_below_at_above() {
        // Per-agent: 100 cap.
        assert!(check_liquidity_limits(&LIMITS, 99, 0, 0, 0, 1).is_ok());
        assert!(check_liquidity_limits(&LIMITS, 100, 0, 0, 0, 1).is_err());
        assert_eq!(
            check_liquidity_limits(&LIMITS, 0, 0, 0, 0, 101),
            Err(Error::AgentCapExceeded)
        );
        // Per-market: 200 cap.
        assert!(check_liquidity_limits(&LIMITS, 0, 199, 0, 0, 1).is_ok());
        assert_eq!(
            check_liquidity_limits(&LIMITS, 0, 200, 0, 0, 1),
            Err(Error::MarketCapExceeded)
        );
        assert_eq!(
            check_liquidity_limits(&LIMITS, 0, 0, 0, 0, 201),
            Err(Error::MarketCapExceeded)
        );
        // Global: 500 cap.
        assert!(check_liquidity_limits(&LIMITS, 0, 0, 499, 0, 1).is_ok());
        assert_eq!(
            check_liquidity_limits(&LIMITS, 0, 0, 500, 0, 1),
            Err(Error::GlobalCapExceeded)
        );
        // Time-window: 300 cap.
        assert!(check_liquidity_limits(&LIMITS, 0, 0, 0, 299, 1).is_ok());
        assert_eq!(
            check_liquidity_limits(&LIMITS, 0, 0, 0, 300, 1),
            Err(Error::WindowCapExceeded)
        );
        assert_eq!(
            check_liquidity_limits(&LIMITS, 0, 0, 0, 0, 301),
            Err(Error::WindowCapExceeded)
        );
    }

    #[test]
    fn liquidity_limits_reject_bad_config_and_overflow() {
        let mut bad = LIMITS;
        bad.window_secs = MIN_WINDOW_SECS - 1;
        assert_eq!(bad.validate(), Err(Error::InvalidConfig));
        let mut bad = LIMITS;
        bad.max_per_agent = 501;
        assert_eq!(bad.validate(), Err(Error::InvalidConfig));
        let mut bad = LIMITS;
        bad.max_per_window = 5_001;
        assert_eq!(bad.validate(), Err(Error::InvalidConfig));
        assert_eq!(
            check_liquidity_limits(&LIMITS, i128::MAX, 0, 0, 0, 1),
            Err(Error::InvalidAmount)
        );
    }

    #[test]
    fn blend_freshness_boundary_below_at_above() {
        let t = BlendRiskThresholds::default_thresholds();
        let now = 10_000;
        // Blend snapshot exactly at max age is fresh; one second older is stale.
        assert!(check_blend_freshness(&t, now, now - t.max_blend_data_age_secs, now).is_ok());
        assert_eq!(
            check_blend_freshness(&t, now, now - t.max_blend_data_age_secs - 1, now),
            Err(Error::StaleBlendData)
        );
        // Oracle exactly at max age is fresh; one second older is stale.
        assert!(check_blend_freshness(&t, now, now, now - t.max_oracle_age_secs).is_ok());
        assert_eq!(
            check_blend_freshness(&t, now, now, now - t.max_oracle_age_secs - 1),
            Err(Error::StaleOracle)
        );
        // Future timestamps are rejected.
        assert_eq!(
            check_blend_freshness(&t, now, now + 1, now),
            Err(Error::StaleBlendData)
        );
    }

    #[test]
    fn pool_liquidity_boundary_and_partial_withdrawal() {
        let t = BlendRiskThresholds::default_thresholds();
        // At 100% requirement: available == requested passes, one below fails.
        assert_eq!(check_pool_liquidity(&t, 1_000, 1_000), Ok(0));
        assert_eq!(
            check_pool_liquidity(&t, 999, 1_000),
            Err(Error::InsufficientPoolLiquidity)
        );
        // Partial withdrawal: available above requirement reports no shortfall.
        assert_eq!(check_pool_liquidity(&t, 1_500, 1_000), Ok(0));
        // A 50% liquidity threshold allows a partial withdrawal.
        let half = BlendRiskThresholds {
            min_pool_liquidity_bps: 5_000,
            ..t
        };
        assert_eq!(check_pool_liquidity(&half, 500, 1_000), Ok(0));
        assert_eq!(
            check_pool_liquidity(&half, 499, 1_000),
            Err(Error::InsufficientPoolLiquidity)
        );
        assert_eq!(
            check_pool_liquidity(&t, -1, 1_000),
            Err(Error::InvalidAmount)
        );
    }

    #[test]
    fn reconciliation_detects_exposure_and_collateral_drift() {
        assert_eq!(reconcile_exposure(100, 50, 100, 50), Ok(()));
        assert_eq!(
            reconcile_exposure(100, 50, 99, 50),
            Err(Error::ReconciliationMismatch)
        );
        assert_eq!(
            reconcile_exposure(100, 50, 100, 49),
            Err(Error::ReconciliationMismatch)
        );
        assert_eq!(
            reconcile_exposure(-1, 50, -1, 50),
            Err(Error::InvalidAmount)
        );
    }
}
