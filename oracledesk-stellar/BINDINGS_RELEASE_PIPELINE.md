# Bindings Release Pipeline

This document describes how generated bindings and WASM artifacts are produced,
verified, and released for the OracleDesk Stellar contracts.

## Supported toolchains

The pipeline is validated against a matrix of toolchain versions. The
**minimum** column is the oldest version we support; the **pinned** column is
the version used for release artifacts and determinism checks.

| Tool          | Minimum supported | Pinned CI / release |
| ------------- | ----------------- | ------------------- |
| Rust          | 1.74.0            | 1.79.0              |
| Node.js       | 18.18.0           | 20.11.0             |
| Stellar CLI   | 21.0.0            | 21.1.0              |

Any combination outside these ranges is **unsupported**. The CI matrix job
(`bindings-toolchain-matrix`) runs the focused build/test suite for each
supported combination and fails loudly on unsupported combinations — there is
no silent fallback to a different toolchain.

## CI matrix

The `bindings-toolchain-matrix` workflow job runs the following combinations:

- **minimum**: Rust 1.74.0, Node 18.18.0, Stellar CLI 21.0.0
- **pinned**: Rust 1.79.0, Node 20.11.0, Stellar CLI 21.1.0

## Verifiable release bundle

Every release publishes a **verifiable bundle** alongside the WASM and
bindings artifacts. The bundle is what consumers download and verify; it is
produced deterministically from the tagged source commit so that a clean
checkout reproduces it byte-for-byte.

### Bundle contents

For each release artifact (WASM and generated bindings) the bundle contains:

| File | Purpose |
| ---- | ------- |
| `<artifact>.wasm` / `<pkg>-bindings.tgz` | The release artifact itself. |
| `SHA256SUMS` | SHA-256 checksum for every artifact in the bundle. |
| `interface.json` | Interface manifest for the package (functions, structs, enums, errors, events). |
| `build-metadata.json` | Source revision, toolchain versions, and build flags used to produce the artifact. |

`build-metadata.json` records at minimum:

```json
{
  "sourceCommit": "<git rev-parse HEAD>",
  "sourceTree": "<git rev-parse HEAD^{tree}>",
  "rustVersion": "1.79.0",
  "nodeVersion": "20.11.0",
  "stellarCliVersion": "21.1.0",
  "buildFlags": ["--locked", "--release"],
  "artifacts": [
    { "path": "<artifact>.wasm", "sha256": "<hex>" },
    { "path": "<pkg>-bindings.tgz", "sha256": "<hex>" }
  ]
}
```

### Generating the bundle

Run from a clean checkout of the tagged commit with the pinned toolchain:

```bash
# 1. Build WASM and bindings deterministically
git checkout <tag>
cargo build --locked --release --target wasm32-unknown-unknown
npm ci --prefix oracledesk-stellar
npm run --prefix oracledesk-stellar build:bindings

# 2. Emit interface manifests and build metadata
npm run --prefix oracledesk-stellar emit:interface-manifest
npm run --prefix oracledesk-stellar emit:build-metadata

# 3. Generate checksums for every artifact
cd dist/release-bundle
sha256sum *.wasm *.tgz interface.json build-metadata.json > SHA256SUMS
```

### Verifying a downloaded bundle

Consumers verify a downloaded bundle against the reproducible build output:

```bash
# 1. Verify checksums match the published SHA256SUMS
sha256sum -c SHA256SUMS

# 2. Confirm the bundle was built from the expected source revision
jq -e '.sourceCommit == "<expected-commit>"' build-metadata.json

# 3. Confirm the interface manifest matches the built WASM
npm run --prefix oracledesk-stellar verify:interface-manifest -- \
  --manifest interface.json --wasm <artifact>.wasm

# 4. Rebuild from the tagged source and compare checksums
#    (reproducible build output must be byte-identical)
```

### Failure conditions

The verification check is expected to **fail** for each of the following
conditions, and CI asserts these negative cases:

