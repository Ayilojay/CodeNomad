#!/usr/bin/env bash
# Release gate for OracleDesk-Stellar.
#
# Runs every static and local check that must be green before `git tag` is
# permitted. Network-free: no Stellar RPC, no registry, no artifact download.
#
# Exit codes
#   0  all checks passed
#   1  one or more checks failed
#
# Usage
#   scripts/release-gate.sh              # run all checks
#   scripts/release-gate.sh --dry-run    # list checks, do not run any
#
# In CI the `release-gate` job in .github/workflows/ci.yml calls this script
# after the build artifacts are available. Locally, run it from the repository
# root or from any sub-directory; it always changes into the repo root first.
#
# Adding a new check:
#   1. Define a function named check_<slug> that calls run_check "<slug>"
#      "<description>" <command> [args...].
#   2. Call that function from the main sequence at the bottom of the file.
#   run_check handles pass/fail accounting, dry-run short-circuit, and colour.

# ---------------------------------------------------------------------------
# Preamble: resolve repo root and parse flags
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --help|-h)
      echo "Usage: scripts/release-gate.sh [--dry-run]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: scripts/release-gate.sh [--dry-run]" >&2
      exit 1
      ;;
  esac
done

cd "$REPO_ROOT"

# ---------------------------------------------------------------------------
# Colour helpers (tput when available, plain fallback)
# ---------------------------------------------------------------------------
if command -v tput >/dev/null 2>&1 && tput setaf 1 >/dev/null 2>&1; then
  RED=$(tput setaf 1)
  GREEN=$(tput setaf 2)
  YELLOW=$(tput setaf 3)
  CYAN=$(tput setaf 6)
  BOLD=$(tput bold)
  RESET=$(tput sgr0)
else
  RED="" GREEN="" YELLOW="" CYAN="" BOLD="" RESET=""
fi

# ---------------------------------------------------------------------------
# Check runner
# ---------------------------------------------------------------------------
PASS_COUNT=0
FAIL_COUNT=0
SKIP_COUNT=0

# run_check <slug> <description> <command> [args...]
#
# Runs <command> [args...] and records pass/fail.  In --dry-run mode it prints
# what would be run and returns immediately without executing the command.
#
# Output lines:
#   [SKIP] <slug>  <description>  (dry-run)
#   [PASS] <slug>  <description>
#   [FAIL] <slug>  <description>
#          └─ <captured stderr/stdout on failure>
run_check() {
  local slug="$1"
  local desc="$2"
  shift 2
  local cmd=("$@")

  local label
  printf -v label "%-40s  %s" "$slug" "$desc"

  if [ "$DRY_RUN" -eq 1 ]; then
    printf '  %s[SKIP]%s %s\n' "$YELLOW" "$RESET" "$label"
    printf '         └─ would run: %s\n' "${cmd[*]}"
    SKIP_COUNT=$((SKIP_COUNT + 1))
    return
  fi

  local output
  if output=$("${cmd[@]}" 2>&1); then
    printf '  %s[PASS]%s %s\n' "$GREEN" "$RESET" "$label"
    PASS_COUNT=$((PASS_COUNT + 1))
  else
    printf '  %s[FAIL]%s %s\n' "$RED" "$RESET" "$label"
    # Indent and trim the output so CI logs remain readable.
    printf '%s\n' "$output" | head -40 | sed 's/^/         /'
    FAIL_COUNT=$((FAIL_COUNT + 1))
  fi
}

# skip_check <slug> <description> <reason>
#
# Records a named skip with a human-readable reason (prerequisite not met).
skip_check() {
  local slug="$1"
  local desc="$2"
  local reason="$3"
  local label
  printf -v label "%-40s  %s" "$slug" "$desc"
  printf '  %s[SKIP]%s %s\n' "$YELLOW" "$RESET" "$label"
  printf '         └─ %s\n' "$reason"
  SKIP_COUNT=$((SKIP_COUNT + 1))
}

# ---------------------------------------------------------------------------
# Individual checks
# ---------------------------------------------------------------------------

# A-2  No mock_all_auths in integration-test crate
check_no_mock_all_auths() {
  run_check \
    "auth/no-mock-all-auths" \
    "integration-tests must not use mock_all_auths()" \
    bash scripts/check-no-mock-all-auths.sh
}

