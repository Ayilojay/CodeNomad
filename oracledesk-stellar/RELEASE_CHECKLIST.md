# OracleDesk-Stellar Release Checklist

> **Gate rule**: every item below must carry a checked box (`[x]`) and a
> linked or attached evidence artifact before `git tag` is permitted.
> `scripts/release-gate.sh` enforces this automatically; CI's `release-gate`
> job (`ci.yml`) re-runs it on every push and blocks the tag workflow on any
> unchecked item.
>
> To perform a release:
> 1. Work through each section, collect evidence, check each box.
> 2. Run `scripts/release-gate.sh` locally — it must exit 0.
> 3. Open a release PR; CI's `release-gate` job must be green.
> 4. Tag with the workspace version from `Cargo.toml` (`[workspace.package] version`).
>
> **Breaking-change gate** (see `Cargo.toml` `[workspace.metadata]`): a release
> is blocked unless `cargo run -p release-check -- --base <prev-tag>` reports
> zero breaking changes, **or** the major version is bumped and
> `CHANGELOG.md` contains a `BREAKING CHANGE:` entry.

---

## A. Auth Matrix & Role Boundaries

Verifies that every privileged entrypoint carries the correct authorization
tree and that no blanket `mock_all_auths()` smuggles a false positive.

### Role boundary definitions

| Role | Allowed operations |
|---|---|
| **proposer** | `schedule` — enqueues a timelocked operation |
| **canceller** | `cancel_proposal` — cancels any pending operation |
| **executor** | `execute` — runs an operation after `MIN_DELAY` has elapsed and before it expires |
| **emergency** | `set_paused(true)` and `cancel_proposal` only; all other calls are rejected |

### Delay / quorum constants

| Constant | Value |
|---|---|
| `MIN_DELAY` | 86 400 s (1 day) |
| `MAX_DELAY` | 2 592 000 s (30 days) |
| `EXECUTION_GRACE` | 604 800 s (7 days) — window between delay expiry and operation expiry |
| `ADMIN_TRANSFER_TTL` | 604 800 s (7 × 24 × 3600) — pending admin-transfer offer lifetime |

### Checklist

- [ ] **A-1 Auth matrix CI pass** — `cargo test -p integration-tests --test auth_matrix` exits 0.
  - Required evidence: CI job `auth-matrix` green; uploaded artifact `target/auth-matrix.json`.

- [ ] **A-2 No `mock_all_auths`** — `scripts/check-no-mock-all-auths.sh` exits 0.
  - Required evidence: script output `ok: auth matrix uses targeted mocks only`.

- [ ] **A-3 Auth-tree comparison diff** — regenerated `target/auth-matrix.json` diff against the
  previous release tag shows no unreviewed privilege additions or removals.
  - Required evidence: `git diff <prev-tag>..HEAD -- target/auth-matrix.json` output (or "no diff"
    statement) attached to the release PR.

- [ ] **A-4 Proposer/canceller/executor boundary** — positive and negative tests for each role cover:
  - `proposer` can call `schedule`; `executor` calling `schedule` is rejected.
  - `canceller` can call `cancel_proposal`; produces `OperationCancelled` event.
  - `executor` can call `execute` after `MIN_DELAY`; before the delay elapses the call is rejected.
  - `emergency` can call `set_paused(true)` and `cancel_proposal`; any other call is rejected.
  - Required evidence: `auth_matrix.rs` test run log.

- [ ] **A-5 Delay / quorum edges** — boundary tests for `MIN_DELAY`, `MAX_DELAY`, `EXECUTION_GRACE`:
  - Schedule at exactly `MIN_DELAY` succeeds; at `MIN_DELAY - 1 s` is rejected.
  - Schedule at exactly `MAX_DELAY` succeeds; above is rejected.
  - Execute at `delay + EXECUTION_GRACE` succeeds (`OperationExecuted` event emitted).
  - Execute at `delay + EXECUTION_GRACE + 1 s` is rejected with `OperationExpired`.
  - Required evidence: `auth_matrix.rs` or dedicated `timelock_edges.rs` test run log.

- [ ] **A-6 Cancellation** — canceller cancels a pending operation:
  - `OperationCancelled` event is emitted with the correct operation id.
  - Subsequent `execute` on the same id is rejected.
  - Required evidence: test run log.

- [ ] **A-7 Expiry** — operation past its `expires` timestamp:
  - `execute` returns `OperationExpired`; operation is removed from storage.
  - Re-scheduling after expiry succeeds (no replay of the removed op).
  - Required evidence: test run log.

- [ ] **A-8 Replay safety** — operation removed from storage before the target is invoked:
  - Reverting target call rolls back the entire transaction; operation remains in storage with
    `Pending` status (no double-remove).
  - Successful execution removes the operation; a second `execute` call on the same id is rejected.
  - Required evidence: test run log or Kani proof entry in `kani.yml` output.

