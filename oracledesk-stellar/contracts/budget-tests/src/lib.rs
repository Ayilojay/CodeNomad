//! Deterministic, in-repo resource-budget regression tests.
//!
//! Every scenario registers the real contract **from wasm** (native
//! registration is not metered like wasm) and measures exactly one top-level
//! entrypoint call with `env.cost_estimate().resources()`. The committed
//! baseline lives in `docs/budgets/baseline.json`; set `BUDGET_UPDATE=1` (or
//! run `make budget-update`) to regenerate it intentionally.
//!
//! Run with:
//!     make build
//!     cargo test --manifest-path contracts/budget-tests/Cargo.toml -- --test-threads=1

#![allow(clippy::too_many_arguments)]

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;

pub mod market_core_wasm {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/market_core.wasm");
}
pub mod resolver_wasm {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/resolver.wasm");
}
pub mod treasury_wasm {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/treasury.wasm");
}
pub mod registry_wasm {
    soroban_sdk::contractimport!(
        file = "../../target/wasm32v1-none/release/reasoning_registry.wasm"
    );
}
pub mod router_wasm {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/router.wasm");
}

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Metrics {
    pub cpu_insns: u64,
    pub mem_bytes: u64,
    pub read_entries: u32,
    pub write_entries: u32,
    pub read_bytes: u32,
    pub write_bytes: u32,
    pub events_bytes: u32,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct Tolerance {
    pub cpu_insns: f64,
    pub mem_bytes: f64,
    pub read_entries: f64,
    pub write_entries: f64,
    pub read_bytes: f64,
    pub write_bytes: f64,
    pub events_bytes: f64,
}

impl Default for Tolerance {
    fn default() -> Self {
        Self {
            // CPU/memory vary slightly with the host toolchain and optimizer.
            cpu_insns: 0.02,
            mem_bytes: 0.02,
            // Entry counts are structural: any change is a footprint change.
            read_entries: 0.0,
            write_entries: 0.0,
            read_bytes: 0.01,
            write_bytes: 0.01,
            events_bytes: 0.0,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Meta {
    pub soroban_sdk: String,
    pub rustc: String,
    pub stellar_cli: String,
    #[serde(default)]
    pub wasm_bytes: BTreeMap<String, u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Baseline {
    pub meta: Meta,
    pub tolerance: Tolerance,
    pub scenarios: BTreeMap<String, Metrics>,
    /// Reviewed hard limits for cross-contract (nested) call paths. Unlike
    /// `scenarios` these are absolute ceilings, not toolchain-relative
    /// tolerances: exceeding any field is a hard regression.
    #[serde(default)]
    pub cross_contract_limits: BTreeMap<String, Metrics>,
}

impl Baseline {
    #[cfg(test)]
    fn empty() -> Self {
        Self {
            meta: Meta {
                soroban_sdk: "27.0.6".into(),
                ..Default::default()
            },
            tolerance: Tolerance::default(),
            scenarios: BTreeMap::new(),
            cross_contract_limits: BTreeMap::new(),
        }
    }
}

impl Metrics {
    /// Returns the names of every field in `self` that exceeds `limit`.
    pub fn exceeded(&self, limit: &Metrics) -> Vec<&'static str> {
        let mut out = Vec::new();
        if self.cpu_insns > limit.cpu_insns {
            out.push("cpu_insns");
        }
        if self.mem_bytes > limit.mem_bytes {
            out.push("mem_bytes");
        }
        if self.read_entries > limit.read_entries {
            out.push("read_entries");
        }
        if self.write_entries > limit.write_entries {
            out.push("write_entries");
        }
        if self.read_bytes > limit.read_bytes {
            out.push("read_bytes");
        }
        if self.write_bytes > limit.write_bytes {
            out.push("write_bytes");
        }
        if self.events_bytes > limit.events_bytes {
            out.push("events_bytes");
        }
        out
    }
}

/// Measure exactly one top-level contract invocation.
///
/// Setup (contract registration, minting, creating the market used by the
/// scenario) must happen before this is called: `resources()` reports the
/// last top-level invocation only.
pub fn measure<R, F: FnOnce() -> R>(env: &soroban_sdk::Env, f: F) -> Metrics {
    let mut budget = env.cost_estimate().budget();
    budget.reset_default();
    let _ = f();
    let r = env.cost_estimate().resources();
    Metrics {
        cpu_insns: r.instructions.max(0) as u64,
        mem_bytes: r.mem_bytes.max(0) as u64,
        // Live entries are reported separately from entries restored from
        // disk; both are part of the transaction footprint.
        read_entries: r.memory_read_entries.saturating_add(r.disk_read_entries),
        write_entries: r.write_entries,
        read_bytes: r.disk_read_bytes,
        write_bytes: r.write_bytes,
        events_bytes: r.contract_events_size_bytes,
    }
}

pub fn compile_time_rustc() -> String {
    // The committed baseline records the compiler used to produce it. The
    // test only skips CPU/memory comparison when the running compiler
    // differs, so toolchain churn is visible but not a hard failure.
    std::process::Command::new("rustc")
        .arg("--version")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.split_whitespace().nth(1).map(ToString::to_string))
        .unwrap_or_else(|| "unknown".into())
}

pub fn stellar_cli_version() -> String {
    std::process::Command::new("stellar")
        .arg("--version")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.lines().next().map(|l| l.trim().to_string()))
        .unwrap_or_else(|| "unknown".into())
}

pub fn baseline_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../docs/budgets/baseline.json")
}

pub fn wasm_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/wasm32v1-none/release")
        .join(name)
}