- **Stale**: `SHA256SUMS` does not match the artifact bytes (e.g. an artifact
  was rebuilt or replaced after checksums were generated).
- **Incompatible**: `interface.json` does not match the built WASM (e.g. a
  function signature changed without regenerating the manifest), or
  `build-metadata.json` records a toolchain outside the supported matrix.
- **Insecure**: `build-metadata.json` is missing `sourceCommit`, or the
  recorded `sourceCommit` does not match the tagged commit the bundle claims
  to represent.

A clean checkout with the pinned toolchain must pass all checks; any of the
conditions above must fail loudly with a message naming the offending file.

### Workflow permissions and scoping

The release-bundle job runs with least-privileged permissions:

- `contents: read` for checkout and `git rev-parse` metadata.
- `actions: read` to fetch build artifacts from prior jobs.
- No write permissions are granted to the bundle-generation job; publishing is
  a separate job that only receives the verified bundle.

Credentials are never printed to logs. The job is scoped to relevant path
changes (`oracledesk-stellar/**`, `Cargo.lock`, `package-lock.json`) so
unrelated changes do not trigger expensive bundle builds.

## Independent review checklist (release gate)

Every contract release must be accompanied by a completed copy of the
checklist below. The checklist is the **release gate**: a release tag MUST NOT
be created until every item is checked and its evidence is linked. Any
unchecked item, or any item whose evidence cannot be reproduced from CI
artifacts, **blocks tagging**. There is no override path — a missing item is a
hard stop, not a warning.

Copy this template into the release PR description and fill in each evidence
cell with a link to the CI artifact, commit, or command output that proves the
item.

| # | Area | What to verify | Required evidence | Blocks tag |
| - | ---- | -------------- | ----------------- | ---------- |
| 1 | Auth matrix | Every entry point's authorization (who may call, required signers, admin/role checks) matches the documented auth matrix; no new privileged path is unguarded. | Link to auth-matrix test run + diff of the matrix if changed. | Yes |
| 2 | Budget deltas | CPU/memory instruction budgets for each entry point are within the agreed thresholds; any increase is justified and recorded. | Link to budget report artifact with before/after deltas. | Yes |
| 3 | Interface manifests | `interface.json` for each package is regenerated, committed, and matches the built WASM; semver classification is correct. | Link to `bindings-semver` output + committed `interface.json` diff. | Yes |
| 4 | Vendored WASM | Any vendored/checked-in WASM is byte-identical to a reproducible build from the tagged source commit; SHA-256 recorded. | Link to build artifact + `sha256sum` comparison. | Yes |
| 5 | Formal checks | All formal/spec checks (invariants, property tests, fuzzing) pass on the release commit. | Link to formal-check CI job. | Yes |
| 6 | Migration compatibility | Storage layout and interface changes are backward compatible, or a migration is included and tested. | Link to migration test run or explicit "no migration needed" justification. | Yes |
| 7 | Testnet verification | The release candidate is deployed to testnet and the smoke-test suite passes against it. | Link to testnet deploy log + smoke-test results. | Yes |

### Gate semantics (operator-visible behavior)

- The release workflow reads the checklist from the release PR and **fails the
  release job** if any row is unchecked or its evidence link is missing.
- A failed gate leaves the release **untagged**; the operator sees a job failure
  naming the missing rows. Re-running after supplying evidence is the only way
  forward.
- Tagging is performed only by the release job after the gate passes; manual
  tagging that bypasses the gate is out of policy and must be reverted.

### Reproducible verification (dry-run release + CI artifacts)

To validate the checklist itself against a dry-run release:

1. Open a dry-run release PR using the checklist template above.
2. Trigger the release workflow in dry-run mode (no tag push). Confirm the job
   **fails** while any row is unchecked, and that the failure message names the
   missing rows.
3. Fill in each evidence cell with links to the corresponding CI artifacts
   (auth-matrix, budget report, interface manifest diff, WASM SHA-256, formal
   checks, migration tests, testnet smoke tests).