- [ ] **A-9 Unauthorized execution** — executor role enforced:
  - A caller holding only `proposer` role cannot call `execute`; call is rejected.
  - Emergency role cannot call `execute` for non-allowlisted functions.
  - Required evidence: negative test run log.

---

## B. Budget Deltas

Verifies that treasury caps and per-agent sub-budgets have not regressed and
that no call path exceeds the reviewed Soroban resource limits.

### Cap defaults (deploy-testnet.sh)

| Cap | Default value |
|---|---|
| `maxTrade` | 2 000 000 000 (200 USDC) |
| `maxMarket` | 5 000 000 000 (500 USDC) |
| `maxDaily` | 10 000 000 000 (1 000 USDC) |
| `maxNetExposure` | ≥ `maxDaily` |
| `maxDrawdown` | 50 000 000 000 (5 000 USDC) |
| `drawdownWindowDays` | 7 |

### Checklist

- [ ] **B-1 Budget tests CI pass** — `cargo test -p budget-tests --locked -- --test-threads=1`
  exits 0 with no budget exceeded for any representative or maximum-size path.
  - Required evidence: CI job `budget-tests` green.

- [ ] **B-2 `treasury_caps_exhaustive` CI pass** — exhaustive cap-boundary tests (each cap at
  limit, over limit, and all caps simultaneously at limit) pass.
  - Required evidence: `treasury_caps_exhaustive` test suite log.

- [ ] **B-3 Per-agent policy headroom** — maker and trader per-agent `max_trade` and `max_daily`
  sub-budgets are within the global caps and leave documented headroom.
  - Required evidence: `budget snapshot` diff between this release and `<prev-tag>` shows no
    regressions; attach snapshot file or "no regressions" statement.

- [ ] **B-4 CPU / memory / ledger I/O within reviewed limits** — no call path exceeds the
  limits recorded in `contracts/budget-tests/limits.toml` (or equivalent).
  - Required evidence: budget-tests CI log with measured values.

---

## C. Interface Manifests

Verifies that generated bindings match the contract source and that every
deployed WASM is covered by an up-to-date `interface.json`.

### Checklist

- [ ] **C-1 `interface-manifest` tool pass** — `make interface-check INTERFACE_BASE_REF=<prev-tag>`
  exits 0: no breaking changes unless the major version has been bumped.
  - Required evidence: `interface-manifest` tool output attached or CI step green.

- [ ] **C-2 Generated bindings match contract source revision** — binding revision recorded in
  `release.lock` (or equivalent) matches the workspace `HEAD` commit.
  - Required evidence: `cargo run -p release-check -- --base <prev-tag>` output showing zero
    binding-revision mismatches.

- [ ] **C-3 `gen-bindings.sh` idempotent** — running `gen-bindings.sh` on a clean checkout
  produces byte-for-byte identical output to the committed bindings.
  - Required evidence: `git diff --exit-code -- packages/bindings/` after re-running
    `gen-bindings.sh`; attach "no diff" confirmation or diff output.

- [ ] **C-4 `interface.json` present and current for all contracts** — the following manifests
  exist and match the deployed WASM interface hashes:
  - `packages/bindings/market-core/interface.json`
  - `packages/bindings/treasury/interface.json`
  - `packages/bindings/timelock/interface.json`
  - `packages/bindings/reasoning-registry/interface.json`
  - Required evidence: `interface-manifest diff` output for each contract showing zero semantic
    changes, or documented intentional additions with a version bump.

- [ ] **C-5 Changelog sections present** — each `packages/bindings/*/CHANGELOG.md` contains a
  `## <version>` section matching the workspace version with all breaking-change identifiers
  listed verbatim (required by the `interface-manifest check` rules).
  - Required evidence: `interface-manifest check` exit 0.

---

## D. Vendored WASM

Verifies that the committed cross-contract WASM copies and their SHA-256 pins
are in sync with a reproducible build.

### Vendored files

| Vendored path | Built from |
|---|---|
| `contracts/resolver/market_core.wasm` | `market_core` |
| `contracts/resolver/market_core.wasm.sha256` | pin for the above |
| `contracts/treasury/market_core.wasm` | `market_core` |
| `contracts/treasury/market_core.wasm.sha256` | pin for the above |
| `contracts/resolver/reasoning_registry.wasm` | `reasoning_registry` |
| `contracts/resolver/reasoning_registry.wasm.sha256` | pin for the above |

### Checklist

- [ ] **D-1 `check-wasm-determinism.sh` pass** — script builds the workspace twice into separate
  `CARGO_TARGET_DIR` directories and confirms every WASM is bit-for-bit identical between builds.
  - Required evidence: script output ending `wasm determinism/drift check passed`.

