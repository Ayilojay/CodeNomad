# Cross-contract authorization matrix

`contracts/integration-tests` is a test-only crate that imports the **shipping
wasm** for `market-core`, `resolver`, `treasury` and `reasoning-registry`
(`contractimport!` from `contracts/integration-tests/wasm/`) and wires them the
same way the deploy scripts do. The wasm copies are refreshed by `make build`.

```bash
make auth-matrix
# or
cargo test -p integration-tests --test auth_matrix
```

## Why wasm, not Rust symbols

`contractimport!` gives the test the exact exported interface and bytecode that
ships. A refactor that changes an argument order, an auth check or a nested
sub-invocation changes the wasm and therefore fails here, instead of passing
against a linked Rust copy that production never runs.

## What every test asserts

Each positive test:

1. clears all auth state (`env.set_auths(&[])`);
2. installs **only** the exact `MockAuth` tree it expects, including nested
   token `transfer` invocations where the contract performs one;
3. calls the entrypoint;
4. compares `env.auths()` with that exact tree — no "some auth happened"
   shortcuts, and no blanket `mock_all_auths()`.

Negative tests install a *wrong* signer (or no signer), call the same
entrypoint with `try_*`, and assert it fails. The matrix also includes
role-separation cases (resolver admin vs market-core admin vs treasury admin),
successor-admin acceptance, and permissionless calls that must record **no**
signer auth.

`every_entrypoint_has_a_matrix_row` parses each wasm's `contractspecv0`
section with `wasmparser`/`stellar-xdr` and fails if an exported entrypoint is
missing from the matrix's positive-row table.

`scripts/check-no-mock-all-auths.sh` (run by `make lint` and `make
auth-matrix`) fails the build if `mock_all_auths` ever appears in this crate.

## Generated privileged-call matrix

Hand-maintained rows drift when an entrypoint is added or a privileged role
changes. The `auth_matrix` test therefore also emits a **generated** matrix
artifact and checks it against a reviewed classification manifest.

### How the matrix is derived

1. `wasmparser` walks each shipped wasm in `contracts/integration-tests/wasm/`
   and reads the `contractspecv0` section, yielding every exported entrypoint
   name and its argument/return types. This is the same interface the network
   enforces — not a Rust symbol list.
2. Each entrypoint is joined with the classification manifest
   (`contracts/integration-tests/auth-matrix.manifest.json`) and with the
   positive/negative rows actually exercised in `tests/auth_matrix.rs`.
3. The result is written to
   `target/auth-matrix/privileged-call-matrix.json` (and printed as a Markdown
   table when `AUTH_MATRIX_PRINT=1`). The artifact records, per contract and
   entrypoint: the exported signature, the classification
   (`privileged` / `permissionless` / `self-auth`), the required role, the
   positive row id, and the negative row ids.

The artifact is deterministic: entries are sorted by contract then entrypoint
name, and no timestamps or absolute paths are embedded, so CI can diff it
between commits.

### The classification manifest

`contracts/integration-tests/auth-matrix.manifest.json` is the reviewed source
of truth for *intent*. Each entry looks like:

```json
{
  "contract": "market-core",
  "entrypoint": "set_fee_bps",
  "classification": "privileged",
  "role": "admin",
  "positive": "market_core_admin_setters",
  "negative": ["market_core_wrong_admin"]
}
```

* `classification` is one of `privileged` (requires a signer/role),
  `permissionless` (must record **no** signer auth) or `self-auth` (the
  contract authorizes itself, e.g. treasury → market-core).
* `role` names the privileged role for `privileged` rows and is omitted
  otherwise.
* `positive` / `negative` reference test function names in
  `tests/auth_matrix.rs`; the generator verifies those tests exist and that
  the negative list is non-empty for every `privileged` row.

### Classifying a newly added method

When a contract gains an entrypoint, `cargo test -p integration-tests --test
auth_matrix` fails with an `unclassified entrypoint` error naming the contract
and method. To resolve it:

