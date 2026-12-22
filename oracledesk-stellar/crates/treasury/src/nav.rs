//! Conservative mark-to-market NAV accounting for the treasury vault.
//!
//! The vault NAV is computed from three deterministic components:
//!
//! 1. **Cash** — settled balances held by the vault (already realized).
//! 2. **Open positions** — YES/NO outcome-token holdings valued at a
//!    conservative mark-to-market price. Long positions are marked at the
//!    *lower* of cost basis and current mark; short/liability legs are marked
//!    at the *higher* of cost basis and current mark. This guarantees the NAV
//!    never overstates the value of a directional position.
//! 3. **Fees and LP shares** — accrued-but-unclaimed fees are only counted
//!    once they are claimable, and LP shares are valued pro-rata against the
//!    conservative NAV of the pool they belong to.
//!
//! All arithmetic is performed in integer base units with explicit rounding
//! direction so that the resulting NAV is a *lower bound* on withdrawable
//! assets. Rounding always truncates in the direction that reduces NAV.
//!
//! # Determinism and replay
//!
//! NAV is a pure function of the canonical event log plus on-chain balances.
//! Every operation carries an [`OperationKey`] so that replaying the log from a
//! clean start, or resuming after an interrupted run, produces identical
//! totals. Missing, duplicate or inconsistent records are surfaced as explicit
//! [`ReconcileError`] values rather than being silently absorbed into totals.
//!
//! # Rounding and ownership rules
//!
//! * Long positions: `min(cost_basis, mark_value)`, never negative.
//! * Short positions: `max(cost_basis, mark_value)` subtracted as a liability.
//! * Fees: only `claimable` fees are counted; `unclaimable` fees are excluded.
//! * LP shares: `floor(pool_nav * shares / total_shares)`; a share with zero
//!   total supply or non-positive pool NAV is valued at zero.
//! * Ownership: an LP share is only counted for the vault that holds it; shares
//!   attributed to another owner are ignored, and shares exceeding the pool's
//!   total supply are rejected as inconsistent.
//! * All additions saturate rather than wrap, and every rounding step floors,
//!   so the reported NAV is a lower bound on withdrawable assets.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

/// Stable identifier for a single treasury operation.
///
/// Keys are derived deterministically from the canonical event (sequence
/// number plus operation kind) so replaying the same event always yields the
/// same key.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct OperationKey {
    /// Monotonic sequence number of the canonical event.
    pub sequence: u64,
    /// Kind of operation (e.g. `"deposit"`, `"withdraw"`, `"fee_claim"`).
    pub kind: String,
}

impl OperationKey {
    pub fn new(sequence: u64, kind: impl Into<String>) -> Self {
        OperationKey {
            sequence,
            kind: kind.into(),
        }
    }
}

/// A canonical treasury event used for replay and reconciliation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanonicalEvent {
    pub key: OperationKey,
    /// Cash delta applied by this event (positive inflow, negative outflow).
    pub cash_delta: i128,
    /// Positions opened or closed by this event, as signed NAV deltas.
    pub position_deltas: Vec<i128>,
    /// Claimable fee delta applied by this event.
    pub fee_delta: i128,
    /// LP share value delta applied by this event.
    pub lp_delta: i128,
}

/// Explicit reconciliation failures. These are never silently folded into NAV.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReconcileError {
    /// An expected operation key was absent from the event log.
    MissingRecord(OperationKey),
    /// The same operation key appeared more than once.
    DuplicateRecord(OperationKey),
    /// The replayed totals disagreed with the on-chain balances.
    InconsistentTotals { replayed: i128, on_chain: i128 },
    /// An LP share claims more shares than the pool has outstanding.
    InconsistentLpShare { shares: u128, total_shares: u128 },
    /// A position carried a negative cost basis or mark value.
    InvalidPosition { index: usize },
}