- [ ] **D-2 Vendored copies in sync** — `scripts/sync-vendored-wasm.sh` was run after the final
  source change; no vendored WASM or `.sha256` pin differs from a clean build.
  - Required evidence: `git diff --exit-code -- contracts/resolver/market_core.wasm
    contracts/treasury/market_core.wasm contracts/resolver/reasoning_registry.wasm` shows no diff.

- [ ] **D-3 `assert-stale-wasm-fails.sh` CI pass** — the CI step that intentionally corrupts a
  vendored WASM and asserts the build fails confirms the guard is active.
  - Required evidence: CI step `assert-stale-wasm-fails` green.

- [ ] **D-4 SHA-256 hash manifest** — `artifacts/SHA256SUMS` (or equivalent) in the release
  bundle lists expected hashes for all four contract WASMs
  (`market_core`, `resolver`, `treasury`, `reasoning_registry`).
  - Required evidence: `artifacts/SHA256SUMS` file attached to the GitHub Release.

---

## E. Formal Checks

Verifies that TLA+ model checks and mathematical proofs pass and that no
previously documented counterexample has been silently removed.

### Expected TLC outcomes

| Config | Expected exit | What it proves |
|---|---|---|
| `resolver` | 0 | Safety invariants + properties hold (signers, price, guardian, expiry) |
| `resolver_both_outcomes` | 0 | Signers backing both outcomes cannot reset a pending proposal |
| `resolver_live` | 0 | Honest signers ⇒ eventually Resolved (fair scheduler, no guardian) |
| `resolver_cancel` | 12 | `cancel_proposal` can strand a quorum (`NoStrandedQuorum` violated — intended) |
| `resolver_invalid` | 13 | Invalid quorum displaces a pending Yes/No proposal (intended) |
| `resolver_bypass` | 12 | Admin resolver swap breaks `ResolvedOutcomeHadThreshold` (trust) |
| `resolver_live_invalid` | 13 | Dishonest Invalid quorum defeats liveness (intended) |
| `resolver_rotation` | 0 | Rotation proposals/acceptance preserve signer-eligibility safety |
| `resolver_hybrid` | 0 | Hybrid fallback keeps weighted-key safety invariants |
| `resolver_hybrid_live` | 0 | Honest weighted signers ⇒ eventually Resolved under hybrid fallback |

### Checklist

- [ ] **E-1 `formal.sh` exit 0** — every TLC config produces the expected exit code (see table
  above); no config's outcome has changed in either direction.
  - Required evidence: `formal.sh` full output showing `ok` for all 10 configs.

- [ ] **E-2 FPMM differential vectors** — `docs/formal/fpmm-diff/diff.py` runs without error
  and the vector count matches the previously reviewed count.
  - Required evidence: `diff.py` output showing vector count ≥ reviewed baseline.

- [ ] **E-3 `math_proofs.rs` assertions** — `cargo test -p integration-tests --test math_proofs
  --release` passes; assertions hold under release-build optimizations.
  - Required evidence: test run log.

- [ ] **E-4 Model regression files unmodified** — `docs/formal/*.tla`, `docs/formal/*.cfg` have
  no uncommitted changes (or any change is intentional, reviewed, and reflected in the expected
  exit code table above).
  - Required evidence: `git diff --exit-code -- docs/formal/` or reviewed diff attached to PR.

---

## F. Migration Compatibility

Verifies that storage layouts and on-chain event schemas are backward-compatible
with the previous release, and that migration scripts run cleanly.

### Checklist

- [ ] **F-1 `storage-compat` tests pass** — `cargo test -p storage-compat --locked` passes
  against fixtures generated from `<prev-tag>` source.
  - Required evidence: `storage-compat` CI job green.

- [ ] **F-2 `migrate-treasury.sh` dry-run pass** — `DRY_RUN=1 scripts/migrate-treasury.sh`
  completes without error; output shows no unexpected state mutations.
  - Required evidence: dry-run log attached to release PR.

- [ ] **F-3 `migrate-market-core-wiring.sh` dry-run pass** — `DRY_RUN=1
  scripts/migrate-market-core-wiring.sh` completes without error.
  - Required evidence: dry-run log attached to release PR.

- [ ] **F-4 Market event compatibility** — event compatibility test suite passes:
  `cargo test -p integration-tests --test event_compat --locked`.
  - Required evidence: test run log.

- [ ] **F-5 `CHANGELOG.md` entry** — `CHANGELOG.md` contains a `## <version>` section with
  migration notes (or an explicit "no migration required" statement).
  - Required evidence: `CHANGELOG.md` diff reviewed in release PR.

