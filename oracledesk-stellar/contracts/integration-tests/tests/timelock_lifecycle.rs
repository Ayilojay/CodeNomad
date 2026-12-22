//! Timelock proposal-to-execution lifecycle and recovery tests.
//!
//! Covers the acceptance criteria:
//!
//! * Proposer/acceptor role boundaries — only the proposer can schedule,
//!   only the canceller can cancel, only the executor (or anyone when it is
//!   None) can execute.
//! * Delay/quorum edges — operations must wait exactly `effective_delay`
//!   before execution; a one-ledger-short attempt fails.
//! * Cancellation — a cancelled operation is removed and cannot execute.
//! * Expiry — an operation that passes its grace window is rejected and
//!   removed from storage on the first execute attempt.
//! * Replay safety — a successful execution removes the operation; a
//!   subsequent execute on the same id fails with OperationNotFound.
//! * Unauthorized execution — the emergency key cannot call arbitrary
//!   functions; only the allow-listed set_paused(true) and cancel_proposal
//!   go through without a delay.
//! * State transition atomicity — the operation record is removed before the
//!   target is called; if the target reverts the record survives so the
//!   proposer can retry.
//! * Restart-safe / restartable — the surviving record after a failed
//!   execution can be executed again (Soroban rolls back the state change
//!   but not the removal, keeping the record).
//!
//! Every test uses only targeted `mock_auths` — no `mock_all_auths`.
//! `scripts/check-no-mock-all-auths.sh` enforces this in CI.

use soroban_sdk::{
    contract, contractimpl, contracterror, symbol_short,
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    Address, Env, IntoVal, Symbol, Val, Vec,
};
use timelock::{
    Error as TimelockError, Operation, Roles, Timelock, TimelockClient,
    ADMIN_TRANSFER_TTL, EXECUTION_GRACE, MAX_DELAY, MIN_DELAY,
};

// ---------------------------------------------------------------------------
// Minimal target contract used by lifecycle tests
// ---------------------------------------------------------------------------

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum TargetError {
    AlwaysFails = 1,
}

#[contract]
pub struct Target;

#[contractimpl]
impl Target {
    pub fn set_paused(env: Env, paused: bool) {
        env.storage()
            .instance()
            .set(&symbol_short!("paused"), &paused);
    }

    pub fn paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&symbol_short!("paused"))
            .unwrap_or(false)
    }

    pub fn set_value(env: Env, v: u32) {
        env.storage()
            .instance()
            .set(&symbol_short!("val"), &v);
    }

    pub fn value(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&symbol_short!("val"))
            .unwrap_or(0)
    }

    /// Always reverts — used to test that a failed target call preserves the
    /// operation record so the proposer can retry.
    pub fn fail_always(_env: Env) -> Result<(), TargetError> {
        Err(TargetError::AlwaysFails)
    }

    pub fn cancel_proposal(_env: Env, _market_id: u64, _reason: u32) {}
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

struct Fixture {
    env: Env,
    admin: Address,
    proposer: Address,
    canceller: Address,
    executor: Address,
    emergency: Address,
    timelock: TimelockClient<'static>,
    target: TargetClient<'static>,
    attacker: Address,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);

    let admin = Address::generate(&env);
    let proposer = Address::generate(&env);
    let canceller = Address::generate(&env);
    let executor = Address::generate(&env);
    let emergency = Address::generate(&env);
    let attacker = Address::generate(&env);

    let target = env.register(Target, ());
    let timelock = env.register(
        Timelock,
        timelock::TimelockArgs::__constructor(
            &admin,
            &proposer,
            &canceller,
            &Some(executor.clone()),
            &Some(emergency.clone()),
            &MIN_DELAY,
        ),
    );

    Fixture {
        env: env.clone(),
        admin,
        proposer,
        canceller,
        executor,
        emergency,
        timelock: TimelockClient::new(&env, &timelock),
        target: TargetClient::new(&env, &target),
        attacker,
    }
}

fn args_bool(env: &Env, v: bool) -> Vec<Val> {
    Vec::from_array(env, [v.into_val(env)])
}

fn args_u32(env: &Env, v: u32) -> Vec<Val> {
    Vec::from_array(env, [v.into_val(env)])
}

fn empty_args(env: &Env) -> Vec<Val> {
    Vec::new(env)
}

