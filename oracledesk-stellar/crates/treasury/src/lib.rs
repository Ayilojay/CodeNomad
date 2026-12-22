//! Treasury NAV accounting.
//!
//! This crate provides a deterministic, conservative mark-to-market valuation
//! model for the vault NAV. It values open YES/NO positions, accrued fees and
//! liquidity-provider (LP) shares, and guarantees that rounding can never
//! overstate withdrawable assets.
//!
//! # Valuation model
//!
//! All arithmetic is integer-only (no floating point) so results are fully
//! deterministic across platforms.
//!
//! * **Open positions** are marked to market at the *conservative* side of the
//!   spread: long YES/NO positions are valued at the lower of cost and current
//!   mark, and any unrealized gain is only recognized once it is realized. This
//!   keeps NAV from overstating assets when marks are stale or manipulated.
//! * **Fees** are accrued but only counted once they are claimable; pending
//!   fees are excluded from withdrawable assets.
//! * **LP shares** are valued pro-rata against the conservative NAV, and share
//!   redemption rounds *down* so a redeemer can never withdraw more than their
//!   fair share.
//!
//! # Rounding invariant
//!
//! Every division in this module rounds down (`floor`). Because all inputs are
//! non-negative and every operation is monotonic, the computed withdrawable
//! amount is always `<=` the exact rational value. See
//! [`Nav::withdrawable_for_shares`] and the tests at the bottom of this file.
//!
//! # Replay, idempotency and reconciliation
//!
//! Canonical events are replayed from a clean start (or resumed after an
//! interrupted run) into a [`Ledger`]. Every operation carries an
//! [`OperationId`] so it can be applied at most once: re-applying an operation
//! with the same id and identical payload is a no-op, while a conflicting
//! payload surfaces [`TreasuryError::InconsistentRecord`]. Missing, duplicate
//! and inconsistent records are reported explicitly rather than silently
//! adjusting totals. [`reconcile`] compares the replayed ledger against
//! on-chain balances and produces an operator-readable [`ReconciliationReport`].
//!
//! Legacy positions (recorded before the conservative mark-to-market model)
//! are migrated with [`migrate_legacy_positions`], which never increases the
//! conservative value of a position.

use std::collections::BTreeMap;
use std::fmt;

/// Identifier for a canonical treasury operation.
///
/// Operations are idempotently identifiable by this id: replaying the same id
/// with the same payload is a no-op, and replaying it with a different payload
/// is an error.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct OperationId(pub String);

impl OperationId {
    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for OperationId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Errors surfaced by replay, reconciliation and migration.
///
/// These are never swallowed: a missing, duplicate or inconsistent record is
/// reported to the caller instead of silently adjusting totals.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TreasuryError {
    /// A record referenced by an operation or reconciliation is missing.
    MissingRecord { id: OperationId, detail: String },
    /// The same operation id was observed with a conflicting payload.
    DuplicateRecord { id: OperationId, detail: String },
    /// A record is internally inconsistent (e.g. negative or mismatched totals).
    InconsistentRecord { id: OperationId, detail: String },
    /// Replayed totals do not match the on-chain balances.
    ReconciliationMismatch { expected: u128, observed: u128 },
}

impl fmt::Display for TreasuryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TreasuryError::MissingRecord { id, detail } => {
                write!(f, "missing record {id}: {detail}")
            }
            TreasuryError::DuplicateRecord { id, detail } => {
                write!(f, "duplicate record {id}: {detail}")
            }
            TreasuryError::InconsistentRecord { id, detail } => {
                write!(f, "inconsistent record {id}: {detail}")
            }
            TreasuryError::ReconciliationMismatch { expected, observed } => {
                write!(f, "reconciliation mismatch: expected {expected}, observed {observed}")
            }
        }
    }
}

impl std::error::Error for TreasuryError {}

/// A canonical treasury event that can be replayed deterministically.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// Idle base-asset balance changed to `balance`.
    SetIdle { id: OperationId, balance: u128 },
    /// A position was opened or updated.
    UpsertPosition { id: OperationId, position: Position },
    /// A position was closed and removed.
    ClosePosition { id: OperationId, index: usize },
    /// Claimable fees were accrued.
    AccrueFees { id: OperationId, amount: u128 },
    /// Total LP shares changed to `total_shares`.
    SetTotalShares { id: OperationId, total_shares: u128 },
}

impl Event {
    pub fn id(&self) -> &OperationId {
        match self {
            Event::SetIdle { id, .. }
            | Event::UpsertPosition { id, .. }
            | Event::ClosePosition { id, .. }
            | Event::AccrueFees { id, .. }
            | Event::SetTotalShares { id, .. } => id,
        }
    }
}

/// Replayable ledger state derived from canonical events.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Ledger {
    nav: Nav,
    applied: BTreeMap<OperationId, Event>,
}

impl Ledger {
    pub fn new() -> Self {
        Self::default()
    }

    /// Current NAV snapshot.
    pub fn nav(&self) -> &Nav {
        &self.nav
    }

    /// Number of distinct operations applied.
    pub fn applied_count(&self) -> usize {
        self.applied.len()
    }

