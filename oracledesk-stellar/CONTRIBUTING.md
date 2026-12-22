# Contributing to OracleDesk (Stellar)

Thanks for considering contributing. This is a testnet-only, unaudited,
pre-alpha project — see `docs/STATUS.md` for exactly what works today.

## Dev setup

```bash
git clone <this repo>
cd oracledesk-stellar
make doctor  # read-only environment check (see below)
make setup   # npm install in x402/, agents/, packages/bindings/*
make build   # cargo build + stellar contract build
make test    # cargo test + model/fpmm_model.py + x402 tests
```

You'll need Rust (stable, with the `wasm32v1-none` target —
`rust-toolchain.toml` handles this via `rustup`), the
[Stellar CLI](https://developers.stellar.org/docs/tools/cli) v27+, Node 22+,
Python 3.10+, and `jq`.

### One-command environment check

Before building or testing, run the read-only diagnostic:

```bash
make doctor
```

It reports the version of every required tool (`rustc`, `cargo`, `rustup`,
`stellar`, `node`, `npm`, `python3`, `jq`), whether the `wasm32v1-none` target
is installed, and whether the network-independent prerequisites are present
(`rust-toolchain.toml`, `Cargo.toml`, `model/fpmm_model.py`, `x402/package.json`,
`agents/package.json`). It exits non-zero if anything required is missing.

`make doctor` is strictly read-only: it never installs tools, never writes
files, and never changes machine state. If it reports a missing component,
install it yourself (e.g. `rustup target add wasm32v1-none`, or install the
Stellar CLI from the link above) and re-run `make doctor` until it passes.

### Clean-checkout walkthrough

```bash
git clone <this repo> && cd oracledesk-stellar
make doctor   # confirm tools + prerequisites; fix anything it flags
make setup    # install JS deps
make build    # build contracts + refresh vendored wasm pins
make test     # run the test suites
```

No step above requires localnet or testnet access. Anything that does — e.g.
deploying contracts or running the admin rotation runbook below — is called
out explicitly and should be exercised on localnet or with deterministic
fixtures before touching testnet.

## Branch and commit conventions

- Branch names: `feat/...`, `fix/...`, `docs/...`, `chore/...`.
- Commits: [Conventional Commits](https://www.conventionalcommits.org/) —
  `feat:`, `fix:`, `test:`, `docs:`, `chore:`, `refactor:`. Keep them small
  and scoped to one logical change.
- No force-pushes to shared branches.

## Running the test suites

```bash
cargo test --workspace                          # all 4 contracts
cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings
python3 model/fpmm_model.py                      # FPMM math property tests
cd x402 && npm test                              # x402 trace API
make formal                                      # TLC model check (needs Java)
cd agents && npm test                            # FPMM (BigInt), trace, strategy, adapter
```

Contract changes need:

- A test for every new state transition.
- A non-mocked-auth test proving the wrong caller is rejected, for every
  privileged function (see `wrong_caller_cannot_*` tests across
  `contracts/*/src/lib.rs` for the pattern — `env.set_auths(&[])` plus
  `mock_auths` for a specific *other* address, not `mock_all_auths`, which
  would hide a missing `require_auth`).
- If the change touches `market-core` or `reasoning-registry`, refresh the
  vendored copies and their committed `.sha256` pins with
  `./scripts/sync-vendored-wasm.sh` (or just `make build`, which does it in
  the right order) before those crates will see the change. A stale copy is a
  **compile error** now: each dependent crate's `build.rs` verifies the
  vendored bytes against `<name>.wasm.sha256`, so you can no longer silently
  build against an old interface. `make verify-wasm` proves the build is
  reproducible and the pins match a clean build. See
  [docs/adr/0002-cross-contract-calls.md](docs/adr/0002-cross-contract-calls.md).

## Coverage

```bash
cargo install --locked cargo-llvm-cov --version 0.9.1 && rustup component add llvm-tools-preview
make setup && make coverage     # coverage/lcov.info + coverage/html/index.html
make coverage-gate              # enforce coverage/thresholds.json
```

CI uploads the same report as the `coverage` artifact and fails a PR when a
package falls below its minimum in `coverage/thresholds.json` or drops more than
0.5 points against `develop`. If you add tests that raise a package well above
its minimum, raise the minimum in the same PR. See [coverage/README.md](coverage/README.md)
for what is measured, why market-core is registered both as wasm and natively in
the resolver and treasury tests (`MARKET_CORE_IMPL`, `both_modes!`), and how to
read the numbers. Node 20.19+ or 22.12+ is required (c8).

## Formal checks and exhaustive tests

`make formal` model-checks the resolution lifecycle ([docs/formal/](docs/formal/README.md)),
`python3 model/fpmm_bounds.py --quick` checks the FPMM economics claims
([docs/fpmm-economics.md](docs/fpmm-economics.md)), and
`cargo test -p integration-tests treasury_caps_exhaustive` searches the treasury's
spending caps ([architecture.md](docs/architecture.md#treasury-cap-guarantees);
about 2 minutes on 8 cores, `TREASURY_SEARCH_DEPTH=5` for a quick run).

## Code style

- Rust: `cargo fmt` (rustfmt defaults) and a clean `clippy -D warnings`.
- TypeScript: no linter is configured yet (see `docs/wave-issues/`) —
  follow the style already in the file you're editing.
- Doc comments explain *why*, not *what* — see the existing contract source
  for the level of comment density we're going for (sparse, but present at
every non-obvious invariant).

## Pull request checklist

- [ ] `make doctor` passes on a clean checkout.
- [ ] `cargo fmt --check` and `cargo clippy --workspace --all-targets -- -D
      warnings` both pass.
- [ ] `cargo test --workspace` passes.
- [ ] If you touched contract interfaces, bindings were regenerated
      (`make bindings`) and the diff is included.
- [ ] If you touched `market-core` or `reasoning-registry`, the vendored wasm
      copies and their `.sha256` pins were refreshed (`make build` /
      `./scripts/sync-vendored-wasm.sh`), and `make verify-wasm` passes.
- [ ] New behavior has a test; changed behavior's existing test was updated,
      not deleted.
- [ ] `docs/STATUS.md` updated if this changes what's verified/unverified.

## Admin rotation runbook (multisig / smart-account operators)

Admin transfer is a **two-step** flow: the current admin proposes a new admin
(`propose_admin`), and the proposed address must accept (`accept_admin`).
Until acceptance the current admin remains in control; a proposal can be
cancelled (`cancel_admin_transfer`) or expires. This runbook is the
least-privilege procedure for rotating admin on each contract and the
timelock. It applies to plain accounts, multisig (`G...` with multiple
signers) and smart-account (`C...`) addresses alike — the contract only ever
sees an `Address`, so the same commands work for all three.

### 0. Preconditions

- [ ] You have the **current** admin's signing authority (or enough signers to
      meet its threshold) and the **new** admin's signing authority.
- [ ] The new admin is a multisig/smart-account whose signer set and threshold
      you have verified (step 1). Never rotate to a single-key address for a
      production contract.
- [ ] You have recorded the current admin, the pending admin (if any) and the
      contract IDs you intend to touch.

### 1. Verify signers before proposing

For a multisig account, confirm the signer set and thresholds on-chain:

```bash
stellar account show --account <NEW_ADMIN_G_OR_C> --network testnet
# Inspect `signers`, `thresholds.low/med/high` and `master_weight`.
# A master_weight of 0 means the master key alone cannot sign — good.
```

For a smart account (`C...`), confirm the deployed wasm hash and its
configured signers match what you expect:

```bash
stellar contract info --id <NEW_ADMIN_C> --network testnet
stellar contract invoke --id <NEW_ADMIN_C> --network testnet -- \
  --help   # confirm the account exposes the expected auth entry points
```

Record the signer set and thresholds in the rotation ticket. If they do not
match the intended policy, **stop** — do not propose.

### 2. Inspect current state (pending-transfer monitoring)

Before proposing, check whether a transfer is already pending. A stale
pending admin is the most common cause of a "rotation that didn't take".

```bash
# Repeat for each contract and the timelock.
for ID in <MARKET_CORE_ID> <REASONING_REGISTRY_ID> <TREASURY_ID> <TIMELOCK_ID>; do
  echo "== $ID =="
  stellar contract invoke --id "$ID" --network testnet -- get_admin
  stellar contract invoke --id "$ID" --network testnet -- get_pending_admin
  stellar contract invoke --id "$ID" --network testnet -- get_admin_transfer_expiry
done
```

- `get_pending_admin` returning `None`/`null` means no transfer is in flight.
- A non-null pending admin that you did not propose is an **incident**: treat
  it as unauthorized, cancel it (step 5) and investigate before proceeding.
- Monitor this during the whole rotation window; a pending transfer that
  expires silently leaves the old admin in place.

### 3. Propose the new admin

From the **current** admin, propose the new admin on each contract and the
timelock. Do them one at a time and confirm each before moving on.

```bash
stellar contract invoke --id <CONTRACT_ID> --network testnet \
  --source <CURRENT_