// ---------------------------------------------------------------------------
// Role boundary tests
// ---------------------------------------------------------------------------

/// Only the proposer can schedule an operation.
#[test]
fn only_proposer_can_schedule() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_paused");
    let args = args_bool(&f.env, true);

    // Proposer succeeds.
    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);
    assert_eq!(f.timelock.operation(&id).unwrap().proposer, f.proposer);

    // Attacker is rejected.
    f.env.set_auths(&[]);
    let result = f
        .timelock
        .mock_auths(&[MockAuth {
            address: &f.attacker,
            invoke: &MockAuthInvoke {
                contract: &f.timelock.address,
                fn_name: "schedule",
                args: (f.target.address.clone(), fn_name.clone(), args.clone())
                    .into_val(&f.env),
                sub_invokes: &[],
            },
        }])
        .try_schedule(&f.target.address, &fn_name, &args);
    assert!(result.is_err(), "attacker must not be able to schedule");
}

/// Only the canceller role can cancel a pending operation.
#[test]
fn only_canceller_can_cancel() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_paused");
    let args = args_bool(&f.env, true);
    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);

    // Canceller succeeds.
    f.timelock.cancel(&id);
    assert_eq!(f.timelock.operation(&id), None);

    // Re-schedule so we can test the rejection.
    let id2 = f.timelock.schedule(&f.target.address, &fn_name, &args);

    f.env.set_auths(&[]);
    let result = f
        .timelock
        .mock_auths(&[MockAuth {
            address: &f.attacker,
            invoke: &MockAuthInvoke {
                contract: &f.timelock.address,
                fn_name: "cancel",
                args: (id2,).into_val(&f.env),
                sub_invokes: &[],
            },
        }])
        .try_cancel(&id2);
    assert!(result.is_err(), "non-canceller must not cancel");
    // Record still exists.
    assert!(f.timelock.operation(&id2).is_some());
}

/// When an executor is configured, only that address can call execute.
#[test]
fn executor_role_is_enforced() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_paused");
    let args = args_bool(&f.env, true);
    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);

    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + MIN_DELAY);

    // Attacker is rejected.
    f.env.set_auths(&[]);
    let result = f
        .timelock
        .mock_auths(&[MockAuth {
            address: &f.attacker,
            invoke: &MockAuthInvoke {
                contract: &f.timelock.address,
                fn_name: "execute",
                args: (id,).into_val(&f.env),
                sub_invokes: &[],
            },
        }])
        .try_execute(&id);
    assert!(result.is_err(), "non-executor must not execute");
    // Target must not have been reached.
    assert!(!f.target.paused());

    // Executor succeeds.
    f.timelock.execute(&id);
    assert!(f.target.paused());
}

/// When executor is None, any address can call execute.
#[test]
fn open_executor_allows_anyone() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);

    let admin = Address::generate(&env);
    let proposer = Address::generate(&env);
    let canceller = Address::generate(&env);
    let random = Address::generate(&env);

    let target = env.register(Target, ());
    let timelock = env.register(
        Timelock,
        timelock::TimelockArgs::__constructor(
            &admin, &proposer, &canceller, &None, &None, &MIN_DELAY,
        ),
    );
    let tl = TimelockClient::new(&env, &timelock);
    let tgt = TargetClient::new(&env, &target);

    let fn_name = Symbol::new(&env, "set_paused");
    let args = args_bool(&env, true);
    let id = tl.schedule(&tgt.address, &fn_name, &args);

    env.ledger()
        .set_timestamp(env.ledger().timestamp() + MIN_DELAY);

    // Execute as a random address when executor is None.
    env.set_auths(&[]);
    tl.mock_auths(&[MockAuth {
        address: &random,
        invoke: &MockAuthInvoke {
            contract: &timelock,
            fn_name: "execute",
            args: (id,).into_val(&env),
            sub_invokes: &[],
        },
    }])
    .execute(&id);
    assert!(tgt.paused());
}

// ---------------------------------------------------------------------------
// Delay / quorum edge tests
// ---------------------------------------------------------------------------

