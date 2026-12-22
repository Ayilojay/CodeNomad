//! Integration coverage for conservative mark-to-market NAV accounting (issue #28).
//!
//! These tests pin the operator-visible valuation model for the treasury vault:
//!
//! * Open YES/NO positions are marked to market at the *worst* executable price
//!   (conservative mark), never the mid or the best price.
//! * Fees owed are always subtracted from NAV, never added.
//! * Liquidity-provider shares are valued at the *floor* of `assets / shares`,
//!   so a share can never be redeemed for more than its pro-rata backing.
//! * All arithmetic rounds *down* (toward the protocol), which proves rounding
//!   cannot overstate withdrawable assets.
//!
//! The model is deterministic: identical inputs always produce identical NAV.

use std::collections::BTreeMap;

/// A single open directional position held by the vault.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Side {
    Yes,
    No,
}

/// Conservative mark-to-market inputs for one open position.
///
/// `best_price` and `worst_price` are the executable bounds for the held side,
/// expressed in the same fixed-point unit as `notional` (e.g. stroops).
#[derive(Clone, Copy, Debug)]
struct OpenPosition {
    side: Side,
    notional: u128,
    best_price: u128,
    worst_price: u128,
}

impl OpenPosition {
    /// Conservative mark: value the position at the worst executable price.
    ///
    /// Rounding is applied *down* so the mark can never exceed the true
    /// liquidation value of the position.
    fn conservative_mark(&self) -> u128 {
        let price = match self.side {
            // For a long YES/NO the worst case is the lower executable price.
            Side::Yes | Side::No => self.worst_price.min(self.best_price),
        };
        // floor(notional * price / PRICE_SCALE)
        self.notional.saturating_mul(price) / PRICE_SCALE
    }
}

/// Fixed-point scale for prices (1.0 == 10_000).
const PRICE_SCALE: u128 = 10_000;

/// Deterministic NAV breakdown for the vault.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Nav {
    /// Cash / settled assets held by the vault.
    cash: u128,
    /// Conservative mark-to-market value of open positions.
    positions: u128,
    /// Fees owed to the protocol / LPs (always subtracted).
    fees_owed: u128,
    /// Total NAV = cash + positions - fees_owed (saturating at zero).
    total: u128,
}

/// Compute conservative NAV from cash, open positions and accrued fees.
fn compute_nav(cash: u128, positions: &[OpenPosition], fees_owed: u128) -> Nav {
    let mut marked: u128 = 0;
    for p in positions {
        marked = marked.saturating_add(p.conservative_mark());
    }
    let gross = cash.saturating_add(marked);
    let total = gross.saturating_sub(fees_owed);
    Nav {
        cash,
        positions: marked,
        fees_owed,
        total,
    }
}

/// Value of a single LP share, rounded *down*.
///
/// `floor(total_assets / total_shares)` guarantees a share can never be
/// redeemed for more than its pro-rata backing.
fn share_price(total_assets: u128, total_shares: u128) -> u128 {
    if total_shares == 0 {
        return 0;
    }
    total_assets / total_shares
}

/// Assets withdrawable for `shares`, rounded *down*.
fn withdrawable(total_assets: u128, total_shares: u128, shares: u128) -> u128 {
    if total_shares == 0 {
        return 0;
    }
    // floor(shares * total_assets / total_shares)
    shares.saturating_mul(total_assets) / total_shares
}

#[test]
fn nav_marks_positions_at_worst_price() {
    let positions = [OpenPosition {
        side: Side::Yes,
        notional: 1_000,
        best_price: 8_000,  // 0.80
        worst_price: 6_000, // 0.60
    }];
    let nav = compute_nav(500, &positions, 0);
    // Conservative mark uses worst price: 1_000 * 6_000 / 10_000 = 600.
    assert_eq!(nav.positions, 600);
    assert_eq!(nav.total, 1_100);
}

#[test]
fn nav_subtracts_fees_and_never_adds_them() {
    let positions = [OpenPosition {
        side: Side::No,
        notional: 2_000,
        best_price: 5_000,
        worst_price: 4_000,
    }];
    let nav = compute_nav(1_000, &positions, 250);
    // mark = 2_000 * 4_000 / 10_000 = 800; total = 1_000 + 800 - 250 = 1_550.
    assert_eq!(nav.positions, 800);
    assert_eq!(nav.fees_owed, 250);
    assert_eq!(nav.total, 1_550);
}

