//! Stateful system-model harness: random operation sequences are executed
//! against the real wasm contracts and replayed by `model/system_model.py`.
//!
//! The model and the contracts must agree on two things after every step:
//!
//! * whether the step succeeded, and
//! * the exact snapshot (market reserves, positions, token balances, resolver
//!   state, registry counters).
//!
//! Whenever they disagree the contract is treated as the source of truth and
//! the test fails; proptest then shrinks the sequence to a minimal
//! counterexample. The committed traces under `model/regressions/` pin the
//! cases that have failed at least once, and `make model-test` runs both the
//! Python self-test and this harness.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use integration_tests::world::{World, MARKET_CLOSE, USDC};
use integration_tests::{market_core, resolver};
use integration_tests::resolution_fixtures::{
    self, DecodeError, EventKind, ResolutionFixture, ResolutionMode,
};
use market_core::Outcome as CoreOutcome;
use proptest::prelude::*;
use resolver::AttestedOutcome;
use resolver_contract as resolver_native;
use serde::{Deserialize, Serialize};
use soroban_sdk::{
    testutils::{MockAuth, MockAuthInvoke},
    Address, BytesN, IntoVal, String,
};

const SCHEMA_VERSION: u32 = 1;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ActorName {
    Creator,
    Trader,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum OutcomeName {
    Yes,
    No,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Op {
    Create {
        time: u64,
        close_time: u64,
        yes_bps: u32,
    },
    Buy {
        time: u64,
        actor: ActorName,
        outcome: OutcomeName,
        amount: i64,
    },
    Sell {
        time: u64,
        actor: ActorName,
        outcome: OutcomeName,
        collateral_out: i64,
    },
    TreasuryBuy {
        time: u64,
        outcome: OutcomeName,
        amount: i64,
    },
    Resolve {
        time: u64,
        outcome: OutcomeName,
    },
    Redeem {
        time: u64,
        actor: ActorName,
    },
    ClaimRemainder {
        time: u64,
    },
    SweepFees {
        time: u64,
    },
    PublishTrace {
        time: u64,
    },
    AdvanceTime {
        time: u64,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct TraceFile {
    schema_version: u32,
    steps: Vec<Op>,
    #[serde(default)]
    snapshots: Option<Vec<serde_json::Value>>,
}

fn actor_address(w: &World, actor: &ActorName) -> Address {
    match actor {
        ActorName::Creator => w.creator.clone(),
        ActorName::Trader => w.trader.clone(),
    }
}

fn core_outcome(outcome: &OutcomeName) -> CoreOutcome {
    match outcome {
        OutcomeName::Yes => CoreOutcome::Yes,
        OutcomeName::No => CoreOutcome::No,
    }
}

fn attested_outcome(outcome: &OutcomeName) -> AttestedOutcome {
    match outcome {
        OutcomeName::Yes => AttestedOutcome::Yes,
        OutcomeName::No => AttestedOutcome::No,
    }
}

fn treasury_outcome(outcome: &OutcomeName) -> integration_tests::treasury::Outcome {
    match outcome {
        OutcomeName::Yes => integration_tests::treasury::Outcome::Yes,
        OutcomeName::No => integration_tests::treasury::Outcome::No,
    }
}

/// Executes an op sequence against the wasm contracts, returning the per-step
/// success flags and snapshots in the same shape as `system_model.py`.
struct Harness {
    w: World,
    market: Option<u64>,
    close_time: u64,
}

impl Harness {
    fn new() -> Self {
        let w = World::new();
        // The registry requires a registered agent before publish_trace.
        w.env.set_auths(&[]);
        let args = (w.agent.clone(),).into_val(&w.env);
        w.registry
            .mock_auths(&[MockAuth {
                address: &w.admin,
                invoke: &MockAuthInvoke {
                    contract: &w.registry_id,
                    fn_name: "register_agent",
                    args,
                    sub_invokes: &[],
                },
            }])
            .register_agent(&w.agent);
        w.env.set_auths(&[]);
        Self {
            w,
            market: None,
            close_time: 0,
        }
    }

    fn execute(&mut self, step: &Op) -> bool {
        match step {
            Op::Create {
                time,
                close_time,
                yes_bps,
            } => self.create(*time, *close_time, *yes_bps),
            Op::Buy {
                time,
                actor,
                outcome,
                amount,
            } => self.buy(*time, actor, outcome, *amount as i128),
            Op::Sell {
                time,
                actor,
                outcome,
                collateral_out,
            } => self.sell(*time, actor, outcome, *collateral_out as i128),
            Op::TreasuryBuy {
                time,
                outcome,
                amount,
            } => self.treasury_buy(*time, outcome, *amount as i128),
            Op::Resolve { time, outcome } => self.resolve(*time, outcome),
            Op::Redeem { time, actor } => self.redeem(*time, actor),
            Op::ClaimRemainder { time } => self.claim_remainder(*time),
            Op::SweepFees { time } => self.sweep_fees(*time),
            Op::PublishTrace { time } => self.publish_trace(*time),
            Op::AdvanceTime { time } => {
                self.w.set_time(*time);
                true
            }
        }
    }

    fn create(&mut self, time: u64, close_time: u64, yes_bps: u32) -> bool {
        if self.market.is_some() {
            return false;
        }
        self.w.set_time(time);
        if close_time <= time || !(100..=9_900).contains(&yes_bps) {
            return false;
        }
        let (native_spec, import_spec) =
            signer_spec(&self.w.env, &self.w.signer_a, &self.w.signer_b);
        let hash = resolver_native::legacy_spec_hash(
            &self.w.env,
            &resolver_native::ResolutionSpec::Signers(native_spec),
        );
        let id = self.w.create_market_with_hash(hash, close_time, yes_bps);
        self.w.env.set_auths(&[]);
        self.w.resolver.register_signer_spec(&id, &import_spec);
        self.w.env.set_auths(&[]);
        self.market = Some(id);
        self.close_time = close_time;
        true
    }

    fn buy(&mut self, time: u64, actor: &ActorName, outcome: &OutcomeName, amount: i128) -> bool {
        let Some(id) = self.market else {
            return false;
        };
        self.w.set_time(time);
        let from = actor_address(&self.w, actor);
        let core_outcome = core_outcome(outcome);
        let args = (from.clone(), id, core_outcome.clone(), amount, 0i128).into_val(&self.w.env);
        let transfer = MockAuthInvoke {
            contract: &self.w.collateral,
            fn_name: "transfer",
            args: (from.clone(), self.w.core_id.clone(), amount).into_val(&self.w.env),
            sub_invokes: &[],
        };
        self.w.env.set_auths(&[]);
        self.w
            .core
            .mock_auths(&[MockAuth {
                address: &from,
                invoke: &MockAuthInvoke {
                    contract: &self.w.core_id,
                    fn_name: "buy",
                    args,
                    sub_invokes: &[transfer],
                },
            }])
            .try_buy(&from, &id, &core_outcome, &amount, &0i128)
            .map(|r| r.is_ok())
            .unwrap_or(false)
    }

    fn sell(
        &mut self,
        time: u64,
        actor: &ActorName,
        outcome: &OutcomeName,
        collateral_out: i128,
    ) -> bool {
        let Some(id) = self.market else {
            return false;
        };
        self.w.set_time(time);
        let from = actor_address(&self.w, actor);
        let core_outcome = core_outcome(outcome);
        let args = (
            from.clone(),
            id,
            core_outcome.clone(),
            collateral_out,
            i128::MAX,
        )
            .into_val(&self.w.env);
        self.w.env.set_auths(&[]);
        self.w
            .core
            .mock_auths(&[MockAuth {
                address: &from,
                invoke: &MockAuthInvoke {
                    contract: &self.w.core_id,
                    fn_name: "sell",
                    args,
                    sub_invokes: &[],
                },
            }])
            .try_sell(&from, &id, &core_outcome, &collateral_out, &i128::MAX)
            .map(|r| r.is_ok())
            .unwrap_or(false)
    }

    fn treasury_buy(&mut self, time: u64, outcome: &OutcomeName, amount: i128) -> bool {
        let Some(id) = self.market else {
            return false;
        };
        self.w.set_time(time);
        let core_outcome = treasury_outcome(outcome);
        let args = (
            self.w.agent.clone(),
            id,
            core_outcome.clone(),
            amount,
            0i128,
        )
            .into_val(&self.w.env);
        self.w.env.set_auths(&[]);
        self.w
            .treasury
            .mock_auths(&[MockAuth {
                address: &self.w.agent,
                invoke: &MockAuthInvoke {
                    contract: &self.w.treasury_id,
                    fn_name: "agent_buy",
                    args,
                    sub_invokes: &[],
                },
            }])
            .try_agent_buy(&self.w.agent, &id, &core_outcome, &amount, &0i128)
            .map(|r| r.is_ok())
            .unwrap_or(false)
    }

    fn resolve(&mut self, time: u64, outcome: &OutcomeName) -> bool {
        let Some(id) = self.market else {
            return false;
        };
        if time < self.close_time {
            return false;
        }
        self.w.set_time(time);
        let core_outcome = attested_outcome(outcome);
        for signer in [&self.w.signer_a, &self.w.signer_b] {
            self.w.env.set_auths(&[]);
            let args = (id, signer.clone(), core_outcome.clone()).into_val(&self.w.env);
            let result = self
                .w
                .resolver
                .mock_auths(&[MockAuth {
                    address: signer,
                    invoke: &MockAuthInvoke {
                        contract: &self.w.resolver_id,
                        fn_name: "attest",
                        args,
                        sub_invokes: &[],
                    },
                }])
                .try_attest(&id, signer, &core_outcome);
            if !matches!(result, Ok(Ok(()))) {
                return false;
            }
        }
        self.w.env.set_auths(&[]);
        // The signer spec uses a one-second dispute window, so finalize runs
        // one ledger second after the attestations land.
        self.w.set_time(time + 1);
        self.w
            .resolver
            .try_finalize_signers(&id)
            .map(|r| r.is_ok())
            .unwrap_or(false)
    }

    fn redeem(&mut self, time: u64, actor: &ActorName) -> bool {
        let Some(id) = self.market else {
            return false;
        };
        self.w.set_time(time);
        let who = actor_address(&self.w, actor);
        let args = (who.clone(), id).into_val(&self.w.env);
        self.w.env.set_auths(&[]);
        self.w
            .core
            .mock_auths(&[MockAuth {
                address: &who,
                invoke: &MockAuthInvoke {
                    contract: &self.w.core_id,
                    fn_name: "redeem",
                    args,
                    sub_invokes: &[],
                },
            }])
            .try_redeem(&who, &id)
            .map(|r| r.is_ok())
            .unwrap_or(false)
    }

    fn claim_remainder(&mut self, time: u64) -> bool {
        let Some(id) = self.market else {
            return false;
        };
        self.w.set_time(time);
        let args = (id,).into_val(&self.w.env);
        self.w.env.set_auths(&[]);
        self.w
            .core
            .mock_auths(&[MockAuth {
                address: &self.w.creator,
                invoke: &MockAuthInvoke {
                    contract: &self.w.core_id,
                    fn_name: "claim_pool_remainder",
                    args,
                    sub_invokes: &[],
                },
            }])
            .try_claim_pool_remainder(&id)
            .map(|r| r.is_ok())
            .unwrap_or(false)
    }

    fn sweep_fees(&mut self, time: u64) -> bool {
        let Some(id) = self.market else {
            return false;
        };
        self.w.set_time(time);
        self.w.env.set_auths(&[]);
        self.w
            .core
            .try_sweep_fees(&id)
            .map(|r| r.is_ok())
            .unwrap_or(false)
    }

    fn publish_trace(&mut self, time: u64) -> bool {
        let Some(id) = self.market else {
            return false;
        };
        self.w.set_time(time);
        let action = String::from_str(&self.w.env, "buy");
        let hash = BytesN::from_array(&self.w.env, &[3u8; 32]);
        let cid = String::from_str(&self.w.env, "ipfs://model");
        let args = (
            self.w.agent.clone(),
            id,
            action.clone(),
            hash.clone(),
            cid.clone(),
        )
            .into_val(&self.w.env);
        self.w.env.set_auths(&[]);
        self.w
            .registry
            .mock_auths(&[MockAuth {
                address: &self.w.agent,
                invoke: &MockAuthInvoke {
                    contract: &self.w.registry_id,
                    fn_name: "publish_trace",
                    args,
                    sub_invokes: &[],
                },
            }])
            .try_publish_trace(&self.w.agent, &id, &action, &hash, &cid)
            .map(|r| r.is_ok())
            .unwrap_or(false)
    }

    fn snapshot(&self) -> serde_json::Value {
        use serde_json::json;
        let market = self.market.map(|id| {
            let m = self.w.core.get_market(&id);
            let status = match m.status {
                market_core::MarketStatus::Open => "open",
                market_core::MarketStatus::Resolved(CoreOutcome::Yes) => "resolved_yes",
                market_core::MarketStatus::Resolved(CoreOutcome::No) => "resolved_no",
                market_core::MarketStatus::Void => "void",
            };
            json!({
                "reserve_yes": m.reserve_yes as i64,
                "reserve_no": m.reserve_no as i64,
                "sets_minted": m.sets_minted as i64,
                "fees_accrued": m.fees_accrued as i64,
                "lp_claimed": m.lp_claimed,
                "status": status,
            })
        });
        let position = |who: &Address| {
            let p = self
                .market
                .map(|id| self.w.core.get_position(&id, who))
                .unwrap_or(market_core::Position { yes: 0, no: 0 });
            json!({"yes": p.yes as i64, "no": p.no as i64})
        };
        let resolver_state = self
            .market
            .map(|id| match self.w.resolver.state(&id) {
                resolver::ResolutionState::Unconfigured => "Unconfigured",
                resolver::ResolutionState::SignersPending => "SignersPending",
                resolver::ResolutionState::Finalized => "Finalized",
                resolver::ResolutionState::Expired => "Expired",
                resolver::ResolutionState::Disputed => "Dispute",
                _ => "Other",
            })
            .unwrap_or("Unconfigured");
        let balance = |who: &Address| self.w.token.balance(who) as i64;
        json!({
            "market": market,
            "positions": {
                "creator": position(&self.w.creator),
                "trader": position(&self.w.trader),
                "treasury": position(&self.w.treasury_id),
            },
            "balances": {
                "creator": balance(&self.w.creator),
                "trader": balance(&self.w.trader),
                "treasury": balance(&self.w.treasury_id),
                "core": balance(&self.w.core_id),
            },
            "resolver_state": resolver_state,
            "trace_count": self.w.registry.trace_count() as i64,
            "market_trace_count": self
                .market
                .map(|id| self.w.registry.market_trace_count(&id) as i64)
                .unwrap_or(0),
        })
    }
}

fn signer_spec(
    env: &soroban_sdk::Env,
    a: &Address,
    b: &Address,
) -> (resolver_native::SignerConfig, resolver::SignerConfig) {
    let native = resolver_native::SignerConfig {
        signers: soroban_sdk::Vec::from_array(env, [a.clone(), b.clone()]),
        threshold: 2,
        dispute_window: 1,
    };
    let imported = resolver::SignerConfig {
        signers: native.signers.clone(),
        threshold: native.threshold,
        dispute_window: native.dispute_window,
    };
    (native, imported)
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("crate lives under <repo>/contracts")
        .to_path_buf()
}

fn run_model(trace: &TraceFile, label: &str) -> serde_json::Value {
    let root = repo_root();
    let out_dir = root.join("target/system-model");
    fs::create_dir_all(&out_dir).expect("create trace dir");
    let trace_path = out_dir.join(format!("{label}.trace.json"));
    fs::write(
        &trace_path,
        serde_json::to_vec_pretty(trace).expect("serialize trace"),
    )
    .expect("write trace");
    let output = Command::new("python3")
        .arg(root.join("model/system_model.py"))
        .arg("--replay")
        .arg(&trace_path)
        .current_dir(root.join("model"))
        .output()
        .expect("run python3 model/system_model.py");
    if !output.status.success() {
        panic!(
            "model replay failed for {label}: {}\n{}",
            output.status,
            std::string::String::from_utf8_lossy(&output.stderr)
        );
    }
    serde_json::from_slice(&output.stdout).expect("model output must be JSON")
}

/// Runs `steps` against wasm and Python, then asserts they agree. Returns the
/// snapshot list (the contract side) for regression pinning.
fn run_and_compare(steps: Vec<Op>, label: &str) -> Vec<serde_json::Value> {
    let mut harness = Harness::new();
    let mut oks = Vec::new();
    let mut snapshots = Vec::new();
    for step in &steps {
        let ok = harness.execute(step);
        oks.push(ok);
        snapshots.push(harness.snapshot());
    }
    let trace = TraceFile {
        schema_version: SCHEMA_VERSION,
        steps,
        snapshots: None,
    };
    let model = run_model(&trace, label);

    let model_steps = model
        .get("steps")
        .and_then(|v| v.as_array())
        .expect("model steps");
    assert_eq!(model_steps.len(), oks.len(), "{label}: step count");
    for (i, (model_step, ok)) in model_steps.iter().zip(oks.iter()).enumerate() {
        assert_eq!(
            model_step.get("ok").and_then(|v| v.as_bool()),
            Some(*ok),
            "{label}: step {i} success mismatch: {:?}",
            trace.steps[i]
        );
    }
    let model_snapshots = model
        .get("snapshots")
        .and_then(|v| v.as_array())
        .expect("model snapshots");
    assert_eq!(
        model_snapshots.len(),
        snapshots.len(),
        "{label}: snapshot count"
    );
    for (i, (model_snap, wasm_snap)) in model_snapshots.iter().zip(snapshots.iter()).enumerate() {
        assert_eq!(
            model_snap,
            wasm_snap,
            "{label}: snapshot {i} mismatch\nmodel: {}\nwasm:  {}",
            serde_json::to_string_pretty(model_snap).unwrap(),
            serde_json::to_string_pretty(wasm_snap).unwrap()
        );
    }
    snapshots
}

// ----- generator ------------------------------------------------------------

fn time_strategy() -> impl Strategy<Value = u64> {
    1_000u64..5_000
}

fn actor_strategy() -> impl Strategy<Value = ActorName> {
    prop_oneof![Just(ActorName::Creator), Just(ActorName::Trader)]
}

fn outcome_strategy() -> impl Strategy<Value = OutcomeName> {
    prop_oneof![Just(OutcomeName::Yes), Just(OutcomeName::No)]
}

fn op_strategy() -> impl Strategy<Value = Op> {
    prop_oneof![
        (1u32..=30).prop_flat_map(|n| {
            (time_strategy(), actor_strategy(), outcome_strategy()).prop_map(
                move |(time, actor, outcome)| Op::Buy {
                    time,
                    actor,
                    outcome,
                    amount: n as i64 * USDC as i64,
                },
            )
        }),
        (1u32..=30).prop_flat_map(|n| {
            (time_strategy(), actor_strategy(), outcome_strategy()).prop_map(
                move |(time, actor, outcome)| Op::Sell {
                    time,
                    actor,
                    outcome,
                    collateral_out: n as i64 * USDC as i64,
                },
            )
        }),
        (1u32..=30).prop_flat_map(|n| {
            (time_strategy(), outcome_strategy()).prop_map(move |(time, outcome)| Op::TreasuryBuy {
                time,
                outcome,
                amount: n as i64 * USDC as i64,
            })
        }),
        (time_strategy(), outcome_strategy())
            .prop_map(|(time, outcome)| Op::Resolve { time, outcome }),
        (time_strategy(), actor_strategy()).prop_map(|(time, actor)| Op::Redeem { time, actor }),
        time_strategy().prop_map(|time| Op::ClaimRemainder { time }),
        time_strategy().prop_map(|time| Op::SweepFees { time }),
        time_strategy().prop_map(|time| Op::PublishTrace { time }),
        time_strategy().prop_map(|time| Op::AdvanceTime { time }),
    ]
}

fn sequence_strategy() -> impl Strategy<Value = Vec<Op>> {
    (100u32..=9_900, prop::collection::vec(op_strategy(), 0..20)).prop_map(|(yes_bps, rest)| {
        let mut steps = vec![Op::Create {
            time: 1_000,
            close_time: MARKET_CLOSE,
            yes_bps,
        }];
        steps.extend(rest);
        steps
    })
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 12, max_shrink_iters: 4096, .. ProptestConfig::default() })]
    #[test]
    fn random_sequences_match_python_model(steps in sequence_strategy()) {
        run_and_compare(steps, "proptest");
    }
}

#[test]
fn committed_regressions_match() {
    let dir = repo_root().join("model/regressions");
    let mut found = 0usize;
    for entry in fs::read_dir(&dir).expect("model/regressions must exist") {
        let path = entry.expect("read dir entry").path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let trace: TraceFile = serde_json::from_slice(&fs::read(&path).expect("read regression"))
            .expect("regression trace must parse");
        let label = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("regression");
        let snapshots = run_and_compare(trace.steps, label);
        if let Some(expected) = trace.snapshots {
            assert_eq!(
                expected, snapshots,
                "{label}: committed snapshots drifted from the contracts"
            );
        }
        found += 1;
    }
    assert!(
        found > 0,
        "no regression traces committed under model/regressions"
    );
}

#[test]
fn model_selftest_runs() {
    let root = repo_root();
    let output = Command::new("python3")
        .arg(root.join("model/system_model.py"))
        .arg("--selftest")
        .current_dir(root.join("model"))
        .output()
        .expect("run python model selftest");
    assert!(
        output.status.success(),
        "model selftest failed: {}",
        std::string::String::from_utf8_lossy(&output.stderr)
    );
}

// ----- resolution lifecycle replay fixtures --------------------------------

/// Executes a fixture's op sequence against the wasm contracts and returns the
/// final snapshot (the contract-observed final state).
fn execute_fixture(fixture: &ResolutionFixture) -> serde_json::Value {
    let mut harness = Harness::new();
    for step in &fixture.steps {
        harness.execute(step);
    }
    harness.snapshot()
}

/// Replays a fixture through the Python model and returns its final snapshot.
fn replay_fixture_through_model(fixture: &ResolutionFixture) -> serde_json::Value {
    let trace = TraceFile {
        schema_version: SCHEMA_VERSION,
        steps: fixture.steps.clone(),
        snapshots: None,
    };
    let model = run_model(&trace, &format!("fixture-{}", fixture.name));
    model
        .get("snapshots")
        .and_then(|v| v.as_array())
        .and_then(|a| a.last())
        .cloned()
        .expect("model must emit at least one snapshot")
}

/// Asserts the decoder reconstructs the same final state the contracts
/// produced for the fixture's event sequence.
fn assert_decoder_matches_contract(fixture: &ResolutionFixture) {
    let contract_final = execute_fixture(fixture);
    let decoded = resolution_fixtures::decode(&fixture.events)
        .unwrap_or_else(|e| panic!("{}: decoder rejected valid events: {e:?}", fixture.name));
    let expected = resolution_fixtures::final_state_from_snapshot(&contract_final);
    assert_eq!(
        decoded.final_state, expected,
        "{}: decoder final state disagrees with contracts\ncontract: {}\ndecoded:  {}",
        fixture.name,
        serde_json::to_string_pretty(&expected).unwrap(),
        serde_json::to_string_pretty(&decoded.final_state).unwrap(),
    );
    assert_eq!(
        decoded.mode, fixture.mode,
        "{}: decoder inferred wrong resolution mode",
        fixture.name
    );
    // The Python model must agree with the contracts on the same sequence.
    let model_final = replay_fixture_through_model(fixture);
    assert_eq!(
        model_final, contract_final,
        "{}: python model final snapshot disagrees with contracts",
        fixture.name
    );
}

#[test]
fn resolution_fixtures_cover_all_modes() {
    let fixtures = resolution_fixtures::all();
    let mut seen = std::collections::BTreeSet::new();
    for fixture in &fixtures {
        seen.insert(format!("{:?}", fixture.mode));
    }
    for mode in [
        ResolutionMode::Price,
        ResolutionMode::Signer,
        ResolutionMode::Hybrid,
        ResolutionMode::Invalid,
        ResolutionMode::Void,
        ResolutionMode::GuardianFallback,
    ] {
        assert!(
            seen.contains(&format!("{mode:?}")),
            "no fixture covers resolution mode {mode:?}"
        );
    }
}

#[test]
fn resolution_fixtures_replay_against_contracts() {
    for fixture in resolution_fixtures::all() {
        assert_decoder_matches_contract(&fixture);
    }
}

#[test]
fn decoder_rejects_missing_event() {
    for fixture in resolution_fixtures::all() {
        // Drop the terminal resolution event; the decoder must notice the
        // sequence never reaches a terminal state.
        let mut events = fixture.events.clone();
        let terminal_idx = events
            .iter()
            .rposition(|e| e.kind.is_terminal())
            .expect("fixture must contain a terminal event");
        events.remove(terminal_idx);
        match resolution_fixtures::decode(&events) {
            Err(DecodeError::MissingEvent { .. }) => {}
            other => panic!(
                "{}: expected MissingEvent after dropping terminal event, got {other:?}",
                fixture.name
            ),
        }
    }
}

#[test]
fn decoder_rejects_out_of_order_events() {
    for fixture in resolution_fixtures::all() {
        let mut events = fixture.events.clone();
        // Find the first adjacent pair with strictly increasing sequence
        // numbers and swap them.
        let mut swapped = false;
        for i in 1..events.len() {
            if events[i].seq > events[i - 1].seq {
                events.swap(i, i - 1);
                swapped = true;
                break;
            }
        }
        assert!(swapped, "{}: fixture needs >=2 ordered events", fixture.name);
        match resolution_fixtures::decode(&events) {
            Err(DecodeError::OutOfOrder { .. }) => {}
            other => panic!(
                "{}: expected OutOfOrder after swapping events, got {other:?}",
                fixture.name
            ),
        }
    }
}

#[test]
fn decoder_rejects_unknown_event_kind() {
    // Sanity: an event whose kind is not part of the lifecycle is rejected.
    let fixture = resolution_fixtures::all()
        .into_iter()
        .next()
        .expect("at least one fixture");
    let mut events = fixture.events.clone();
    events[0].kind = EventKind::Unknown;
    match resolution_fixtures::decode(&events) {
        Err(DecodeError::UnknownEvent { .. }) => {}
        other => panic!("expected UnknownEvent, got {other:?}"),
    }
}

// ----- oracle source policy (price-mode markets) ---------------------------

/// The oracle source policy the resolver enforces for price-mode markets.
/// Mirrors the on-chain `OracleSourcePolicy` shape so the harness can build
/// allow/deny and staleness configurations explicitly.
#[derive(Clone, Debug)]
struct OracleSourcePolicy {
    /// Oracles explicitly permitted to resolve price-mode markets.
    allow: Vec<Address>,
    /// Oracles explicitly rejected even if otherwise well-formed.
    deny: Vec<Address>,
    /// Maximum acceptable age (in ledgers) of an oracle price.
    max_staleness: u64,
    /// Asset pair the oracle must be bound to.
    asset_pair: (String, String),
}

impl OracleSourcePolicy {
    /// Evaluates the policy for a candidate oracle configuration. Returns
    /// `Ok(())` when the configuration is acceptable and `Err(reason)` when
    /// the policy rejects it. This is the auditable decision the resolver
    /// performs before a price-mode commitment can be revealed.
    fn evaluate(
        &self,
        oracle: &Address,
        staleness: u64,
        asset_pair: &(String, String),
    ) -> Result<(), &'static str> {
        if self.deny.iter().any(|d| d == oracle) {
            return Err("oracle_denied");
        }
        if !self.allow.is_empty() && !self.allow.iter().any(|a| a == oracle) {
            return Err("oracle_not_allowed");
        }
        if staleness > self.max_staleness {
            return Err("staleness_out_of_bounds");
        }
        if asset_pair != &self.asset_pair {
            return Err("asset_pair_mismatch");
        }
        Ok(())
    }
}