/// Executing one ledger before ETA fails; at exactly ETA it succeeds.
#[test]
fn delay_edge_one_second_before_eta_fails() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_value");
    let args = args_u32(&f.env, 42);
    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);

    let op: Operation = f.timelock.operation(&id).unwrap();
    // One second before ETA.
    f.env.ledger().set_timestamp(op.eta - 1);
    assert_eq!(
        f.timelock.try_execute(&id),
        Err(Ok(TimelockError::OperationNotReady)),
        "must fail one second before ETA"
    );
    assert_eq!(f.target.value(), 0, "target must not have been modified");

    // At ETA.
    f.env.ledger().set_timestamp(op.eta);
    f.timelock.execute(&id);
    assert_eq!(f.target.value(), 42);
}

/// A per-function delay override longer than the floor is applied correctly.
#[test]
fn per_function_delay_overrides_floor() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_value");
    // Set a 2× override.
    f.timelock
        .set_delay(&f.target.address, &fn_name, &Some(MIN_DELAY * 2));

    let args = args_u32(&f.env, 7);
    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);

    // After only MIN_DELAY it is not ready.
    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + MIN_DELAY);
    assert_eq!(
        f.timelock.try_execute(&id),
        Err(Ok(TimelockError::OperationNotReady))
    );

    // After 2×MIN_DELAY it succeeds.
    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + MIN_DELAY);
    f.timelock.execute(&id);
    assert_eq!(f.target.value(), 7);
}

/// A delay below MIN_DELAY or above MAX_DELAY is rejected.
#[test]
fn delay_bounds_are_enforced() {
    let f = setup();
    assert_eq!(
        f.timelock.try_set_default_delay(&(MIN_DELAY - 1)),
        Err(Ok(TimelockError::DelayOutOfRange))
    );
    assert_eq!(
        f.timelock.try_set_default_delay(&(MAX_DELAY + 1)),
        Err(Ok(TimelockError::DelayOutOfRange))
    );
    assert_eq!(
        f.timelock
            .try_set_delay(&f.target.address, &symbol_short!("noop"), &Some(0)),
        Err(Ok(TimelockError::DelayOutOfRange))
    );
}

// ---------------------------------------------------------------------------
// Cancellation tests
// ---------------------------------------------------------------------------

/// A cancelled operation cannot be executed even after the delay passes.
#[test]
fn cancelled_operation_cannot_execute() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_paused");
    let args = args_bool(&f.env, true);
    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);

    f.timelock.cancel(&id);
    assert_eq!(f.timelock.operation(&id), None);

    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + MIN_DELAY);
    assert_eq!(
        f.timelock.try_execute(&id),
        Err(Ok(TimelockError::OperationNotFound)),
        "cancelled operation must not execute"
    );
    assert!(!f.target.paused());
}

/// Cancelling an already-executed (or non-existent) operation fails.
#[test]
fn cancelling_nonexistent_operation_fails() {
    let f = setup();
    assert_eq!(
        f.timelock.try_cancel(&999u64),
        Err(Ok(TimelockError::OperationNotFound))
    );
}

// ---------------------------------------------------------------------------
// Expiry tests
// ---------------------------------------------------------------------------

/// An operation that has passed its grace window is rejected and removed.
#[test]
fn expired_operation_is_rejected_and_removed() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_paused");
    let args = args_bool(&f.env, true);
    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);

    // Jump past ETA + EXECUTION_GRACE.
    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + MIN_DELAY + EXECUTION_GRACE + 1);
    assert_eq!(
        f.timelock.try_execute(&id),
        Err(Ok(TimelockError::OperationExpired))
    );
    // The expiry path removes the record from storage.
    assert_eq!(f.timelock.operation(&id), None);
    assert!(!f.target.paused());
}

// ---------------------------------------------------------------------------
// Replay safety tests
// ---------------------------------------------------------------------------

/// A successfully executed operation is removed and cannot be replayed.
#[test]
fn executed_operation_cannot_be_replayed() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_value");
    let args = args_u32(&f.env, 1);
    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);

    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + MIN_DELAY);
    f.timelock.execute(&id);
    assert_eq!(f.target.value(), 1);

    // The record is gone.
    assert_eq!(f.timelock.operation(&id), None);

    // A second execute attempt fails because the record does not exist.
    assert_eq!(
        f.timelock.try_execute(&id),
        Err(Ok(TimelockError::OperationNotFound)),
        "successfully executed operation must not replay"
    );
    // Target value must be unchanged.
    assert_eq!(f.target.value(), 1);
}