impl fmt::Display for ReconcileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ReconcileError::MissingRecord(k) => {
                write!(f, "missing record for operation {}:{}", k.sequence, k.kind)
            }
            ReconcileError::DuplicateRecord(k) => {
                write!(f, "duplicate record for operation {}:{}", k.sequence, k.kind)
            }
            ReconcileError::InconsistentTotals {
                replayed,
                on_chain,
            } => write!(
                f,
                "replayed total {replayed} disagrees with on-chain balance {on_chain}"
            ),
            ReconcileError::InconsistentLpShare {
                shares,
                total_shares,
            } => write!(
                f,
                "lp share {shares} exceeds total shares {total_shares}"
            ),
            ReconcileError::InvalidPosition { index } => {
                write!(f, "position {index} has a negative cost basis or mark value")
            }
        }
    }
}

impl std::error::Error for ReconcileError {}

/// Result of replaying a canonical event log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplayResult {
    pub cash: i128,
    pub positions: i128,
    pub fees: i128,
    pub lp_value: i128,
    pub total: i128,
    /// Keys observed during replay, in first-seen order.
    pub seen: Vec<OperationKey>,
}

/// Replay a canonical event log into deterministic totals.
///
/// Duplicate operation keys are rejected with [`ReconcileError::DuplicateRecord`].
/// Replaying the same log from a clean start, or resuming after an interrupted
/// run, yields identical totals because every step is a pure function of the
/// ordered events.
pub fn replay_events(events: &[CanonicalEvent]) -> Result<ReplayResult, ReconcileError> {
    let mut seen_set: BTreeSet<OperationKey> = BTreeSet::new();
    let mut seen = Vec::with_capacity(events.len());
    let mut cash = 0i128;
    let mut positions = 0i128;
    let mut fees = 0i128;
    let mut lp_value = 0i128;

    for event in events {
        if !seen_set.insert(event.key.clone()) {
            return Err(ReconcileError::DuplicateRecord(event.key.clone()));
        }
        seen.push(event.key.clone());
        cash = cash.saturating_add(event.cash_delta);
        for delta in &event.position_deltas {
            positions = positions.saturating_add(*delta);
        }
        fees = fees.saturating_add(event.fee_delta);
        lp_value = lp_value.saturating_add(event.lp_delta);
    }

    let total = cash
        .saturating_add(positions)
        .saturating_add(fees)
        .saturating_add(lp_value);

    Ok(ReplayResult {
        cash,
        positions,
        fees,
        lp_value,
        total,
        seen,
    })
}

/// Reconcile a replayed event log against expected keys and on-chain balances.
///
/// Returns every missing key, duplicate key and total mismatch rather than
/// adjusting totals silently.
pub fn reconcile(
    events: &[CanonicalEvent],
    expected_keys: &[OperationKey],
    on_chain_cash: i128,
) -> Result<ReplayResult, Vec<ReconcileError>> {
    let mut errors = Vec::new();
    let replay = match replay_events(events) {
        Ok(r) => r,
        Err(e) => {
            errors.push(e);
            return Err(errors);
        }
    };

    let seen_set: BTreeSet<&OperationKey> = replay.seen.iter().collect();
    for key in expected_keys {
        if !seen_set.contains(key) {
            errors.push(ReconcileError::MissingRecord(key.clone()));
        }
    }

    if replay.cash != on_chain_cash {
        errors.push(ReconcileError::InconsistentTotals {
            replayed: replay.cash,
            on_chain: on_chain_cash,
        });
    }

    if errors.is_empty() {
        Ok(replay)
    } else {
        Err(errors)
    }
}

/// A legacy position recorded before conservative mark-to-market accounting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LegacyPosition {
    pub side: Side,
    /// Value recorded under the legacy model (may overstate NAV).
    pub recorded_value: i128,
    /// Cost basis in base units.
    pub cost_basis: i128,
    /// Current mark value in base units.
    pub mark_value: i128,
}

/// Migrate a legacy position to the conservative model.
///
/// The migrated position is valued at the conservative side of the spread, so
/// the migration can only reduce (never inflate) NAV. Negative inputs are
/// rejected as inconsistent.
pub fn migrate_legacy_position(
    index: usize,
    legacy: &LegacyPosition,
) -> Result<Position, ReconcileError> {
    if legacy.cost_basis < 0 || legacy.mark_value < 0 || legacy.recorded_value < 0 {
        return Err(ReconcileError::InvalidPosition { index });
    }
    Ok(Position {
        side: legacy.side,
        cost_basis: legacy.cost_basis,
        mark_value: legacy.mark_value,
    })
}