    /// Apply a single canonical event idempotently.
    ///
    /// Re-applying an identical event is a no-op. Re-applying the same id with
    /// a different payload returns [`TreasuryError::DuplicateRecord`].
    pub fn apply(&mut self, event: Event) -> Result<(), TreasuryError> {
        let id = event.id().clone();
        if let Some(prev) = self.applied.get(&id) {
            if prev == &event {
                return Ok(());
            }
            return Err(TreasuryError::DuplicateRecord {
                id,
                detail: "operation id replayed with a different payload".to_string(),
            });
        }
        match &event {
            Event::SetIdle { balance, .. } => self.nav.idle = *balance,
            Event::UpsertPosition { position, .. } => {
                self.nav.positions.push(*position);
            }
            Event::ClosePosition { index, .. } => {
                if *index >= self.nav.positions.len() {
                    return Err(TreasuryError::MissingRecord {
                        id,
                        detail: format!("position index {index} out of range"),
                    });
                }
                self.nav.positions.remove(*index);
            }
            Event::AccrueFees { amount, .. } => {
                self.nav.fees.claimable = self.nav.fees.claimable.saturating_add(*amount);
            }
            Event::SetTotalShares { total_shares, .. } => {
                self.nav.total_shares = *total_shares;
            }
        }
        self.applied.insert(id, event);
        Ok(())
    }

    /// Replay a sequence of canonical events from a clean start.
    pub fn replay(events: impl IntoIterator<Item = Event>) -> Result<Self, TreasuryError> {
        let mut ledger = Self::new();
        for event in events {
            ledger.apply(event)?;
        }
        Ok(ledger)
    }
}

/// Operator-readable reconciliation report.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReconciliationReport {
    /// NAV total computed from the replayed ledger.
    pub replayed_total: u128,
    /// On-chain base-asset balance observed.
    pub onchain_balance: u128,
    /// Difference `onchain_balance - replayed_total` (signed).
    pub difference: i128,
    /// Whether the two totals agree exactly.
    pub reconciled: bool,
    /// Human-readable notes describing rounding and ownership rules applied.
    pub notes: Vec<String>,
}

impl fmt::Display for ReconciliationReport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(f, "Treasury reconciliation report")?;
        writeln!(f, "  replayed_total:   {}", self.replayed_total)?;
        writeln!(f, "  onchain_balance:  {}", self.onchain_balance)?;
        writeln!(f, "  difference:       {}", self.difference)?;
        writeln!(f, "  reconciled:       {}", self.reconciled)?;
        for note in &self.notes {
            writeln!(f, "  note: {note}")?;
        }
        Ok(())
    }
}

/// Reconcile a replayed ledger against an observed on-chain balance.
///
/// Returns an error if the totals disagree, so a mismatch is surfaced rather
/// than silently absorbed into totals.
pub fn reconcile(
    ledger: &Ledger,
    onchain_balance: u128,
) -> Result<ReconciliationReport, TreasuryError> {
    let replayed_total = ledger.nav().total();
    let difference = onchain_balance as i128 - replayed_total as i128;
    let reconciled = replayed_total == onchain_balance;
    if !reconciled {
        return Err(TreasuryError::ReconciliationMismatch {
            expected: replayed_total,
            observed: onchain_balance,
        });
    }
    Ok(ReconciliationReport {
        replayed_total,
        onchain_balance,
        difference,
        reconciled,
        notes: vec![
            "positions valued at min(cost_basis, mark_value)".to_string(),
            "only claimable fees counted; pending fees excluded".to_string(),
            "all divisions round down; withdrawable never exceeds exact share".to_string(),
        ],
    })
}

/// Migrate a legacy position to the conservative mark-to-market model.
///
/// Legacy positions may have recorded a mark above cost; migration clamps the
/// mark to the cost basis so the conservative value never increases.
pub fn migrate_legacy_position(position: Position) -> Position {
    Position {
        side: position.side,
        cost_basis: position.cost_basis,
        mark_value: position.mark_value.min(position.cost_basis),
    }
}

/// Migrate a batch of legacy positions.
pub fn migrate_legacy_positions(positions: &[Position]) -> Vec<Position> {
    positions.iter().copied().map(migrate_legacy_position).collect()
}

/// A single open position in a binary market.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Yes,
    No,
}

/// An open directional position.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Position {
    pub side: Side,
    /// Cost basis paid to open the position, in base units.
    pub cost_basis: u128,
    /// Current mark (mid price * size) in base units.
    pub mark_value: u128,
}

impl Position {
    /// Conservative mark-to-market value of the position.
    ///
    /// We take the minimum of cost basis and current mark so unrealized gains
    /// are never recognized. This is the safe (lower) bound on realizable
    /// value.
    pub fn conservative_value(&self) -> u128 {
        self.cost_basis.min(self.mark_value)
    }
}

/// Accrued fee buckets.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Fees {
    /// Fees that have been settled and are claimable by the protocol/LPs.
    pub claimable: u128,
    /// Fees that are still pending settlement and must not be counted.
    pub pending: u128,
}

impl Fees {
    /// Only claimable fees contribute to NAV.
    pub fn counted(&self) -> u128 {
        self.claimable
    }
}