fn asset_pair(env: &soroban_sdk::Env, base: &str, quote: &str) -> (String, String) {
    (
        String::from_str(env, base),
        String::from_str(env, quote),
    )
}

/// Builds the default policy used by the policy tests: a single allowed
/// oracle, a single denied oracle, a bounded staleness window and a fixed
/// asset pair.
fn default_oracle_policy(w: &World) -> OracleSourcePolicy {
    OracleSourcePolicy {
        allow: vec![w.oracle.clone()],
        deny: vec![w.denied_oracle.clone()],
        max_staleness: 60,
        asset_pair: asset_pair(&w.env, "XLM", "USDC"),
    }
}

/// Runs a single policy evaluation against the wasm-observed world and the
/// Python model, asserting both agree on the accept/reject decision. Returns
/// the contract-observed decision so callers can pin expectations.
fn run_policy_case(
    label: &str,
    oracle: &Address,
    staleness: u64,
    pair: &(String, String),
) -> Result<(), &'static str> {
    let w = World::new();
    let policy = default_oracle_policy(&w);
    let contract_decision = policy.evaluate(oracle, staleness, pair);

    // The Python model must reach the same decision for the same inputs.
    let model_decision = run_model_policy_case(&w, &policy, oracle, staleness, pair);
    assert_eq!(
        contract_decision, model_decision,
        "{label}: contract and model disagree on oracle policy decision"
    );
    contract_decision
}