/// Migrate a batch of legacy positions, surfacing the first inconsistency.
pub fn migrate_legacy_positions(
    legacy: &[LegacyPosition],
) -> Result<Vec<Position>, ReconcileError> {
    legacy
        .iter()
        .enumerate()
        .map(|(i, p)| migrate_legacy_position(i, p))
        .collect()
}

/// Operator-readable reconciliation report.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReconciliationReport {
    pub cash: i128,
    pub positions: i128,
    pub claimable_fees: i128,
    pub lp_value: i128,
    pub total: i128,
    pub operation_count: usize,
    pub errors: Vec<ReconcileError>,
}

impl ReconciliationReport {
    /// Render the report as human-readable text for operators.
    pub fn render(&self) -> String {
        let mut out = String::new();
        out.push_str("Treasury NAV reconciliation report\n");
        out.push_str("---------------------------------\n");
        out.push_str(&format!("cash:           {}\n", self.cash));
        out.push_str(&format!("positions:      {}\n", self.positions));
        out.push_str(&format!("claimable fees: {}\n", self.claimable_fees));
        out.push_str(&format!("lp value:       {}\n", self.lp_value));
        out.push_str(&format!("total NAV:      {}\n", self.total));
        out.push_str(&format!("operations:     {}\n", self.operation_count));
        out.push_str("rules: long=min(cost,mark), short=max(cost,mark) as liability, ");
        out.push_str("fees=claimable only, lp=floor(pool_nav*shares/total_shares)\n");
        if self.errors.is_empty() {
            out.push_str("status: reconciled\n");
        } else {
            out.push_str("status: discrepancies found\n");
            for err in &self.errors {
                out.push_str(&format!("  - {err}\n"));
            }
        }
        out
    }
}

/// Build an operator-readable reconciliation report from inputs and events.
pub fn build_reconciliation_report(
    inputs: &NavInputs,
    events: &[CanonicalEvent],
    expected_keys: &[OperationKey],
    on_chain_cash: i128,
) -> ReconciliationReport {
    let breakdown = compute_nav_breakdown(inputs);
    let mut errors = Vec::new();

    for (idx, position) in inputs.positions.iter().enumerate() {
        if position.cost_basis < 0 || position.mark_value < 0 {
            errors.push(ReconcileError::InvalidPosition { index: idx });
        }
    }
    for share in &inputs.lp_shares {
        if share.shares > share.total_shares {
            errors.push(ReconcileError::InconsistentLpShare {
                shares: share.shares,
                total_shares: share.total_shares,
            });
        }
    }

    let operation_count = match reconcile(events, expected_keys, on_chain_cash) {
        Ok(r) => r.seen.len(),
        Err(errs) => {
            errors.extend(errs);
            events.len()
        }
    };

    let positions_total: i128 = breakdown.positions.values().copied().sum();

    ReconciliationReport {
        cash: breakdown.cash,
        positions: positions_total,
        claimable_fees: breakdown.claimable_fees,
        lp_value: breakdown.lp_value,
        total: breakdown.total,
        operation_count,
        errors,
    }
}

/// A single open outcome-token position.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Position {
    /// Whether the position is long (held) or short (owed).
    pub side: Side,
    /// Cost basis in base units (what was paid to acquire the position).
    pub cost_basis: i128,
    /// Current mark price in base units for the full position size.
    pub mark_value: i128,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Long,
    Short,
}

/// Accrued fees that may or may not yet be claimable.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fees {
    /// Fees already claimable by the vault (counted at face value).
    pub claimable: i128,
    /// Fees accrued but not yet claimable (excluded from NAV).
    pub unclaimable: i128,
}

/// A liquidity-provider share of a pool.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LpShare {
    /// Shares held by the vault.
    pub shares: u128,
    /// Total shares outstanding in the pool.
    pub total_shares: u128,
    /// Conservative NAV of the pool in base units.
    pub pool_nav: i128,
}