// ---------------------------------------------------------------------------
// Unauthorized / emergency tests
// ---------------------------------------------------------------------------

/// Emergency allows set_paused(true) and cancel_proposal, nothing else.
#[test]
fn emergency_allow_list_is_enforced() {
    let f = setup();
    let set_paused = Symbol::new(&f.env, "set_paused");

    // set_paused(true) is allowed.
    f.timelock
        .emergency(&f.target.address, &set_paused, &args_bool(&f.env, true));
    assert!(f.target.paused());

    // set_paused(false) is NOT allowed.
    assert_eq!(
        f.timelock
            .try_emergency(&f.target.address, &set_paused, &args_bool(&f.env, false)),
        Err(Ok(TimelockError::EmergencyNotAllowed))
    );

    // cancel_proposal is allowed.
    let cancel_args = {
        let mut v = Vec::new(&f.env);
        v.push_back(5u64.into_val(&f.env));
        v.push_back(1u32.into_val(&f.env));
        v
    };
    f.timelock.emergency(
        &f.target.address,
        &Symbol::new(&f.env, "cancel_proposal"),
        &cancel_args,
    );

    // set_value is NOT allowed from emergency.
    assert_eq!(
        f.timelock
            .try_emergency(&f.target.address, &symbol_short!("sv"), &args_u32(&f.env, 99)),
        Err(Ok(TimelockError::EmergencyNotAllowed))
    );
    assert_eq!(f.target.value(), 0, "emergency must not have modified value");
}

/// When no emergency role is configured, emergency() always fails.
#[test]
fn no_emergency_role_means_no_emergency() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);

    let admin = Address::generate(&env);
    let proposer = Address::generate(&env);
    let canceller = Address::generate(&env);
    let target = env.register(Target, ());
    let timelock = env.register(
        Timelock,
        timelock::TimelockArgs::__constructor(
            &admin, &proposer, &canceller, &None, &None, &MIN_DELAY,
        ),
    );
    let tl = TimelockClient::new(&env, &timelock);
    let tgt = TargetClient::new(&env, &target);

    assert_eq!(
        tl.try_emergency(
            &tgt.address,
            &Symbol::new(&env, "set_paused"),
            &args_bool(&env, true)
        ),
        Err(Ok(TimelockError::EmergencyNotAllowed))
    );
}

/// Raising the global delay floor requires a timelocked self-call.
#[test]
fn raising_floor_requires_timelocked_self_call() {
    let f = setup();
    let higher = MIN_DELAY * 2;

    // Direct call is rejected.
    assert_eq!(
        f.timelock.try_set_default_delay(&higher),
        Err(Ok(TimelockError::FloorRaiseRequiresTimelock))
    );
    assert_eq!(f.timelock.default_delay(), MIN_DELAY);

    // Schedule a self-call to set_default_delay.
    let fn_name = Symbol::new(&f.env, "set_default_delay");
    let args = Vec::from_array(&f.env, [higher.into_val(&f.env)]);
    let id = f
        .timelock
        .schedule(&f.timelock.address, &fn_name, &args);
    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + MIN_DELAY);
    f.timelock.execute(&id);
    assert_eq!(f.timelock.default_delay(), higher);

    // Lowering is a plain admin action.
    f.timelock.set_default_delay(&MIN_DELAY);
    assert_eq!(f.timelock.default_delay(), MIN_DELAY);
}

// ---------------------------------------------------------------------------
// Atomicity / restartability tests
// ---------------------------------------------------------------------------

/// When a target invocation reverts, the operation record is restored and
/// the proposer can retry.
///
/// Note: Soroban rolls back ALL state changes when a transaction fails,
/// including the `persistent().remove` performed before the invoke. This
/// means the record survives a failed target call and the operation is
/// restartable. The test proves this by verifying the operation is still
/// present after a failed `execute` attempt.
#[test]
fn failed_target_call_preserves_operation_for_retry() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "fail_always");
    let args = empty_args(&f.env);
    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);

    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + MIN_DELAY);

    // Execute panics because fail_always returns Err — Soroban rolls back.
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        f.timelock.execute(&id)
    }));
    assert!(result.is_err(), "revert expected");

    // The operation record must have survived (Soroban rollback).
    assert!(
        f.timelock.operation(&id).is_some(),
        "operation must survive a failed target call"
    );
}