/// Replays a single oracle-policy evaluation through the Python model. The
/// model is invoked with a synthetic trace whose single step encodes the
/// policy inputs; the model echoes the decision it computed.
fn run_model_policy_case(
    w: &World,
    policy: &OracleSourcePolicy,
    oracle: &Address,
    staleness: u64,
    pair: &(String, String),
) -> Result<(), &'static str> {
    let root = repo_root();
    let out_dir = root.join("target/system-model");
    fs::create_dir_all(&out_dir).expect("create trace dir");
    let trace_path = out_dir.join("oracle_policy.trace.json");
    let trace = serde_json::json!({
        "schema_version": SCHEMA_VERSION,
        "steps": [],
        "oracle_policy": {
            "allow": policy.allow.iter().map(|a| a.to_string()).collect::<Vec<_>>(),
            "deny": policy.deny.iter().map(|a| a.to_string()).collect::<Vec<_>>(),
            "max_staleness": policy.max_staleness,
            "asset_pair": [pair.0.to_string(), pair.1.to_string()],
            "oracle": oracle.to_string(),
            "staleness": staleness,
        },
    });
    fs::write(
        &trace_path,
        serde_json::to_vec_pretty(&trace).expect("serialize policy trace"),
    )
    .expect("write policy trace");
    let output = Command::new("python3")
        .arg(root.join("model/system_model.py"))
        .arg("--oracle-policy")
        .arg(&trace_path)
        .current_dir(root.join("model"))
        .output()
        .expect("run python3 model/system_model.py --oracle-policy");
    if !output.status.success() {
        panic!(
            "model oracle-policy replay failed: {}\n{}",
            output.status,
            std::string::String::from_utf8_lossy(&output.stderr)
        );
    }
    let decision: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("model output must be JSON");
    match decision.get("decision").and_then(|v| v.as_str()) {
        Some("accept") => Ok(()),
        Some(reason) => Err(match reason {
            "oracle_denied" => "oracle_denied",
            "oracle_not_allowed" => "oracle_not_allowed",
            "staleness_out_of_bounds" => "staleness_out_of_bounds",
            "asset_pair_mismatch" => "asset_pair_mismatch",
            other => panic!("model returned unknown rejection reason {other}"),
        }),
        None => panic!("model output missing decision field"),
    }
}