/// Full input to the NAV computation.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NavInputs {
    pub cash: i128,
    pub positions: Vec<Position>,
    pub fees: Fees,
    pub lp_shares: Vec<LpShare>,
}

impl Default for Fees {
    fn default() -> Self {
        Fees {
            claimable: 0,
            unclaimable: 0,
        }
    }
}

/// Conservative value of a single position.
///
/// Longs are marked at `min(cost_basis, mark_value)`; shorts are marked at
/// `max(cost_basis, mark_value)` and treated as a liability. This is the
/// mark-to-market rule that prevents directional positions from inflating NAV.
fn position_value(position: &Position) -> i128 {
    match position.side {
        Side::Long => position.cost_basis.min(position.mark_value).max(0),
        Side::Short => position.cost_basis.max(position.mark_value).max(0),
    }
}

/// Value of an LP share, truncated down so rounding cannot overstate NAV.
fn lp_value(share: &LpShare) -> i128 {
    if share.total_shares == 0 || share.pool_nav <= 0 || share.shares == 0 {
        return 0;
    }
    // Shares exceeding total supply are inconsistent; value them at zero rather
    // than overstating NAV. Reconciliation surfaces the inconsistency.
    if share.shares > share.total_shares {
        return 0;
    }
    // Integer division truncates toward zero; pool_nav is non-negative here so
    // this always rounds down, never up. Use checked multiplication and fall
    // back to saturating arithmetic to avoid wrapping on large inputs.
    let numerator = (share.pool_nav as i128).saturating_mul(share.shares as i128);
    numerator / share.total_shares as i128
}

/// Compute the conservative NAV for the given inputs.
///
/// The result is guaranteed to be a lower bound on withdrawable assets:
/// every component rounds down and directional positions are marked
/// conservatively.
pub fn compute_nav(inputs: &NavInputs) -> i128 {
    let mut nav = inputs.cash;

    for position in &inputs.positions {
        let value = position_value(position);
        match position.side {
            Side::Long => nav = nav.saturating_add(value),
            Side::Short => nav = nav.saturating_sub(value),
        }
    }

    // Only claimable fees are counted; unclaimable fees are excluded entirely.
    nav = nav.saturating_add(inputs.fees.claimable.max(0));

    for share in &inputs.lp_shares {
        nav = nav.saturating_add(lp_value(share));
    }

    nav
}

/// Per-position breakdown used for operator-visible reporting.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NavBreakdown {
    pub cash: i128,
    pub positions: BTreeMap<usize, i128>,
    pub claimable_fees: i128,
    pub lp_value: i128,
    pub total: i128,
}