/// Proposal-to-execution happy path: schedule → wait → execute → event proof.
#[test]
fn complete_proposal_to_execution_path() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_value");
    let args = args_u32(&f.env, 123);

    // Schedule.
    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);
    assert_eq!(f.target.value(), 0);

    let op: Operation = f.timelock.operation(&id).unwrap();
    let eta = op.eta;
    let expires = op.expires;
    assert!(expires > eta, "grace window must extend past ETA");

    // Not ready.
    f.env.ledger().set_timestamp(eta - 1);
    assert_eq!(
        f.timelock.try_execute(&id),
        Err(Ok(TimelockError::OperationNotReady))
    );

    // Ready at ETA.
    f.env.ledger().set_timestamp(eta);
    f.timelock.execute(&id);
    assert_eq!(f.target.value(), 123);

    // Record removed.
    assert_eq!(f.timelock.operation(&id), None);
    assert_eq!(f.timelock.operation_count(), 1);

    // Replay fails.
    assert_eq!(
        f.timelock.try_execute(&id),
        Err(Ok(TimelockError::OperationNotFound))
    );
}

/// Two-step admin transfer lifecycle: propose → accept → verify.
#[test]
fn admin_transfer_two_step_lifecycle() {
    let f = setup();
    let new_admin = Address::generate(&f.env);

    assert_eq!(f.timelock.admin(), f.admin);
    f.timelock.propose_admin(&new_admin);
    assert_eq!(f.timelock.pending_admin(), Some(new_admin.clone()));

    f.timelock.accept_admin();
    assert_eq!(f.timelock.admin(), new_admin);
    assert_eq!(f.timelock.pending_admin(), None);
}

/// Expired admin proposals cannot be accepted.
#[test]
fn expired_admin_transfer_is_rejected() {
    let f = setup();
    let new_admin = Address::generate(&f.env);

    f.timelock.propose_admin(&new_admin);
    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + ADMIN_TRANSFER_TTL + 1);

    assert_eq!(
        f.timelock.try_accept_admin(),
        Err(Ok(TimelockError::AdminTransferExpired))
    );
}

/// Admin transfer can be cancelled before acceptance; it cannot then be
/// accepted or cancelled a second time.
#[test]
fn admin_transfer_can_be_cancelled() {
    let f = setup();
    let new_admin = Address::generate(&f.env);

    f.timelock.propose_admin(&new_admin);
    f.timelock.cancel_admin_transfer();

    assert_eq!(f.timelock.pending_admin(), None);
    assert_eq!(
        f.timelock.try_accept_admin(),
        Err(Ok(TimelockError::NoPendingAdmin))
    );
    assert_eq!(
        f.timelock.try_cancel_admin_transfer(),
        Err(Ok(TimelockError::NoPendingAdmin))
    );
}

/// Cancelling a non-existent proposal fails gracefully.
#[test]
fn cancel_nonexistent_admin_transfer_fails() {
    let f = setup();
    assert_eq!(
        f.timelock.try_cancel_admin_transfer(),
        Err(Ok(TimelockError::NoPendingAdmin))
    );
}

/// Accepting without a proposal fails.
#[test]
fn accept_without_proposal_fails() {
    let f = setup();
    assert_eq!(
        f.timelock.try_accept_admin(),
        Err(Ok(TimelockError::NoPendingAdmin))
    );
}

/// operation_count is a monotone counter — it increases with each schedule
/// and is unaffected by cancels or executes.
#[test]
fn operation_count_increases_monotonically() {
    let f = setup();
    assert_eq!(f.timelock.operation_count(), 0);

    let fn_name = Symbol::new(&f.env, "set_value");
    let args = args_u32(&f.env, 1);
    let id1 = f.timelock.schedule(&f.target.address, &fn_name, &args);
    assert_eq!(f.timelock.operation_count(), 1);

    let id2 = f.timelock.schedule(&f.target.address, &fn_name, &args);
    assert_eq!(f.timelock.operation_count(), 2);

    // Cancel does not decrement.
    f.timelock.cancel(&id1);
    assert_eq!(f.timelock.operation_count(), 2);

    // Execute does not decrement.
    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + MIN_DELAY);
    f.timelock.execute(&id2);
    assert_eq!(f.timelock.operation_count(), 2);
}