---

## G. Testnet Verification

Verifies the full proposal-to-execution lifecycle and the recovery path on
both a live testnet deployment and the hermetic local E2E harness.

### Required scenarios

| Scenario | Script / test |
|---|---|
| Market creation → trade → settlement → recovery | `scripts/e2e-local.sh` |
| Schedule → (wait delay) → execute → verify event | timelock lifecycle test in `e2e-local.sh` or `auth_matrix.rs` |
| Uncertain submit → reconcile → no duplicate → confirmed | journal reconcile test (`agents/accounting/reconcile.test.ts`) |
| Testnet deployment (idempotent) | `scripts/deploy-testnet.sh` |

### Checklist

- [ ] **G-1 `deploy-testnet.sh` succeeds** — `NETWORK=testnet scripts/deploy-testnet.sh` exits 0
  and writes a valid `deployments/testnet.json` with all five contract addresses
  (`market_core`, `resolver`, `treasury`, `reasoning_registry`, `timelock`).
  - Required evidence: `deployments/testnet.json` committed or attached; `last_deployed_at` timestamp.

- [ ] **G-2 `e2e-local.sh` PASS** — the hermetic local harness exits 0 with `E2E OK on local`.
  All six phases must print `PASS`:
  1. quickstart network
  2. deploy
  3. signer-mode demo
  4. price-mode demo
  5. agents live (treasury position grew)
  6. x402 registry fetch + trace hash
  - Required evidence: full `e2e-local.sh` output attached or CI job `e2e` green.

- [ ] **G-3 Proposal lifecycle** — a full timelocked proposal lifecycle is exercised on testnet
  or localnet: `schedule` (emits `OperationScheduled`) → wait `MIN_DELAY` → `execute` (emits
  `OperationExecuted`) → verify event fields match the scheduled operation.
  - Required evidence: event log excerpts with `OperationScheduled` and `OperationExecuted`
    events showing matching operation id, target, and function name.

- [ ] **G-4 Recovery path** — uncertain-submit recovery is exercised: an agent submits a
  transaction in an uncertain state, `reconcile` runs, no duplicate trade is submitted, and the
  ledger confirms the original transaction exactly once.
  - Required evidence: `reconcile.test.ts` pass log and/or testnet ledger event log.

- [ ] **G-5 Deployment drift check** — `deployment-drift` binary (`ci.yml` job `deployment-drift`)
  confirms that live testnet contract metadata and code hashes match
  `deployments/testnet.json` with zero drift.
  - Required evidence: CI job `deployment-drift` green, or drift report attached with
    documented remediation.

- [ ] **G-6 Incident runbook verified** — `docs/INCIDENT_RECOVERY_RUNBOOK.md` exists and
  contains all required sections (Containment, key compromise, Pausing, reconciliation,
  State corruption, resumption, Prerequisites, Validation).
  - Required evidence: CI job `runbook-check` green.

---

## H. State Transition Atomicity

Verifies that all contract state mutations are atomic and that the agent
accounting layer recovers correctly from a restart without duplicate work.

### Checklist

- [ ] **H-1 `system_model.rs` CI pass** — `cargo test -p integration-tests --test system_model
  --locked` exits 0, confirming that every state transition sequence modelled in the test
  leaves the contract in a consistent state.
  - Required evidence: test run log.

- [ ] **H-2 Single-ledger atomicity** — a code review or test confirms that every contract
  function that mutates state either commits all mutations or commits none (Soroban
  single-ledger transaction guarantee); no partial-write path exists.
  - Required evidence: reviewer sign-off in release PR, or dedicated atomicity test run log.

- [ ] **H-3 Journal reconcile test** — `agents/accounting/reconcile.test.ts` passes; the
  reconciler correctly detects and skips already-confirmed entries after a simulated restart.
  - Required evidence: test run log (`npm test -- --testPathPattern=reconcile`).

- [ ] **H-4 No duplicate work after restart** — the agent restarts mid-flight on a pending
  transaction; after reconciliation the ledger contains exactly one copy of each state change.
  - Required evidence: `reconcile.test.ts` scenario "restart with pending tx" pass log.

---

## Release sign-off

> Fill in after all boxes above are checked and `scripts/release-gate.sh` exits 0.

| Field | Value |
|---|---|
| Release version | `v` |
| Previous tag | `v` |
| `release-check` breaking-change count | |
| `release-gate.sh` exit code | |
| Testnet deployment timestamp | |
| Released by (GitHub username) | |
| Reviewed by (GitHub username) | |
| Release PR | |
| `git tag` command | `git tag -s v<version> -m "release v<version>"` |

**All checklist items checked, `scripts/release-gate.sh` exits 0, and release PR approved →
`git tag` permitted.**