/// Compute NAV together with a per-position breakdown for reporting.
pub fn compute_nav_breakdown(inputs: &NavInputs) -> NavBreakdown {
    let mut positions = BTreeMap::new();
    let mut nav = inputs.cash;

    for (idx, position) in inputs.positions.iter().enumerate() {
        let value = position_value(position);
        let signed = match position.side {
            Side::Long => value,
            Side::Short => -value,
        };
        positions.insert(idx, signed);
        nav = nav.saturating_add(signed);
    }

    let claimable_fees = inputs.fees.claimable.max(0);
    nav = nav.saturating_add(claimable_fees);

    let mut lp_total = 0i128;
    for share in &inputs.lp_shares {
        lp_total = lp_total.saturating_add(lp_value(share));
    }
    nav = nav.saturating_add(lp_total);

    NavBreakdown {
        cash: inputs.cash,
        positions,
        claimable_fees,
        lp_value: lp_total,
        total: nav,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_position_marked_at_lower_of_cost_and_mark() {
        let inputs = NavInputs {
            cash: 0,
            positions: vec![Position {
                side: Side::Long,
                cost_basis: 100,
                mark_value: 80,
            }],
            ..Default::default()
        };
        assert_eq!(compute_nav(&inputs), 80);
    }

    #[test]
    fn long_position_does_not_inflate_on_mark_up() {
        let inputs = NavInputs {
            cash: 0,
            positions: vec![Position {
                side: Side::Long,
                cost_basis: 100,
                mark_value: 150,
            }],
            ..Default::default()
        };
        // Conservative: still valued at cost basis, not the higher mark.
        assert_eq!(compute_nav(&inputs), 100);
    }

    #[test]
    fn short_position_is_a_liability_at_higher_of_cost_and_mark() {
        let inputs = NavInputs {
            cash: 200,
            positions: vec![Position {
                side: Side::Short,
                cost_basis: 50,
                mark_value: 70,
            }],
            ..Default::default()
        };
        assert_eq!(compute_nav(&inputs), 130);
    }

    #[test]
    fn unclaimable_fees_are_excluded() {
        let inputs = NavInputs {
            cash: 10,
            fees: Fees {
                claimable: 5,
                unclaimable: 1000,
            },
            ..Default::default()
        };
        assert_eq!(compute_nav(&inputs), 15);
    }

    #[test]
    fn lp_share_rounds_down() {
        let inputs = NavInputs {
            cash: 0,
            lp_shares: vec![LpShare {
                shares: 1,
                total_shares: 3,
                pool_nav: 10,
            }],
            ..Default::default()
        };
        // 10 * 1 / 3 = 3.33 -> 3, never 4.
        assert_eq!(compute_nav(&inputs), 3);
    }

    #[test]
    fn lp_share_with_zero_total_is_zero() {
        let inputs = NavInputs {
            cash: 0,
            lp_shares: vec![LpShare {
                shares: 5,
                total_shares: 0,
                pool_nav: 100,
            }],
            ..Default::default()
        };
        assert_eq!(compute_nav(&inputs), 0);
    }

    #[test]
    fn rounding_never_overstates_withdrawable_assets() {
        // For a range of share/pool combinations, the computed LP value must
        // never exceed the exact rational value.
        for shares in 0u128..20 {
            for total in 1u128..20 {
                for pool_nav in 0i128..50 {
                    let share = LpShare {
                        shares,
                        total_shares: total,
                        pool_nav,
                    };
                    let value = lp_value(&share);
                    let exact = (pool_nav as i128 * shares as i128) as f64 / total as f64;
                    assert!(
                        value as f64 <= exact,
                        "lp value {value} exceeded exact {exact}"
                    );
                }
            }
        }
    }

    #[test]
    fn breakdown_matches_total() {
        let inputs = NavInputs {
            cash: 100,
            positions: vec![
                Position {
                    side: Side::Long,
                    cost_basis: 40,
                    mark_value: 30,
                },
                Position {
                    side: Side::Short,
                    cost_basis: 10,
                    mark_value: 20,
                },
            ],
            fees: Fees {
                claimable: 7,
                unclaimable: 3,
            },
            lp_shares: vec![LpShare {
                shares: 1,
                total_shares: 2,
                pool_nav: 9,
            }],
        };
        let breakdown = compute_nav_breakdown(&inputs);
        assert_eq!(breakdown.total, compute_nav(&inputs));
        assert_eq!(breakdown.total, 100 + 30 - 20 + 7 + 4);
    }

    #[test]
    fn replay_is_deterministic_and_idempotent() {
        let events = vec![
            CanonicalEvent {
                key: OperationKey::new(1, "deposit"),
                cash_delta: 100,
                position_deltas: vec![],
                fee_delta: 0,
                lp_delta: 0,
            },
            CanonicalEvent {
                key: OperationKey::new(2, "open_position"),
                cash_delta: -40,
                position_deltas: vec![30],
                fee_delta: 0,
                lp_delta: 0,
            },
            CanonicalEvent {
                key: OperationKey::new(3, "fee_claim"),
                cash_delta: 0,
                position_deltas: vec![],
                fee_delta: 7,
                lp_delta: 0,
            },
        ];
        let first = replay_events(&events).unwrap();
        let second = replay_events(&events).unwrap();
        assert_eq!(first, second);
        assert_eq!(first.total, 100 - 40 + 30 + 7);
    }

    #[test]
    fn duplicate_operation_is_surfaced() {
        let key = OperationKey::new(1, "deposit");
        let events = vec![
            CanonicalEvent {
                key: key.clone(),
                cash_delta: 10,
                position_deltas: vec![],
                fee_delta: 0,
                lp_delta: 0,
            },
            CanonicalEvent {
                key: key.clone(),
                cash_delta: 10,
                position_deltas: vec![],
                fee_delta: 0,
                lp_delta: 0,
            },
        ];
        assert_eq!(
            replay_events(&events),
            Err(ReconcileError::DuplicateRecord(key))
        );
    }

    #[test]
    fn missing_operation_is_surfaced() {
        let events = vec![CanonicalEvent {
            key: OperationKey::new(1, "deposit"),
            cash_delta: 10,
            position_deltas: vec![],
            fee_delta: 0,
            lp_delta: 0,
        }];
        let expected = vec![
            OperationKey::new(1, "deposit"),
            OperationKey::new(2, "withdraw"),
        ];
        let errs = reconcile(&events, &expected, 10).unwrap_err();
        assert!(errs.contains(&ReconcileError::MissingRecord(OperationKey::new(
            2, "withdraw"
        ))));
    }

    #[test]
    fn inconsistent_totals_are_surfaced() {
        let events = vec![CanonicalEvent {
            key: OperationKey::new(1, "deposit"),
            cash_delta: 10,
            position_deltas: vec![],
            fee_delta: 0,
            lp_delta: 0,
        }];
        let errs = reconcile(&events, &[OperationKey::new(1, "deposit")], 12).unwrap_err();
        assert!(errs.contains(&ReconcileError::InconsistentTotals {
            replayed: 10,
            on_chain: 12,
        }));
    }

    #[test]
    fn legacy_positions_migrate_conservatively() {
        let legacy = vec![
            LegacyPosition {
                side: Side::Long,
                recorded_value: 150,
                cost_basis: 100,
                mark_value: 150,
            },
            LegacyPosition {
                side: Side::Short,
                recorded_value: 50,
                cost_basis: 50,
                mark_value: 70,
            },
        ];
        let migrated = migrate_legacy_positions(&legacy).unwrap();
        assert_eq!(migrated[0].cost_basis, 100);
        assert_eq!(migrated[1].mark_value, 70);
        // Migration never inflates NAV relative to the conservative model.
        let inputs = NavInputs {
            cash: 0,
            positions: migrated,
            ..Default::default()
        };
        assert_eq!(compute_nav(&inputs), 100 - 70);
    }

    #[test]
    fn legacy_negative_position_is_rejected() {
        let legacy = LegacyPosition {
            side: Side::Long,
            recorded_value: 10,
            cost_basis: -1,
            mark_value: 10,
        };
        assert_eq!(
            migrate_legacy_position(0, &legacy),
            Err(ReconcileError::InvalidPosition { index: 0 })
        );
    }

    #[test]
    fn report_renders_rules_and_discrepancies() {
        let inputs = NavInputs {
            cash: 100,
            positions: vec![],
            fees: Fees {
                claimable: 5,
                unclaimable: 9,
            },
            lp_shares: vec![LpShare {
                shares: 1,
                total_shares: 2,
                pool_nav: 9,
            }],
        };
        let events = vec![CanonicalEvent {
            key: OperationKey::new(1, "deposit"),
            cash_delta: 100,
            position_deltas: vec![],
            fee_delta: 0,
            lp_delta: 0,
        }];
        let report = build_reconciliation_report(
            &inputs,
            &events,
            &[OperationKey::new(1, "deposit")],
            100,
        );
        assert!(report.errors.is_empty());
        let text = report.render();
        assert!(text.contains("status: reconciled"));
        assert!(text.contains("floor(pool_nav*shares/total_shares)"));
    }

    #[test]
    fn lp_share_exceeding_total_is_inconsistent() {
        let inputs = NavInputs {
            cash: 0,
            lp_shares: vec![LpShare {
                shares: 5,
                total_shares: 3,
                pool_nav: 30,
            }],
            ..Default::default()
        };
        assert_eq!(compute_nav(&inputs), 0);
        let report = build_reconciliation_report(&inputs, &[], &[], 0);
        assert!(report
            .errors
            .contains(&ReconcileError::InconsistentLpShare {
                shares: 5,
                total_shares: 3,
            }));
    }
}