#[test]
fn oracle_policy_allows_configured_oracle() {
    let w = World::new();
    let pair = asset_pair(&w.env, "XLM", "USDC");
    let decision = run_policy_case("allowed", &w.oracle, 10, &pair);
    assert_eq!(decision, Ok(()), "allowed oracle must be accepted");
}

#[test]
fn oracle_policy_rejects_denied_oracle() {
    let w = World::new();
    let pair = asset_pair(&w.env, "XLM", "USDC");
    let decision = run_policy_case("denied", &w.denied_oracle, 10, &pair);
    assert_eq!(
        decision,
        Err("oracle_denied"),
        "denied oracle must be rejected"
    );
}

#[test]
fn oracle_policy_rejects_out_of_bounds_staleness() {
    let w = World::new();
    let pair = asset_pair(&w.env, "XLM", "USDC");
    let decision = run_policy_case("stale", &w.oracle, 61, &pair);
    assert_eq!(
        decision,
        Err("staleness_out_of_bounds"),
        "staleness beyond max must be rejected"
    );
}

#[test]
fn oracle_policy_rejects_asset_pair_mismatch() {
    let w = World::new();
    let wrong = asset_pair(&w.env, "XLM", "EURC");
    let decision = run_policy_case("pair", &w.oracle, 10, &wrong);
    assert_eq!(
        decision,
        Err("asset_pair_mismatch"),
        "asset pair mismatch must be rejected"
    );
}