# A-1  auth_matrix.rs file exists (CI compiles and runs it; we confirm source is present)
check_auth_matrix_source() {
  run_check \
    "auth/matrix-source-exists" \
    "contracts/integration-tests/tests/auth_matrix.rs present" \
    test -f contracts/integration-tests/tests/auth_matrix.rs
}

# C-4  Interface manifests for all four contracts
check_interface_manifests() {
  local contracts=(market-core treasury timelock reasoning-registry)
  for c in "${contracts[@]}"; do
    run_check \
      "manifest/${c}" \
      "packages/bindings/${c}/interface.json present" \
      test -f "packages/bindings/${c}/interface.json"
  done
}

# D-1  WASM determinism (skipped when WASM artifacts are not yet built)
check_wasm_determinism() {
  local wasm_dir="target/wasm32v1-none/release"
  local any_wasm=0
  for f in market_core resolver treasury reasoning_registry; do
    [ -f "$wasm_dir/$f.wasm" ] && { any_wasm=1; break; }
  done

  if [ "$any_wasm" -eq 0 ]; then
    skip_check \
      "wasm/determinism" \
      "WASM artifacts are bit-for-bit reproducible" \
      "no built WASMs found in $wasm_dir — run 'stellar contract build' first"
    return
  fi

  run_check \
    "wasm/determinism" \
    "WASM artifacts are bit-for-bit reproducible" \
    bash scripts/check-wasm-determinism.sh
}

# D-4  SHA-256 hash manifest in artifacts/
check_wasm_sha256_manifest() {
  run_check \
    "wasm/sha256-manifest" \
    "artifacts/SHA256SUMS present" \
    test -f artifacts/SHA256SUMS
}

# D-2  Vendored WASM pins (.sha256 files) committed alongside vendored WASMs
check_vendored_wasm_pins() {
  local pins=(
    contracts/resolver/market_core.wasm.sha256
    contracts/treasury/market_core.wasm.sha256
    contracts/resolver/reasoning_registry.wasm.sha256
  )
  for pin in "${pins[@]}"; do
    run_check \
      "wasm/pin-$(basename "$(dirname "$pin")")-$(basename "$pin" .sha256)" \
      "${pin} SHA-256 pin present" \
      test -f "$pin"
  done
}

# E-1  Formal TLA+ model check (skipped when Java is not available)
check_formal() {
  if ! command -v java >/dev/null 2>&1; then
    skip_check \
      "formal/tlc" \
      "TLA+ model checks pass (all 10 configs)" \
      "java not found — install a JRE 11+ to run TLC"
    return
  fi
  if [ ! -f docs/formal/resolver.tla ]; then
    skip_check \
      "formal/tlc" \
      "TLA+ model checks pass (all 10 configs)" \
      "docs/formal/resolver.tla not found"
    return
  fi

  run_check \
    "formal/tlc" \
    "TLA+ model checks pass (all 10 configs)" \
    bash scripts/formal.sh
}

# C  CHANGELOG.md exists (release notes required)
check_changelog() {
  run_check \
    "release/changelog" \
    "CHANGELOG.md present" \
    test -f CHANGELOG.md
}

# Release checklist: no unchecked items ([ ]) left in RELEASE_CHECKLIST.md.
# This mirrors what ci.yml's release-gate job checks so the two stay in sync.
check_checklist_complete() {
  if [ ! -f RELEASE_CHECKLIST.md ]; then
    run_check \
      "release/checklist-exists" \
      "RELEASE_CHECKLIST.md present" \
      test -f RELEASE_CHECKLIST.md
    return
  fi

  # Count unchecked items.
  local unchecked
  unchecked=$(grep -c '^- \[ \]' RELEASE_CHECKLIST.md 2>/dev/null || true)

  if [ "$unchecked" -eq 0 ]; then
    run_check \
      "release/checklist-complete" \
      "RELEASE_CHECKLIST.md has no unchecked items" \
      true
  else
    # Feed the failure through run_check so it appears in the FAIL tally.
    run_check \
      "release/checklist-complete" \
      "RELEASE_CHECKLIST.md has no unchecked items" \
      bash -c "echo 'RELEASE_CHECKLIST.md still has ${unchecked} unchecked item(s).' >&2; exit 1"
  fi
}

# H / G  Coverage threshold file exists (proves test suite was instrumented)
check_coverage_thresholds() {
  run_check \
    "coverage/thresholds" \
    "coverage/thresholds.json present" \
    test -f coverage/thresholds.json
}