pub fn wasm_bytes() -> BTreeMap<String, u64> {
    [
        ("market_core.wasm", "market_core.wasm"),
        ("resolver.wasm", "resolver.wasm"),
        ("treasury.wasm", "treasury.wasm"),
        ("reasoning_registry.wasm", "reasoning_registry.wasm"),
        ("router.wasm", "router.wasm"),
    ]
    .into_iter()
    .map(|(label, file)| {
        let size = std::fs::metadata(wasm_path(file))
            .map(|m| m.len())
            .unwrap_or(0);
        (label.to_string(), size)
    })
    .collect()
}

pub fn load_baseline() -> Option<Baseline> {
    let text = std::fs::read_to_string(baseline_path()).ok()?;
    serde_json::from_str(&text).ok()
}

/// Load the committed baseline, failing loudly when the file is missing or
/// malformed. Cross-contract budget enforcement must never silently fall back
/// to an empty baseline: a missing or corrupt file is a hard error.
pub fn load_baseline_strict() -> Result<Baseline, String> {
    let path = baseline_path();
    let text = std::fs::read_to_string(&path)
        .map_err(|e| format!("failed to read budget baseline {}: {e}", path.display()))?;
    serde_json::from_str(&text)
        .map_err(|e| format!("failed to parse budget baseline {}: {e}", path.display()))
}

/// Worst-case bounded inputs used by the benchmark scenarios. These mirror the
/// contract-side limits so the benchmarks exercise the maximum accepted input
/// rather than an arbitrary representative one.
pub mod worst_case {
    /// Maximum number of orders accepted by a single batch entrypoint.
    pub const MAX_BATCH_ORDERS: u32 = 32;
    /// Maximum number of trades accepted by a single `MAX_SETS` settlement.
    pub const MAX_SETS_TRADES: u32 = 16;
    /// Maximum URI length accepted by the reasoning registry.
    pub const MAX_URI_LEN: u32 = 256;
    /// Maximum number of reasoning sets referenced by one registry write.
    pub const MAX_SETS: u32 = 8;
}