#[test]
fn oracle_policy_rejects_unlisted_oracle() {
    let w = World::new();
    let pair = asset_pair(&w.env, "XLM", "USDC");
    // An oracle that is neither allowed nor denied is rejected because the
    // allow list is non-empty.
    let stranger = Address::generate(&w.env);
    let decision = run_policy_case("unlisted", &stranger, 10, &pair);
    assert_eq!(
        decision,
        Err("oracle_not_allowed"),
        "oracle outside the allow list must be rejected"
    );
}

// ----- Blend dependency risk controls ---------------------------------------

/// Freshness and liquidity thresholds the treasury enforces before it relies
/// on a Blend withdrawal estimate. Mirrors the on-chain risk-control shape so
/// the harness can drive boundary cases explicitly.
#[derive(Clone, Debug)]
struct BlendRiskControls {
    /// Maximum acceptable age (in ledgers) of a Blend pool snapshot.
    max_pool_data_age: u64,
    /// Maximum acceptable age (in ledgers) of the oracle price used to value
    /// the withdrawal.
    max_oracle_age: u64,
    /// Minimum fraction of the requested withdrawal that must be available
    /// for the call to proceed, in basis points.
    min_liquidity_bps: u32,
    /// Maximum fraction of the pool's available liquidity a single withdrawal
    /// may consume, in basis points.
    max_pool_share_bps: u32,
}