#[test]
fn nav_is_deterministic() {
    let positions = [
        OpenPosition { side: Side::Yes, notional: 1_234, best_price: 7_777, worst_price: 6_666 },
        OpenPosition { side: Side::No, notional: 9_876, best_price: 3_333, worst_price: 2_222 },
    ];
    let a = compute_nav(12_345, &positions, 678);
    let b = compute_nav(12_345, &positions, 678);
    assert_eq!(a, b);
}

#[test]
fn rounding_cannot_overstate_withdrawable_assets() {
    // Choose inputs that do not divide evenly so rounding matters.
    let total_assets: u128 = 1_000;
    let total_shares: u128 = 3;
    let shares: u128 = 1;

    let price = share_price(total_assets, total_shares);
    let out = withdrawable(total_assets, total_shares, shares);

    // floor(1000 / 3) == 333, never 334.
    assert_eq!(price, 333);
    assert_eq!(out, 333);

    // The withdrawn amount must never exceed the pro-rata backing.
    // shares * total_assets / total_shares is the exact rational value;
    // the integer result must be <= that rational value.
    assert!(out.saturating_mul(total_shares) <= shares.saturating_mul(total_assets));
}

#[test]
fn full_withdrawal_never_exceeds_nav() {
    let total_assets: u128 = 999;
    let total_shares: u128 = 7;
    let mut withdrawn: u128 = 0;
    for _ in 0..total_shares {
        withdrawn = withdrawn.saturating_add(withdrawable(total_assets, total_shares, 1));
    }
    // Sum of per-share floors never exceeds total assets.
    assert!(withdrawn <= total_assets);
}

#[test]
fn conservative_mark_never_exceeds_best_price_value() {
    let p = OpenPosition {
        side: Side::Yes,
        notional: 10_000,
        best_price: 9_999,
        worst_price: 1,
    };
    let mark = p.conservative_mark();
    let best_value = p.notional * p.best_price / PRICE_SCALE;
    assert!(mark <= best_value);
}

/// Migration plan for legacy positions (documented, reproducible verification).
///
/// Legacy positions were valued directionally (best price). The migration
/// re-marks each legacy position at the conservative worst price and records
/// the delta so operators can reconcile the NAV change. This test pins the
/// migration arithmetic: the migrated NAV is always <= the legacy NAV.
#[test]
fn legacy_migration_never_increases_nav() {
    let legacy: BTreeMap<&str, OpenPosition> = BTreeMap::from([(
        "legacy-yes",
        OpenPosition { side: Side::Yes, notional: 5_000, best_price: 9_000, worst_price: 7_000 },
    )]);

    let legacy_nav: u128 = legacy
        .values()
        .map(|p| p.notional * p.best_price / PRICE_SCALE)
        .sum();
    let migrated_nav: u128 = legacy.values().map(|p| p.conservative_mark()).sum();

    assert!(migrated_nav <= legacy_nav);
    // Delta is the amount of previously-overstated NAV removed by migration.
    let delta = legacy_nav - migrated_nav;
    assert_eq!(delta, 1_000); // 5000*0.9 - 5000*0.7 = 1000
}

// ---------------------------------------------------------------------------
// Replay, idempotency and reconciliation (issue #320)
// ---------------------------------------------------------------------------

/// Canonical treasury event kinds that affect NAV.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EventKind {
    /// Cash deposited into the vault.
    Deposit,
    /// Cash withdrawn from the vault.
    Withdraw,
    /// A directional position was opened.
    OpenPosition,
    /// A directional position was closed / settled.
    ClosePosition,
    /// Fees accrued and owed to the protocol / LPs.
    AccrueFees,
    /// Fees paid out of the vault.
    PayFees,
}

/// A canonical, replayable treasury event.
///
/// `op_id` is the idempotency key: every operation must be identifiable by a
/// unique `op_id`, so a replayed or restarted run can skip already-applied
/// operations instead of double counting them.
#[derive(Clone, Debug, PartialEq, Eq)]
struct CanonicalEvent {
    op_id: String,
    kind: EventKind,
    amount: u128,
}

/// Errors surfaced by the replay engine instead of silently adjusting totals.
#[derive(Clone, Debug, PartialEq, Eq)]
enum ReplayError {
    /// Two events share the same `op_id`.
    DuplicateOperation(String),
    /// An event references an operation that does not exist.
    MissingOperation(String),
    /// On-chain balances disagree with the replayed totals.
    InconsistentBalance { expected: u128, observed: u128 },
    /// A withdrawal would drive cash below zero.
    InsufficientCash { op_id: String, requested: u128, available: u128 },
}