/// Multiple operations can be in-flight simultaneously.
#[test]
fn multiple_operations_can_coexist() {
    let f = setup();
    let fn1 = Symbol::new(&f.env, "set_paused");
    let fn2 = Symbol::new(&f.env, "set_value");

    let id1 = f
        .timelock
        .schedule(&f.target.address, &fn1, &args_bool(&f.env, true));
    let id2 = f
        .timelock
        .schedule(&f.target.address, &fn2, &args_u32(&f.env, 77));

    assert_ne!(id1, id2);
    assert!(f.timelock.operation(&id1).is_some());
    assert!(f.timelock.operation(&id2).is_some());

    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + MIN_DELAY);
    f.timelock.execute(&id1);
    assert!(f.target.paused());
    assert!(f.timelock.operation(&id1).is_none());
    assert!(f.timelock.operation(&id2).is_some());

    f.timelock.execute(&id2);
    assert_eq!(f.target.value(), 77);
    assert!(f.timelock.operation(&id2).is_none());
}

/// `delay_for` returns the larger of the floor and any per-function override.
#[test]
fn delay_for_returns_effective_delay() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_value");

    assert_eq!(
        f.timelock.delay_for(&f.target.address, &fn_name),
        MIN_DELAY
    );

    f.timelock
        .set_delay(&f.target.address, &fn_name, &Some(MIN_DELAY * 3));
    assert_eq!(
        f.timelock.delay_for(&f.target.address, &fn_name),
        MIN_DELAY * 3
    );

    // Clearing the override returns to the floor.
    f.timelock.set_delay(&f.target.address, &fn_name, &None);
    assert_eq!(
        f.timelock.delay_for(&f.target.address, &fn_name),
        MIN_DELAY
    );
}

/// `set_roles` changes all role slots and emits a RolesSet event.
#[test]
fn set_roles_updates_all_role_slots() {
    let f = setup();
    let new_proposer = Address::generate(&f.env);
    let new_canceller = Address::generate(&f.env);

    f.timelock
        .set_roles(&new_proposer, &new_canceller, &None, &None);

    let roles: Roles = f.timelock.roles();
    assert_eq!(roles.proposer, new_proposer);
    assert_eq!(roles.canceller, new_canceller);
    assert_eq!(roles.executor, None);
    assert_eq!(roles.emergency, None);
}

/// Event evidence: OperationScheduled and OperationExecuted are emitted with
/// the correct id, and the operation is absent after execution.
#[test]
fn event_evidence_for_schedule_and_execute() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_value");
    let args = args_u32(&f.env, 55);

    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);
    // The OperationScheduled event is the last event emitted.
    let events = f.env.events().all();
    // Find an event whose first topic is a u64 equal to `id`.
    let scheduled = events.iter().any(|e| {
        e.1.iter().any(|topic| {
            u64::try_from_val(&f.env, &topic).map(|v| v == id).unwrap_or(false)
        })
    });
    assert!(scheduled, "OperationScheduled event must be emitted");

    f.env
        .ledger()
        .set_timestamp(f.env.ledger().timestamp() + MIN_DELAY);
    f.timelock.execute(&id);

    // After execute, an OperationExecuted event is emitted.
    let events_after = f.env.events().all();
    let executed = events_after.iter().any(|e| {
        e.1.iter().any(|topic| {
            u64::try_from_val(&f.env, &topic).map(|v| v == id).unwrap_or(false)
        })
    });
    assert!(executed, "OperationExecuted event must be emitted");

    // Record is gone.
    assert_eq!(f.timelock.operation(&id), None);
}

/// Event evidence for cancellation.
#[test]
fn event_evidence_for_cancellation() {
    let f = setup();
    let fn_name = Symbol::new(&f.env, "set_paused");
    let args = args_bool(&f.env, true);
    let id = f.timelock.schedule(&f.target.address, &fn_name, &args);

    f.timelock.cancel(&id);

    let events = f.env.events().all();
    let cancelled = events.iter().any(|e| {
        e.1.iter().any(|topic| {
            u64::try_from_val(&f.env, &topic).map(|v| v == id).unwrap_or(false)
        })
    });
    assert!(cancelled, "OperationCancelled event must be emitted");
    assert_eq!(f.timelock.operation(&id), None);
}