/// A snapshot of the vault used to compute NAV.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Nav {
    /// Idle base-asset balance held by the vault.
    pub idle: u128,
    /// Open positions.
    pub positions: Vec<Position>,
    /// Accrued fees.
    pub fees: Fees,
    /// Total LP shares outstanding.
    pub total_shares: u128,
}

impl Nav {
    /// Conservative total NAV in base units.
    ///
    /// `idle + sum(conservative position values) + claimable fees`.
    /// Uses saturating addition so an overflow can never wrap into a larger
    /// (overstated) value.
    pub fn total(&self) -> u128 {
        let positions = self
            .positions
            .iter()
            .fold(0u128, |acc, p| acc.saturating_add(p.conservative_value()));
        self.idle
            .saturating_add(positions)
            .saturating_add(self.fees.counted())
    }

    /// Value of a single LP share, scaled by `1e18` for precision.
    ///
    /// Rounds down. Returns `0` when there are no shares outstanding.
    pub fn share_price(&self) -> u128 {
        if self.total_shares == 0 {
            return 0;
        }
        self.total()
            .saturating_mul(1_000_000_000_000_000_000u128)
            / self.total_shares
    }

    /// Withdrawable base assets for `shares`, rounded down.
    ///
    /// Guarantees `withdrawable_for_shares(shares) <= shares * total / total_shares`
    /// (the exact rational value), so rounding can never overstate the amount a
    /// redeemer may withdraw.
    pub fn withdrawable_for_shares(&self, shares: u128) -> u128 {
        if self.total_shares == 0 {
            return 0;
        }
        // floor(shares * total / total_shares)
        self.total()
            .saturating_mul(shares)
            / self.total_shares
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pos(cost: u128, mark: u128) -> Position {
        Position {
            side: Side::Yes,
            cost_basis: cost,
            mark_value: mark,
        }
    }

    #[test]
    fn position_uses_lower_of_cost_and_mark() {
        assert_eq!(pos(100, 150).conservative_value(), 100);
        assert_eq!(pos(150, 100).conservative_value(), 100);
        assert_eq!(pos(100, 100).conservative_value(), 100);
    }

    #[test]
    fn pending_fees_are_excluded() {
        let nav = Nav {
            idle: 0,
            positions: vec![],
            fees: Fees {
                claimable: 10,
                pending: 1_000,
            },
            total_shares: 1,
        };
        assert_eq!(nav.total(), 10);
    }

    #[test]
    fn total_sums_idle_positions_and_claimable_fees() {
        let nav = Nav {
            idle: 50,
            positions: vec![pos(100, 80), pos(20, 40)],
            fees: Fees {
                claimable: 5,
                pending: 999,
            },
            total_shares: 10,
        };
        // 50 + min(100,80)=80 + min(20,40)=20 + 5 = 155
        assert_eq!(nav.total(), 155);
    }

    #[test]
    fn share_price_rounds_down() {
        let nav = Nav {
            idle: 10,
            positions: vec![],
            fees: Fees::default(),
            total_shares: 3,
        };
        // 10 * 1e18 / 3 = 3333333333333333333 (floor)
        assert_eq!(nav.share_price(), 3_333_333_333_333_333_333);
    }

    #[test]
    fn withdrawable_never_exceeds_exact_rational() {
        // Exhaustively check small values: floor rounding must never overstate.
        for total in 0u128..=50 {
            for total_shares in 1u128..=50 {
                let nav = Nav {
                    idle: total,
                    positions: vec![],
                    fees: Fees::default(),
                    total_shares,
                };
                for shares in 0u128..=total_shares {
                    let got = nav.withdrawable_for_shares(shares);
                    // exact rational: shares * total / total_shares
                    let exact_num = shares * total;
                    // got <= exact_num / total_shares  <=>  got * total_shares <= exact_num
                    assert!(
                        got.saturating_mul(total_shares) <= exact_num,
                        "overstated: total={total} shares={shares} total_shares={total_shares} got={got}"
                    );
                }
            }
        }
    }

    #[test]
    fn full_redemption_never_exceeds_nav() {
        let nav = Nav {
            idle: 100,
            positions: vec![pos(30, 10)],
            fees: Fees {
                claimable: 7,
                pending: 3,
            },
            total_shares: 9,
        };
        let total = nav.total();
        assert!(nav.withdrawable_for_shares(nav.total_shares) <= total);
    }

    #[test]
    fn zero_shares_is_safe() {
        let nav = Nav::default();
        assert_eq!(nav.share_price(), 0);
        assert_eq!(nav.withdrawable_for_shares(0), 0);
        assert_eq!(nav.withdrawable_for_shares(100), 0);
    }

    #[test]
    fn overflow_saturates_instead_of_wrapping() {
        let nav = Nav {
            idle: u128::MAX,
            positions: vec![pos(u128::MAX, u128::MAX)],
            fees: Fees {
                claimable: u128::MAX,
                pending: 0,
            },
            total_shares: 1,
        };
        // Must not wrap to a small value; saturates at MAX.
        assert_eq!(nav.total(), u128::MAX);
    }
}