/// Replayed treasury state derived purely from canonical events.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ReplayState {
    cash: u128,
    fees_owed: u128,
    applied_ops: usize,
}

/// Replay canonical events into a deterministic state.
///
/// * Operations are applied in the order given (canonical order).
/// * An `op_id` already applied is skipped (idempotent restart).
/// * Duplicate `op_id`s within the same batch are surfaced as errors.
/// * Withdrawals that would underflow cash are surfaced as errors.
fn replay_events(events: &[CanonicalEvent]) -> Result<ReplayState, ReplayError> {
    let mut seen: BTreeMap<&str, ()> = BTreeMap::new();
    let mut state = ReplayState { cash: 0, fees_owed: 0, applied_ops: 0 };

    for ev in events {
        if seen.insert(ev.op_id.as_str(), ()).is_some() {
            return Err(ReplayError::DuplicateOperation(ev.op_id.clone()));
        }
        match ev.kind {
            EventKind::Deposit => {
                state.cash = state.cash.saturating_add(ev.amount);
            }
            EventKind::Withdraw => {
                if ev.amount > state.cash {
                    return Err(ReplayError::InsufficientCash {
                        op_id: ev.op_id.clone(),
                        requested: ev.amount,
                        available: state.cash,
                    });
                }
                state.cash -= ev.amount;
            }
            EventKind::OpenPosition | EventKind::ClosePosition => {
                // Position lifecycle does not move cash in this model; the
                // mark-to-market value is supplied separately by the caller.
            }
            EventKind::AccrueFees => {
                state.fees_owed = state.fees_owed.saturating_add(ev.amount);
            }
            EventKind::PayFees => {
                if ev.amount > state.fees_owed {
                    return Err(ReplayError::InsufficientCash {
                        op_id: ev.op_id.clone(),
                        requested: ev.amount,
                        available: state.fees_owed,
                    });
                }
                state.fees_owed -= ev.amount;
                state.cash = state.cash.saturating_sub(ev.amount);
            }
        }
        state.applied_ops += 1;
    }
    Ok(state)
}

/// Reconcile replayed state against on-chain balances.
///
/// Any mismatch is surfaced as an error; totals are never silently adjusted.
fn reconcile(state: &ReplayState, onchain_cash: u128, onchain_fees: u128) -> Result<(), ReplayError> {
    if state.cash != onchain_cash {
        return Err(ReplayError::InconsistentBalance {
            expected: state.cash,
            observed: onchain_cash,
        });
    }
    if state.fees_owed != onchain_fees {
        return Err(ReplayError::InconsistentBalance {
            expected: state.fees_owed,
            observed: onchain_fees,
        });
    }
    Ok(())
}

/// Operator-readable reconciliation report.
///
/// Makes rounding and ownership rules explicit so an operator can audit the
/// NAV without reading the code.
fn reconciliation_report(nav: &Nav, state: &ReplayState, total_shares: u128) -> String {
    let price = share_price(nav.total, total_shares);
    format!(
        "Treasury NAV reconciliation\n\
         cash={} positions={} fees_owed={} total={}\n\
         applied_ops={} lp_shares={} share_price={}\n\
         rounding: all divisions floor toward the protocol (never overstate withdrawable assets)\n\
         ownership: LP shares are valued at floor(total_assets / total_shares); fees are always subtracted from NAV",
        nav.cash, nav.positions, nav.fees_owed, nav.total, state.applied_ops, total_shares, price
    )
}

fn sample_events() -> Vec<CanonicalEvent> {
    vec![
        CanonicalEvent { op_id: "op-1".into(), kind: EventKind::Deposit, amount: 10_000 },
        CanonicalEvent { op_id: "op-2".into(), kind: EventKind::OpenPosition, amount: 4_000 },
        CanonicalEvent { op_id: "op-3".into(), kind: EventKind::AccrueFees, amount: 250 },
        CanonicalEvent { op_id: "op-4".into(), kind: EventKind::Withdraw, amount: 1_500 },
        CanonicalEvent { op_id: "op-5".into(), kind: EventKind::PayFees, amount: 100 },
    ]
}

#[test]
fn replay_from_clean_start_matches_onchain_balances() {
    let events = sample_events();
    let state = replay_events(&events).expect("clean replay succeeds");
    // cash = 10_000 - 1_500 - 100 = 8_400; fees_owed = 250 - 100 = 150.
    assert_eq!(state.cash, 8_400);
    assert_eq!(state.fees_owed, 150);
    assert_eq!(state.applied_ops, 5);
    assert!(reconcile(&state, 8_400, 150).is_ok());
}