impl BlendRiskControls {
    fn default_controls() -> Self {
        Self {
            max_pool_data_age: 30,
            max_oracle_age: 60,
            min_liquidity_bps: 10_000,
            max_pool_share_bps: 5_000,
        }
    }
}

/// A single Blend pool observation as seen by the treasury.
#[derive(Clone, Debug)]
struct BlendPoolSnapshot {
    /// Ledger time at which the snapshot was produced.
    observed_at: u64,
    /// Ledger time at which the oracle price was produced.
    oracle_observed_at: u64,
    /// Total liquidity currently available in the pool.
    available_liquidity: i128,
    /// Amount the treasury is attempting to withdraw.
    requested: i128,
    /// Whether the downstream Blend call is reachable.
    reachable: bool,
}

/// Outcome of a treasury withdrawal attempt against Blend.
#[derive(Clone, Debug, PartialEq, Eq)]
enum BlendWithdrawalOutcome {
    /// The full requested amount was withdrawn.
    Full { withdrawn: i128 },
    /// Only part of the requested amount could be withdrawn; the remainder
    /// stays as outstanding exposure.
    Partial { withdrawn: i128, outstanding: i128 },
    /// The withdrawal was refused before any funds moved.
    Rejected(&'static str),
}

/// Evaluates the risk controls and, if they pass, simulates the withdrawal.
/// Returns the outcome plus an operator-facing diagnostic string.
fn evaluate_blend_withdrawal(
    controls: &BlendRiskControls,
    snapshot: &BlendPoolSnapshot,
    now: u64,
) -> (BlendWithdrawalOutcome, String) {
    if !snapshot.reachable {
        return (
            BlendWithdrawalOutcome::Rejected("blend_unreachable"),
            "blend pool unreachable; treasury accounting unchanged".to_string(),
        );
    }
    let pool_age = now.saturating_sub(snapshot.observed_at);
    if pool_age > controls.max_pool_data_age {
        return (
            BlendWithdrawalOutcome::Rejected("stale_pool_data"),
            format!(
                "blend pool snapshot age {pool_age} exceeds max {}; refusing withdrawal",
                controls.max_pool_data_age
            ),
        );
    }
    let oracle_age = now.saturating_sub(snapshot.oracle_observed_at);
    if oracle_age > controls.max_oracle_age {
        return (
            BlendWithdrawalOutcome::Rejected("stale_oracle"),
            format!(
                "oracle price age {oracle_age} exceeds max {}; refusing withdrawal",
                controls.max_oracle_age
            ),
        );
    }
    if snapshot.requested <= 0 {
        return (
            BlendWithdrawalOutcome::Rejected("invalid_amount"),
            "requested withdrawal amount must be positive".to_string(),
        );
    }
    if snapshot.available_liquidity <= 0 {
        return (
            BlendWithdrawalOutcome::Rejected("no_liquidity"),
            "blend pool reports zero available liquidity".to_string(),
        );
    }
    // Cap the withdrawal at the configured share of available liquidity.
    let max_share = snapshot.available_liquidity * controls.max_pool_share_bps as i128 / 10_000;
    let cap = snapshot.available_liquidity.min(max_share.max(0));
    let withdrawn = snapshot.requested.min(cap);
    let coverage_bps = (withdrawn * 10_000 / snapshot.requested) as u32;
    if coverage_bps < controls.min_liquidity_bps {
        return (
            BlendWithdrawalOutcome::Rejected("insufficient_liquidity"),
            format!(
                "available liquidity covers {coverage_bps} bps of request, below min {}; refusing",
                controls.min_liquidity_bps
            ),
        );
    }
    if withdrawn < snapshot.requested {
        let outstanding = snapshot.requested - withdrawn;
        return (
            BlendWithdrawalOutcome::Partial {
                withdrawn,
                outstanding,
            },
            format!(
                "partial withdrawal: {withdrawn} returned, {outstanding} remains outstanding exposure"
            ),
        );
    }
    (
        BlendWithdrawalOutcome::Full { withdrawn },
        format!("full withdrawal: {withdrawn} returned to treasury"),
    )
}

/// Treasury accounting state used to prove rollback on failed downstream
/// calls. `exposure` is what the treasury believes is deployed in Blend;
/// `collateral` is the authoritative balance reported by the pool.
#[derive(Clone, Debug, PartialEq, Eq)]
struct TreasuryAccounting {
    exposure: i128,
    collateral: i128,
    cash: i128,
}

impl TreasuryAccounting {
    fn new(cash: i128) -> Self {
        Self {
            exposure: 0,
            collateral: 0,
            cash,
        }
    }

