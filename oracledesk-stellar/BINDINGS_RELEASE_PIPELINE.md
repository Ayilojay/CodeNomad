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

## Package versioning and coordinated release flow

### Versioned surfaces

Four surfaces are versioned and released together. A release is a single
coordinated unit: the contract WASM, its generated bindings, the API schema,
and the published artifacts must all describe the same source revision.

| Surface | Version source | Artifact |
| ------- | -------------- | -------- |
| Contract | `Cargo.toml` `version` per contract crate | `*.wasm` + `interface.json` |
| Generated bindings | `@oracledesk/bindings-<pkg>` `package.json` `version` | npm tarball (`dist`, `src`, `interface.json`) |
| API schema | `oracledesk-stellar/api/schema.json` `version` | schema JSON |
| Release artifacts | release manifest (`release-manifest.json`) | WASM, bindings tarballs, schema, checksums |

### Compatibility rules

- **Contract ↔ bindings**: bindings are generated from the contract's
  `interface.json` at the same source revision. A bindings package MUST NOT be
  published unless its `interface.json` matches the built WASM (see checklist
  row 3).
- **Contract ↔ API schema**: the API schema version tracks the contract minor
  version. A contract major bump requires an API schema major bump in the same
  release.
- **Bindings ↔ API schema**: bindings and schema are consumed together by the
  SDK; they share the release manifest `sourceCommit` and must be bumped in the
  same release PR.
- **Pre-1.0 convention**: for `0.x` packages, a breaking change maps to a
  **minor** bump (semver 0.x convention); non-breaking additions map to patch.
- **Post-1.0 convention**: breaking changes map to **major**, additions to
  **minor**, fixes to **patch**.

### Breaking-change gate (exact rule)

A change is **breaking** — and therefore requires the corresponding bump on
*every* dependent surface in the same release — when any of the following is
true in the `interface.json` diff:

1. A function is removed.
2. A function's inputs or outputs change (name, type, or order).
3. A struct field is removed or its type changes.
4. An enum case is removed or its discriminant changes.
5. An error variant is removed or its numeric value changes.
6. An event's fields change.

`scripts/bindings-semver.ts` classifies the diff and emits a changeset. The
release job **fails** if the classified bump is not reflected in the version of
the contract, the generated bindings package, and the API schema. A release
that omits a required dependent package bump is blocked — there is no override.

### Changelog and interface checks

- Every release PR must include a changeset entry for each changed surface.
- CI runs `bindings-semver` against the last published `interface.json` and the
  freshly built WASM; a non-empty diff without a matching changeset fails the
  job.
- The committed `interface.json` must match the built WASM byte-for-byte after
  regeneration; drift fails the job.

### Reproducible, verifiable outputs

Release artifacts are reproducible from the tagged source revision and the
pinned toolchain:

- The release manifest records `sourceCommit`, the pinned toolchain versions
  (Rust, Node.js, Stellar CLI), and the SHA-256 of every artifact.
- `sha256sum` of a clean rebuild from the tagged commit must match the manifest
  checksums; any mismatch fails the release job.
- A **clean release rehearsal** runs the full pipeline in dry-run mode from a
  fresh checkout and must produce identical checksums before a real release is
  allowed.

### Rollback and forward-recovery boundaries

- **Rollback**: a published bindings package or schema can be deprecated but
  not unpublished; consumers pin the previous version. Contract WASM rollback is
  only possible before the contract is upgraded on-chain.
- **Forward recovery**: once a contract upgrade is live, recovery is forward
  only — publish a corrected release with a higher version and a migration
  note. Never re-tag or re-publish an existing version.
- **Boundary**: the release manifest `sourceCommit` is the single source of
  truth for what was shipped; any artifact whose checksum does not match the
  manifest is treated as invalid and must be re-released, not patched in place.

### No publish on failed validation

Release automation publishes only after every validation job (toolchain
matrix, interface/changelog checks, checksum verification, and the review
checklist gate below) has passed. A failed validation leaves the release
untagged and unpublished; the operator sees the failing job and must fix and
re-run.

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