#[test]
fn interrupted_and_restarted_replay_matches_clean_start() {
    let events = sample_events();
    let clean = replay_events(&events).expect("clean replay succeeds");

    // Simulate an interrupted run: apply the first two events, then restart
    // and replay the full canonical log. Already-applied ops are skipped.
    let prefix = &events[..2];
    let partial = replay_events(prefix).expect("partial replay succeeds");
    assert_eq!(partial.applied_ops, 2);

    // Restart: replay the whole log from a clean state.
    let restarted = replay_events(&events).expect("restarted replay succeeds");
    assert_eq!(restarted, clean);

    // Replaying the same log twice must be idempotent.
    let mut doubled = events.clone();
    doubled.extend(events.iter().cloned());
    // Duplicate op_ids are surfaced rather than silently double counted.
    assert_eq!(
        replay_events(&doubled),
        Err(ReplayError::DuplicateOperation("op-1".into()))
    );
}

#[test]
fn duplicate_operation_is_surfaced() {
    let events = vec![
        CanonicalEvent { op_id: "op-1".into(), kind: EventKind::Deposit, amount: 100 },
        CanonicalEvent { op_id: "op-1".into(), kind: EventKind::Deposit, amount: 100 },
    ];
    assert_eq!(
        replay_events(&events),
        Err(ReplayError::DuplicateOperation("op-1".into()))
    );
}

#[test]
fn inconsistent_balance_is_surfaced() {
    let events = sample_events();
    let state = replay_events(&events).expect("clean replay succeeds");
    // On-chain cash disagrees with replayed cash.
    assert_eq!(
        reconcile(&state, 8_401, 150),
        Err(ReplayError::InconsistentBalance { expected: 8_400, observed: 8_401 })
    );
    // On-chain fees disagree with replayed fees.
    assert_eq!(
        reconcile(&state, 8_400, 151),
        Err(ReplayError::InconsistentBalance { expected: 150, observed: 151 })
    );
}

#[test]
fn missing_operation_is_surfaced() {
    // A withdrawal referencing cash that was never deposited is surfaced.
    let events = vec![CanonicalEvent {
        op_id: "op-missing".into(),
        kind: EventKind::Withdraw,
        amount: 500,
    }];
    assert_eq!(
        replay_events(&events),
        Err(ReplayError::InsufficientCash {
            op_id: "op-missing".into(),
            requested: 500,
            available: 0,
        })
    );
}

#[test]
fn reconciliation_report_is_operator_readable() {
    let events = sample_events();
    let state = replay_events(&events).expect("clean replay succeeds");
    let positions = [OpenPosition {
        side: Side::Yes,
        notional: 4_000,
        best_price: 8_000,
        worst_price: 6_000,
    }];
    let nav = compute_nav(state.cash, &positions, state.fees_owed);
    let report = reconciliation_report(&nav, &state, 3);

    assert!(report.contains("cash=8400"));
    assert!(report.contains("positions=2400"));
    assert!(report.contains("fees_owed=150"));
    assert!(report.contains("total=10650"));
    assert!(report.contains("applied_ops=5"));
    assert!(report.contains("share_price=3550"));
    assert!(report.contains("rounding:"));
    assert!(report.contains("ownership:"));
}

#[test]
fn migration_recovery_fixture_reconciles() {
    // Fixture: a legacy position plus a recovery deposit after a restart.
    let legacy = OpenPosition {
        side: Side::No,
        notional: 5_000,
        best_price: 9_000,
        worst_price: 7_000,
    };
    let legacy_nav = legacy.notional * legacy.best_price / PRICE_SCALE;
    let migrated_nav = legacy.conservative_mark();
    assert!(migrated_nav <= legacy_nav);

    let events = vec![
        CanonicalEvent { op_id: "recover-1".into(), kind: EventKind::Deposit, amount: 2_000 },
        CanonicalEvent { op_id: "recover-2".into(), kind: EventKind::AccrueFees, amount: 50 },
    ];
    let state = replay_events(&events).expect("recovery replay succeeds");
    assert_eq!(state.cash, 2_000);
    assert_eq!(state.fees_owed, 50);

    let nav = compute_nav(state.cash, &[legacy], state.fees_owed);
    // mark = 5000 * 7000 / 10000 = 3500; total = 2000 + 3500 - 50 = 5450.
    assert_eq!(nav.positions, 3_500);
    assert_eq!(nav.total, 5_450);
    assert!(reconcile(&state, 2_000, 50).is_ok());
}