1. add the entry to `auth-matrix.manifest.json` with its classification and
   role;
2. add the positive row to `MATRIX` or `PERMISSIONLESS` in
   `tests/auth_matrix.rs` and a targeted test asserting the exact
   `env.auths()` tree;
3. add at least one negative case for a `privileged` row;
4. re-run `make auth-matrix` and commit the manifest together with the tests.

### Failing on unreviewed privilege changes

The test compares the freshly generated matrix with the committed artifact
snapshot (`contracts/integration-tests/auth-matrix.snapshot.json`). Any of the
following fails CI:

* an exported entrypoint missing from the manifest;
* a manifest entry whose `classification` or `role` differs from the snapshot
  (an unreviewed privilege change);
* a manifest entry referencing a test that does not exist, or a `privileged`
  row with no negative case;
* a `permissionless` row whose test records signer auth.

To accept an intentional change, regenerate the snapshot with `make
auth-matrix-update` and include the diff in the pull request so reviewers see
exactly which entrypoints changed privilege.

### Migration and rollout notes

* Existing rows are migrated by generating the manifest from the current
  `MATRIX`/`PERMISSIONLESS` tables once; the generated snapshot is committed
  in the same change so the first CI run is green.
* No contract state, storage layout or public interface changes: the manifest
  and snapshot are test-only artifacts under `contracts/integration-tests/`.
* Deploy scripts and the wasm copies are untouched; `make build` still
  refreshes the wasm and the matrix is regenerated from it.
* If a contract is temporarily removed from the wasm set, its manifest entries
  must be removed in the same commit — stale manifest rows fail the generator
  rather than being silently ignored.
=======

## Nested authorization: what `env.auths()` does and does not show

Soroban's `env.auths()` only reports **signer** authorization entries
(addresses backed by signatures or explicit mocks). Two real nested cases
therefore look different:

* **market-core buy/create** pulls collateral with
  `token.transfer(trader → market-core)`, so the matrix mocks and asserts the
  signer entry plus the nested token invocation.
* **treasury.agent_buy** pulls collateral from the treasury itself. The
  treasury is the direct caller of market-core, so its self-authorization
  covers the token transfer; `env.auths()` records only the agent entry. The
  test asserts that exact tree, and a separate negative test proves that
  removing the agent fails even though the contract self-auth still exists.
* **resolver → market-core** resolution is a contract-to-contract call. The
  resolver's admin signs the resolver entrypoint; market-core sees the
  resolver address as the caller (`require_resolver`), not the admin. The
  guardian-void test exercises the nested call end-to-end and a negative test
  proves a non-admin cannot trigger it.

## Coverage table

| Contract | Positive rows | Notable negative / role cases |
| --- | --- | --- |
| market-core | admin setters, create, buy, sell, resolve/void via resolver, redeem, claim remainder/fees, sweep, position/LP transfers | wrong admin, creator-only claim, wrong signer on buy/sell |
| resolver | admin actions, spec registration, attest, finalize, price resolution, guardian void | non-admin admin actions, non-signer attest, wrong signer |
| treasury | admin actions, deposit/withdraw, agent create/buy/sell, settle, redeem, claim, fee collection | wrong admin, non-agent trade, agent-role separation |
| reasoning-registry | admin actions, register/unregister agent, publish trace, consumer path | non-agent publish, wrong admin |

## Adding an entrypoint

1. add the positive row to `MATRIX` or `PERMISSIONLESS` in
   `tests/auth_matrix.rs`;
2. add a targeted test with the exact signer/sub-invocation tree;
3. add at least one negative case if the entrypoint has an auth gate;
4. run `make auth-matrix`. The spec-coverage test lists any missing rows.

## Scope

This matrix verifies **authorization**, not business logic, math, or
cross-chain/off-chain behaviour. Math is covered by unit tests, the Python
model and the Kani harnesses; state-machine sequences are covered by
`tests/system_model.rs`; a real quickstart network is covered by
`scripts/e2e-local.sh`.