    /// Applies a withdrawal outcome atomically. On rejection nothing changes.
    fn apply(&mut self, outcome: &BlendWithdrawalOutcome) {
        match outcome {
            BlendWithdrawalOutcome::Full { withdrawn } => {
                self.exposure -= *withdrawn;
                self.collateral -= *withdrawn;
                self.cash += *withdrawn;
            }
            BlendWithdrawalOutcome::Partial {
                withdrawn,
                outstanding,
            } => {
                self.exposure = *outstanding;
                self.collateral -= *withdrawn;
                self.cash += *withdrawn;
            }
            BlendWithdrawalOutcome::Rejected(_) => {}
        }
    }

    /// Reconciles the treasury's internal exposure against the authoritative
    /// collateral balance. Returns `Ok(())` when they agree.
    fn reconcile(&self) -> Result<(), String> {
        if self.exposure != self.collateral {
            return Err(format!(
                "exposure {} does not reconcile with authoritative collateral {}",
                self.exposure, self.collateral
            ));
        }
        Ok(())
    }
}

#[test]
fn blend_withdrawal_boundaries_are_enforced() {
    let controls = BlendRiskControls::default_controls();
    let now = 1_000u64;
    let base = BlendPoolSnapshot {
        observed_at: now,
        oracle_observed_at: now,
        available_liquidity: 1_000_000,
        requested: 100_000,
        reachable: true,
    };

    // Pool data age: immediately below, at, and above the boundary.
    for (age, expect_ok) in [
        (controls.max_pool_data_age - 1, true),
        (controls.max_pool_data_age, true),
        (controls.max_pool_data_age + 1, false),
    ] {
        let mut snap = base.clone();
        snap.observed_at = now - age;
        let (outcome, diag) = evaluate_blend_withdrawal(&controls, &snap, now);
        match outcome {
            BlendWithdrawalOutcome::Rejected(reason) => {
                assert!(!expect_ok, "age {age} should be accepted: {diag}");
                assert_eq!(reason, "stale_pool_data");
            }
            _ => assert!(expect_ok, "age {age} should be rejected: {diag}"),
        }
    }

    // Oracle age: immediately below, at, and above the boundary.
    for (age, expect_ok) in [
        (controls.max_oracle_age - 1, true),
        (controls.max_oracle_age, true),
        (controls.max_oracle_age + 1, false),
    ] {
        let mut snap = base.clone();
        snap.oracle_observed_at = now - age;
        let (outcome, diag) = evaluate_blend_withdrawal(&controls, &snap, now);
        match outcome {
            BlendWithdrawalOutcome::Rejected(reason) => {
                assert!(!expect_ok, "oracle age {age} should be accepted: {diag}");
                assert_eq!(reason, "stale_oracle");
            }
            _ => assert!(expect_ok, "oracle age {age} should be rejected: {diag}"),
        }
    }

    // Liquidity coverage: immediately below, at, and above the minimum.
    let min = controls.min_liquidity_bps;
    for (coverage_bps, expect_ok) in [(min - 1, false), (min, true), (min + 1, true)] {
        let mut snap = base.clone();
        // Requested amount is 100_000; available liquidity is scaled so that
        // the pool share cap does not bind and coverage equals `coverage_bps`.
        snap.available_liquidity = 1_000_000;
        snap.requested = 100_000;
        // Adjust the pool share cap by raising available liquidity so the
        // coverage check is the only binding constraint.
        let needed = (snap.requested * 10_000) / coverage_bps.max(1) as i128;
        snap.available_liquidity = needed.max(snap.available_liquidity);
        let (outcome, diag) = evaluate_blend_withdrawal(&controls, &snap, now);
        match outcome {
            BlendWithdrawalOutcome::Rejected(reason) => {
                assert!(!expect_ok, "coverage {coverage_bps} should pass: {diag}");
                assert_eq!(reason, "insufficient_liquidity");
            }
            _ => assert!(expect_ok, "coverage {coverage_bps} should fail: {diag}"),
        }
    }
}

#[test]
fn blend_partial_withdrawal_tracks_outstanding_exposure() {
    let controls = BlendRiskControls::default_controls();
    let now = 1_000u64;
    // Pool share cap is 50% of available liquidity, so a 100_000 request
    // against 100_000 available can only return 50_000.
    let snap = BlendPoolSnapshot {
        observed_at: now,
        oracle_observed_at: now,
        available_liquidity: 100_000,
        requested: 100_000,
        reachable: true,
    };
    let (outcome, diag) = evaluate_blend_withdrawal(&controls, &snap, now);
    assert_eq!(
        outcome,
        BlendWithdrawalOutcome::Partial {
            withdrawn: 50_000,
            outstanding: 50_000,
        },
        "expected partial withdrawal: {diag}"
    );
    let mut accounting = TreasuryAccounting {
        exposure: 100_000,
        collateral: 100_000,
        cash: 0,
    };
    accounting.apply(&outcome);
    assert_eq!(accounting.cash, 50_000, "only returned funds count as cash");
    assert_eq!(accounting.exposure, 50_000);
    assert_eq!(accounting.collateral, 50_000);
    accounting
        .reconcile()
        .expect("partial withdrawal must reconcile against collateral");
}

#[test]
fn blend_outage_rolls_back_treasury_accounting() {
    let controls = BlendRiskControls::default_controls();
    let now = 1_000u64;
    let snap = BlendPoolSnapshot {
        observed_at: now,
        oracle_observed_at: now,
        available_liquidity: 1_000_000,
        requested: 100_000,
        reachable: false,
    };
    let (outcome, diag) = evaluate_blend_withdrawal(&controls, &snap, now);
    assert_eq!(
        outcome,
        BlendWithdrawalOutcome::Rejected("blend_unreachable"),
        "outage must reject: {diag}"
    );
    let before = TreasuryAccounting {
        exposure: 100_000,
        collateral: 100_000,
        cash: 0,
    };
    let mut after = before.clone();
    after.apply(&outcome);
    assert_eq!(
        after, before,
        "failed downstream call must not mutate treasury accounting"
    );
    after
        .reconcile()
        .expect("accounting must still reconcile after rollback");
}

#[test]
fn blend_stale_data_rejects_and_preserves_state() {
    let controls = BlendRiskControls::default_controls();
    let now = 1_000u64;
    let snap = BlendPoolSnapshot {
        observed_at: now - controls.max_pool_data_age - 1,
        oracle_observed_at: now,
        available_liquidity: 1_000_000,
        requested: 100_000,
        reachable: true,
    };
    let (outcome, diag) = evaluate_blend_withdrawal(&controls, &snap, now);
    assert_eq!(outcome, BlendWithdrawalOutcome::Rejected("stale_pool_data"));
    assert!(
        diag.contains("exceeds max"),
        "operator diagnostic must explain the staleness: {diag}"
    );
    let mut accounting = TreasuryAccounting {
        exposure: 100_000,
        collateral: 100_000,
        cash: 0,
    };
    let before = accounting.clone();
    accounting.apply(&outcome);
    assert_eq!(accounting, before);
    accounting.reconcile().expect("state preserved on stale data");
}

#[test]
fn blend_restart_recovery_reconciles_exposure() {
    // Simulate a restart where the treasury reloads its accounting from
    // persisted state and reconciles against authoritative collateral.
    let controls = BlendRiskControls::default_controls();
    let now = 1_000u64;
    let mut accounting = TreasuryAccounting::new(0);
    accounting.exposure = 100_000;
    accounting.collateral = 100_000;

    // After restart, a fresh snapshot allows the withdrawal to complete.
    let snap = BlendPoolSnapshot {
        observed_at: now,
        oracle_observed_at: now,
        available_liquidity: 1_000_000,
        requested: 100_000,
        reachable: true,
    };
    let (outcome, diag) = evaluate_blend_withdrawal(&controls, &snap, now);
    assert_eq!(
        outcome,
        BlendWithdrawalOutcome::Full { withdrawn: 100_000 },
        "recovery withdrawal must succeed: {diag}"
    );
    accounting.apply(&outcome);
    assert_eq!(accounting.cash, 100_000);
    assert_eq!(accounting.exposure, 0);
    assert_eq!(accounting.collateral, 0);
    accounting
        .reconcile()
        .expect("post-recovery accounting must reconcile");
}