4. Re-run the workflow and confirm it **passes** and would tag.
5. Record the dry-run PR link and both job runs (fail then pass) as the
   verification evidence for the checklist change itself.

This procedure is the documented, reproducible coverage for the release gate;
it can be re-run for any release to confirm the gate still blocks on missing
evidence.

```bash
# After the bindings generation and before the jq .name/.version step:
# Merge in fixed metadata
tmp=$(mktemp)
jq --arg name "@oracledesk/bindings-$pkg_name" \
   --arg v "$old_version" \
   --arg repo "https://github.com/OracleDesk/OracleDesk-SmartContract" \
   --arg lic "Apache-2.0" \
   '. + {
     name: $name,
     version: $v,
     description: "TypeScript bindings for OracleDesk \($name) Stellar contract",
     license: $lic,
     repository: {
       type: "git",
       url: $repo,
       directory: "oracledesk-stellar/packages/bindings/\($name)"
     },
     files: ["dist", "src", "README.md", "interface.json"],
     publishConfig: {
       access: "public",
       provenance: true
     },
     keywords: ["stellar", "soroban", "oracledesk", "smart-contract", "bindings"],
     oracledesk: {
       wasmSha256: "",
       sourceCommit: ""
     }
   }' "$OUT_DIR/$pkg_name/package.json" > "$tmp"
mv "$tmp" "$OUT_DIR/$pkg_name/package.json"
```

### 2. Semantic Version Diff Tool

**File:** `oracledesk-stellar/scripts/bindings-semver.ts` (new)

```typescript
#!/usr/bin/env tsx
/**
 * Classifies contract interface changes as major, minor, or patch according to
 * semver rules. Reads interface.json from the last published package and the
 * freshly built wasm, then outputs a changeset file if the diff is non-empty.
 *
 * For pre-1.0 packages, major changes map to minor (semver 0.x convention).
 *
 * Usage:
 *   tsx scripts/bindings-semver.ts <package-name>
 *   # Outputs .changeset/<hash>.md if interface changed
 */

import { readFileSync } from 'fs';
import { writeFileSync, mkdirSync } from 'fs';
import { execSync } from 'child_process';
import { createHash } from 'crypto';

interface ContractSpec {
  functions: Array<{ name: string; inputs: any[]; outputs: any[] }>;
  structs: Array<{ name: string; fields: any[] }>;
  enums: Array<{ name: string; cases: any[] }>;
  errors: Array<{ name: string; value: number }>;
  events: Array<{ name: string; fields: any[] }>;
}

type BumpType = 'major' | 'minor' | 'patch' | null;

function loadInterface(path: string): ContractSpec {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

function classifyDiff(oldSpec: ContractSpec, newSpec: ContractSpec, currentVersion: string): { bump: BumpType; changes: string[] } {
  const changes: string[] = [];
  let bump: BumpType = null;

  // Check functions
  const oldFuncs = new Map(oldSpec.functions.map(f => [f.name, f]));
  const newFuncs = new Map(newSpec.functions.map(f => [f.name, f]));

  // Removed functions = major
  for (const [name, _] of oldFuncs) {
    if (!newFuncs.has(name)) {
      changes.push(`Removed function: ${name}`);
      bump = 'major';
    }
  }

  // Changed function signatures = major
  for (const [name, newFunc] of newFuncs) {
    const oldFunc = oldFuncs.get(name);
    if (oldFunc && JSON.stringify(oldFunc) !== JSON.stringify(newFunc)) {
      changes.push(`Changed function signature: ${name}`);
      bump = 'major';
    }
  }

  // New functions = minor
  for (const [name, _] of newFuncs) {
    if (!oldFuncs.has(name)) {
      changes.push(`Added function: ${name}`);
      if (!bump || bump === 'patch') 

/* … truncated 3701 chars — edit only what you need near the top … */
