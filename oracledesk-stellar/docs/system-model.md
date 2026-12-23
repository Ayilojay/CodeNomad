# Stateful system model

`cargo test -p integration-tests --test system_model` runs the
[capital reconciliation](#capital-reconciliation) model. The market-level trace
harness described first is behind `--features market-trace` and does **not build
today**: it uses `integration_tests::resolution_fixtures`, which was never
committed, and `model/system_model.py` has an unresolved merge conflict.

`model/system_model.py` is a dependency-free Python model of the OracleDesk
system at the resolution of one market. `contracts/integration-tests/tests/system_model/market_trace.rs`
runs random operation sequences against the real wasm contracts, records what
happened, replays the same trace through the model, and fails if the two
disagree.

The model deliberately imports `model/fpmm_model.py` for the pricing math
instead of keeping a second copy: the Python FPMM mirror is already pinned to
`contracts/market-core/src/math.rs` by worked examples and property tests.

## Running it

```bash
make model-test
# equivalent:
python3 model/system_model.py --selftest
cargo test -p integration-tests --test system_model --features market-trace
```

The Rust test suite does three things:

1. `committed_regressions_match` replays every `model/regressions/*.json`
   trace against wasm and Python. Traces also carry the exact snapshots the
   contracts produced, so a later contract change shows up as a diff.
2. `random_sequences_match_python_model` generates operation sequences with
   proptest. On a mismatch proptest shrinks the sequence and prints the
   minimal failing trace.
3. `model_selftest_runs` runs the Python conservation/ordering checks.

## Trace schema

Schema version: **1** (`model/trace-schema.json`). The top level is:

```json
{
  "schema_version": 1,
  "steps": [ { "op": "create", "time": 1000, "close_time": 2000, "yes_bps": 5000 } ],
  "snapshots": [ /* optional committed expectations */ ]
}
```

Operations:

| `op` | Fields | Effect |
| --- | --- | --- |
| `create` | `time`, `close_time`, `yes_bps` | Seeds the tracked market from the creator and registers a signer spec. |
| `buy` | `time`, `actor` (`creator`/`trader`), `outcome` (`yes`/`no`), `amount` | `market-core.buy`, including fee accrual and token movement. |
| `sell` | `time`, `actor`, `outcome`, `collateral_out` | `market-core.sell` for an exact collateral amount. |
| `treasury_buy` | `time`, `outcome`, `amount` | `treasury.agent_buy`: vault balance → market position, with the treasury's price/impact/cap checks. |
| `resolve` | `time`, `outcome` | Two signer attestations, then `resolver.finalize_signers` → `market-core.resolve`. |
| `redeem` | `time`, `actor` | Final-market position redemption. |
| `claim_remainder` | `time` | Creator claims the pool remainder (and pending LP fees). |
| `sweep_fees` | `time` | Anyone sweeps accrued protocol fees to the treasury. |
| `publish_trace` | `time` | Agent publishes a reasoning-registry trace. |
| `advance_time` | `time` | Moves the ledger clock; no contract call. |

The model snapshot is the comparison unit:

```json
{
  "market": {"reserve_yes": 0, "reserve_no": 0, "sets_minted": 0,
              "fees_accrued": 0, "lp_claimed": false, "status": "open"},
  "positions": {"creator": {"yes": 0, "no": 0}, "trader": {...}, "treasury": {...}},
  "balances": {"creator": 0, "trader": 0, "treasury": 0, "core": 0},
  "resolver_state": "SignersPending",
  "trace_count": 0,
  "market_trace_count": 0
}
```

All amounts are integer stroops (USDC has 7 decimals). `status` is one of
`open`, `resolved_yes`, `resolved_no`, `void`. Resolver states are the
contract enum names (`Unconfigured`, `SignersPending`, `Finalized`, ...).

## What the model covers, and what it does not

Covered exactly: market-core FPMM buys/sells, fee split (the integration world
routes 100% of fees to the protocol), settlement, treasury agent-buy balance
and position movement, treasury price-band/impact/market-cap checks, resolver
signer quorum → finalize → resolve, and registry trace counters.

Resolution *lifecycle* coverage is provided separately by the replay fixtures
in `model/resolution_fixtures/*.json` (see below): price, signer, hybrid,
invalid and void flows, plus the guardian/fallback path. These fixtures are
sanitized, deterministic event sequences captured from real contract events;
they are replayed through the model and through a decoder that must reconstruct
the same final state.

Out of scope on purpose: multi-market interactions, disputes/committees beyond
the guardian/fallback fixture, withdrawals/yield, storage TTL, and error
*codes*. The model predicts success/failure, not the numeric error; the auth
matrix pins the error paths that matter for authorization, and unit tests pin
the rest.

## Resolution lifecycle replay fixtures

Each fixture in `model/resolution_fixtures/` is a JSON document with:

```json
{
  "schema_version": 1,
  "name": "signer_quorum",
  "mode": "signer",
  "events": [ { "kind": "signer_attestation", "time": 1000, "signer": "s1", "outcome": "yes" }, ... ],
  "expected_final_state": { "resolver_state": "Finalized", "market_status": "resolved_yes" }
}
```

Events are ordered by `time` (ties broken by their position in the file) and
carry only sanitized identifiers (`s1`, `s2`, ...), never real keys or
addresses. Amounts and times are integers, so replay is byte-for-byte
deterministic.

| Fixture | Mode | Event sequence | Expected final state |
| --- | --- | --- | --- |
| `price_feed.json` | price | `price_updated` (feed within band) → `resolution_proposed` → `finalize_price` | `Finalized`, `resolved_yes` |
| `signer_quorum.json` | signer | `signer_attestation` × quorum (agreeing) → `finalize_signers` | `Finalized`, `resolved_yes` |
| `hybrid_feed.json` | hybrid | `price_updated` → `signer_attestation` × quorum → `finalize_hybrid` | `Finalized`, `resolved_no` |
| `invalid_outcome.json` | signer | `signer_attestation` × quorum for `invalid` → `finalize_signers` | `Finalized`, `void` |
| `void_flow.json` | price | `resolution_proposed` → `void_market` | `Voided`, `void` |
| `guardian_fallback.json` | signer | quorum missed → `guardian_override` → `finalize_signers` | `Finalized`, `resolved_yes` |

The decoder (`decode_resolution_events` in `tests/system_model/market_trace.rs`) folds the
event list into a final state and enforces three invariants:

- **Missing events**: a finalize/void event without the prerequisite
  attestations, price update, or guardian override is rejected with a
  `MissingEvent` error naming the absent kind.
- **Out-of-order events**: an event whose `time` precedes the previous event's
  `time`, or a finalize that arrives before its prerequisites, is rejected with
  an `OutOfOrder` error.
- **No partial state on rejection**: a rejected transition leaves the decoder's
  accumulated state exactly as it was before the offending event. A duplicate
  submission (for example a second `finalize_signers` after `Finalized`, or a
  repeated attestation from the same signer) and a competing transition (for
  example `void_market` after a finalize, or a price finalize after a signer
  finalize) are both rejected without mutating the resolver state, the market
  status, or any recorded outcome. The decoder checks this by snapshotting the
  state before each event and asserting equality after a rejection.

The test `resolution_fixtures_replay` asserts that the decoder's final state
equals `expected_final_state` and that the model, replayed over the same
events, agrees. Negative cases (a fixture with a dropped prerequisite, one
with swapped timestamps, a duplicate finalize, and a competing transition)
assert the decoder flags them and that the pre-rejection state is unchanged.

### Boundaries exercised

The fixtures are chosen to pin the resolution boundaries that matter to event
consumers:

- **Close-time**: events stamped before `close_time` are rejected; the
  `price_feed` and `signer_quorum` fixtures include a pre-close probe that
  must not advance state.
- **Oracle freshness/availability**: `price_feed` covers a fresh in-band feed;
  the stale-feed and unavailable-feed probes are rejected and leave the
  resolver in `SignersPending`.
- **Authorization**: attestations from an unregistered signer, and a
  `guardian_override` from a non-guardian, are rejected with no state change.
- **Duplicate submission**: repeated attestations from the same signer and a
  second finalize are rejected without changing the quorum count or state.
- **Competing transitions**: a void racing a finalize, and a price finalize
  racing a signer finalize, resolve to the first accepted transition only.

### Spec and event-version implications

- The fixtures are derived from the existing emitted event set; no new event
  kinds are introduced and no deployed contract interface changes.
- The decoder is test-only and lives in `tests/system_model/market_trace.rs`; it is not
  linked into any contract or shipped artifact.
- Because events are matched by `kind` and sanitized identifiers, a future
  event-version bump that renames or reorders fields must update the decoder
  and the fixtures together. The `schema_version` field on each fixture is the
  guard: a fixture with an unrecognized version is rejected rather than
  silently decoded.
- The resolution spec (quorum size, guardian identity, price band) is pinned
  per fixture in `expected_final_state`; changing the spec requires
  regenerating the affected fixtures from a real run rather than editing the
  expectations by hand.

### Compatibility guarantees

- The trace schema version stays **1**; resolution fixtures are a separate,
  additive document type and do not change `model/trace-schema.json`.
- Existing `model/regressions/*.json` traces still replay unchanged; the
  fixture replay is a new test, not a modification of existing ones.
- No deployed contract interface changes: fixtures are derived from the
  existing event set and the decoder is test-only.

### Adding a resolution fixture

1. capture the sanitized event sequence from a real run (replace keys/addresses
   with `s1`, `s2`, ...; keep integer times and amounts);
2. add `model/resolution_fixtures/<name>.json` with `schema_version: 1`, the
   `mode`, the ordered `events`, and the `expected_final_state` the contracts
   produced;
3. if the flow introduces a new event `kind`, extend the decoder in
   `tests/system_model/market_trace.rs` and add a negative case for its missing/out-of-order
   handling;
4. run `cargo test -p integration-tests --test system_model --features market-trace`.

## Adding an operation

1. add a variant to `Op` in `tests/system_model/market_trace.rs` and a generator arm;
2. add a `_op_<name>` method to `SystemModel` and include its effects in
   `snapshot()`;
3. run `make model-test`; if proptest finds a mismatch, shrink it and copy the
   minimal trace into `model/regressions/` with the snapshots the contracts
   produced;
4. update `model/trace-schema.json` if the wire shape changed.

## Capital reconciliation

`contracts/integration-tests/tests/system_model/capital/` is a reference model
of the treasury's two capital measures. They answer different questions and
must never be derived from each other:

| | Lifetime spend | Net exposure |
| --- | --- | --- |
| Question | How much was ever sent into this market? | How much is still in there? |
| Cap | `max_market` | `max_net_exposure` |
| Seed, buy | `+ amount` | `+ amount` |
| Sell, redemption, pool remainder, LP fee claim | unchanged | `- amount received`, floored at 0 |
| Position or LP role received | unchanged | unchanged |
| `migrate_market` | unchanged | released to 0; the successor gets no cost |
| `close_trade`, protocol fee sweep, deposit, withdrawal | unchanged | unchanged |

The model rebuilds both from contract events alone. The tests drive the
compiled treasury and market-core (the vendored wasm) and require the replay to
equal contract storage and token balances after every step.

### What moves a total

Only market-core cash records (`MarketCreated`, `Trade`, `Redeemed`,
`PoolRemainderClaimed`, `LpFeesClaimed`) do. The treasury's `TradeAuthorized`
and `NetExposureUpdated` confirm a total and never set one. A disagreement
becomes a finding and the model keeps its own number.

A transaction is quarantined, with nothing in it applied, when its cash side
cannot be trusted: absent or repeated event indexes, token transfers that do
not match the market-core records, a payout that differs from the shares held,
or an unknown market-core.

### Identity and restarts

An operation's id is `ledger/transaction hash/event index`. Each id is applied
at most once.

| Delivered | Result |
| --- | --- |
| Same transaction, same content | `DUPLICATE`, not applied, does not block |
| Same transaction, different content | `INCONSISTENT`, first copy kept |
| New transaction behind the cursor | `OUT OF ORDER`, not applied |

A checkpoint holds the full state, including findings, with a schema version
and a checksum. One that is torn, edited or from another schema is refused. To
recover from a blocking finding, refetch the ledgers it names and replay from a
checkpoint taken before them, or from the start; do not edit totals.

### Fixtures

In `contracts/integration-tests/tests/fixtures/capital/`, captured from the
contracts:

- `lifecycle.json`: every capital movement, including a migration, with the
  final on-chain snapshot. `lifecycle.report.txt` is its operator report.
- `unrecorded-redemption.report.txt`: the report when the treasury fails to
  account for a payout (see the known gap below).
- `lifecycle.checkpoint.json`: the same run interrupted halfway.
- `upgrade.json`: a treasury upgraded from before net accounting. Its earlier
  spend counts toward lifetime and is not invented as net exposure.

After an intended change, regenerate and review the diff:

```bash
UPDATE_CAPITAL_FIXTURES=1 cargo test -p integration-tests --test system_model -- --test-threads=1
```

### Known gap: batch settlement

`Treasury::redeem_many` and `claim_pool_remainders` return market-core's
result without calling `record_return` or `record_proceeds`. The payout reaches
the treasury, but net exposure stays at its old value and keeps consuming
`max_net_exposure`. A later `settle_market` cannot repair it, because the
position is already empty. The vendored wasm predates both functions, so
`redemption_the_treasury_did_not_record_is_reported` reproduces the event trail
from a fixture. Until the contract is fixed, settle one market at a time.