# G-6  Incident runbook exists and contains required sections
check_incident_runbook() {
  if [ ! -f docs/INCIDENT_RECOVERY_RUNBOOK.md ]; then
    run_check \
      "runbook/exists" \
      "docs/INCIDENT_RECOVERY_RUNBOOK.md present" \
      test -f docs/INCIDENT_RECOVERY_RUNBOOK.md
    return
  fi

  run_check \
    "runbook/exists" \
    "docs/INCIDENT_RECOVERY_RUNBOOK.md present" \
    test -f docs/INCIDENT_RECOVERY_RUNBOOK.md

  # Verify required sections (mirrors ci.yml runbook-check step exactly).
  local sections=(
    "Containment"
    "key compromise"
    "Pausing"
    "reconciliation"
    "State corruption"
    "resumption"
    "Prerequisites"
    "Validation"
  )
  for section in "${sections[@]}"; do
    run_check \
      "runbook/section-$(echo "$section" | tr ' ' '-' | tr '[:upper:]' '[:lower:]')" \
      "runbook section: ${section}" \
      grep -qi "$section" docs/INCIDENT_RECOVERY_RUNBOOK.md
  done
}

# Deployment manifest exists (required by deployment-drift job)
check_deployment_manifest() {
  run_check \
    "deploy/testnet-manifest" \
    "deployments/testnet.json present" \
    test -f deployments/testnet.json
}

# Cargo.lock is committed (reproducible builds)
check_cargo_lock() {
  run_check \
    "build/cargo-lock" \
    "Cargo.lock committed" \
    test -f Cargo.lock
}

# rust-toolchain.toml pins the build toolchain
check_rust_toolchain() {
  run_check \
    "build/rust-toolchain" \
    "rust-toolchain.toml present (pinned toolchain)" \
    test -f rust-toolchain.toml
}

# ---------------------------------------------------------------------------
# Main sequence
# ---------------------------------------------------------------------------

printf '\n%s%sOracleDesk-Stellar release gate%s\n' "$BOLD" "$CYAN" "$RESET"
if [ "$DRY_RUN" -eq 1 ]; then
  printf '%s(dry-run: listing checks only)%s\n' "$YELLOW" "$RESET"
fi
printf 'repo: %s\n\n' "$REPO_ROOT"

printf '%sBuild reproducibility%s\n' "$BOLD" "$RESET"
check_cargo_lock
check_rust_toolchain

printf '\n%sAuth matrix & role boundaries%s\n' "$BOLD" "$RESET"
check_auth_matrix_source
check_no_mock_all_auths

printf '\n%sInterface manifests%s\n' "$BOLD" "$RESET"
check_interface_manifests

printf '\n%sVendored WASM%s\n' "$BOLD" "$RESET"
check_vendored_wasm_pins
check_wasm_sha256_manifest
check_wasm_determinism

printf '\n%sFormal checks%s\n' "$BOLD" "$RESET"
check_formal

printf '\n%sTestnet & recovery%s\n' "$BOLD" "$RESET"
check_deployment_manifest
check_incident_runbook

printf '\n%sCoverage & release artefacts%s\n' "$BOLD" "$RESET"
check_coverage_thresholds
check_changelog

printf '\n%sRelease checklist%s\n' "$BOLD" "$RESET"
check_checklist_complete

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
printf '\n%s─────────────────────────────────────────────────────%s\n' "$BOLD" "$RESET"
TOTAL=$((PASS_COUNT + FAIL_COUNT + SKIP_COUNT))

if [ "$DRY_RUN" -eq 1 ]; then
  printf '%sDRY RUN complete%s — %d checks listed (%d would be skipped)\n' \
    "$YELLOW" "$RESET" "$TOTAL" "$SKIP_COUNT"
  exit 0
fi

if [ "$FAIL_COUNT" -eq 0 ]; then
  printf '%s%sRELEASE GATE: PASS%s  (%d passed, %d skipped)\n' \
    "$BOLD" "$GREEN" "$RESET" "$PASS_COUNT" "$SKIP_COUNT"
  exit 0
else
  printf '%s%sRELEASE GATE: FAIL (%d check%s failed)%s  (%d passed, %d skipped)\n' \
    "$BOLD" "$RED" "$FAIL_COUNT" \
    "$( [ "$FAIL_COUNT" -eq 1 ] && echo '' || echo 's')" \
    "$RESET" "$PASS_COUNT" "$SKIP_COUNT"
  exit 1
fi