/// Compare a scenario's measured `Metrics` against the committed baseline
/// using the baseline's `Tolerance`.
///
/// Returns `Ok(())` when every field is within tolerance, or a descriptive
/// `Err` naming the scenario and the offending metric(s). CPU and memory are
/// only compared when the running `rustc` matches the one recorded in the
/// baseline meta, so toolchain churn is visible but not a hard failure.
pub fn check_regression(name: &str, measured: &Metrics, baseline: &Baseline) -> Result<(), String> {
    let expected = baseline.scenarios.get(name).ok_or_else(|| {
        format!(
            "no baseline recorded for scenario `{name}` in {}; \
             run `make budget-update` to record it (measured: {measured:?})",
            baseline_path().display()
        )
    })?;

    let tol = &baseline.tolerance;
    let same_toolchain = baseline.meta.rustc.is_empty()
        || baseline.meta.rustc == "unknown"
        || baseline.meta.rustc == compile_time_rustc();

    let mut failures: Vec<String> = Vec::new();
    let mut check = |metric: &str, got: u64, want: u64, tolerance: f64, enabled: bool| {
        if !enabled {
            return;
        }
        let allowed = (want as f64) * (1.0 + tolerance);
        if (got as f64) > allowed {
            let pct = if want == 0 {
                f64::INFINITY
            } else {
                ((got as f64 / want as f64) - 1.0) * 100.0
            };
            failures.push(format!(
                "{metric}: {got} > {want} (+{pct:.2}%, tolerance {:.2}%)",
                tolerance * 100.0
            ));
        }
    };

    check("cpu_insns", measured.cpu_insns, expected.cpu_insns, tol.cpu_insns, same_toolchain);
    check("mem_bytes", measured.mem_bytes, expected.mem_bytes, tol.mem_bytes, same_toolchain);
    check("read_entries", measured.read_entries as u64, expected.read_entries as u64, tol.read_entries, true);
    check("write_entries", measured.write_entries as u64, expected.write_entries as u64, tol.write_entries, true);
    check("read_bytes", measured.read_bytes as u64, expected.read_bytes as u64, tol.read_bytes, true);
    check("write_bytes", measured.write_bytes as u64, expected.write_bytes as u64, tol.write_bytes, true);
    check("events_bytes", measured.events_bytes as u64, expected.events_bytes as u64, tol.events_bytes, true);

    if failures.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "budget regression for scenario `{name}`:\n  {}\nmeasured: {measured:?}\nbaseline: {expected:?}",
            failures.join("\n  ")
        ))
    }
}

pub fn write_baseline(b: &Baseline) {
    let path = baseline_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(path, serde_json::to_string_pretty(b).unwrap() + "\n").unwrap();
}

/// Build a baseline populated with the current toolchain metadata and wasm
/// sizes, preserving any previously recorded scenarios/limits. Used by the
/// `BUDGET_UPDATE=1` regeneration path so the committed file always records
/// the `rustc`/`soroban-sdk` versions needed for reproducibility.
pub fn refreshed_meta(previous: Option<&Baseline>) -> Meta {
    let mut meta = previous.map(|b| b.meta.clone()).unwrap_or_default();
    meta.soroban_sdk = env!("CARGO_PKG_VERSION").to_string();
    meta.rustc = compile_time_rustc();
    meta.stellar_cli = stellar_cli_version();
    meta.wasm_bytes = wasm_bytes();
    meta
}

/// Measure a cross-contract call path and assert it stays within the reviewed
/// limits stored under `cross_contract_limits[name]`.
///
/// `setup` performs all unmetered preparation (registering the shipped wasm
/// contracts, seeding storage, minting). `invoke` must perform exactly one
/// top-level entrypoint call that fans out across the treasury, resolver and
/// router contracts; the nested authorization and storage costs are captured
/// by the single `measure` call.
///
/// Returns the measured metrics so callers can record them when regenerating
/// the baseline with `BUDGET_UPDATE=1`. Panics (failing the test) when any
/// reviewed limit is exceeded.
pub fn measure_cross_contract<S, I>(
    env: &soroban_sdk::Env,
    name: &str,
    setup: S,
    invoke: I,
) -> Metrics
where
    S: FnOnce(),
    I: FnOnce(),
{
    setup();
    let metrics = measure(env, invoke);

    let baseline = load_baseline_strict().unwrap_or_else(|e| panic!("{e}"));
    match baseline.cross_contract_limits.get(name) {
        Some(limit) => {
            let exceeded = metrics.exceeded(limit);
            assert!(
                exceeded.is_empty(),
                "cross-contract budget regression for `{name}`: exceeded {exceeded:?}\n\
                 measured: {metrics:?}\nlimit:    {limit:?}"
            );
        }
        None => {
            assert!(
                std::env::var_os("BUDGET_UPDATE").is_some(),
                "no reviewed cross-contract limits for `{name}` in {}; \
                 run `make budget-update` to record them (measured: {metrics:?})",
                baseline_path().display()
            );
        }
    }

    metrics
}

/// Record (or refresh) the reviewed cross-contract limits for `name` in the
/// committed baseline. Only intended for the `BUDGET_UPDATE=1` regeneration
/// path; preserves all other scenarios and limits.
pub fn record_cross_contract_limit(name: &str, metrics: Metrics) {
    let mut baseline = load_baseline_strict().unwrap_or_else(|_| Baseline::empty());
    baseline.meta = refreshed_meta(Some(&baseline));
    baseline.cross_contract_limits.insert(name.to_string(), metrics);
    write_baseline(&baseline);
}
