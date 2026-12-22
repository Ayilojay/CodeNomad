# ADR 0009: Atomic router for multi-step flows

## Status

Accepted.

## Context

Several flows are naturally multi-step and are only correct if every step
lands together:

- A market must be created **and** the resolution rule revealed. ADR 0001
  splits this into a commit (at creation) and a reveal, but a creator that
  creates a market and never reveals leaves it unresolvable, and the
  reveal's hash must match the commitment exactly.
- A trade should be accompanied by a reasoning trace. The registry exists for
  exactly this, but a client that calls `market-core.buy` and then drops the
  `publish_trace` call produces an unaccountable trade.

Doing these from a client means several transactions: a partial failure
(e.g. the reveal hash mismatch, or the process dying between the buy and the
trace) leaves an inconsistent state that nobody re-checks. Having each client
orchestrate the calls also means each one decides *which* resolver and
registry to trust.

## Decision

Add a stateless `router` contract (`contracts/router`) whose only stored value
is an address book.

### Immutable address book

`__constructor(market_core, resolver, reasoning_registry: Option)` stores a
`RouterConfig` once. There is no privileged role — the values never change —
so the router cannot be repointed at a hostile resolver mid-flight and callers
need no per-call address arguments. `config()` exposes it.

### Atomic entrypoints

- `create_and_reveal_signers(creator, ..., spec_v2)` and
  `create_and_reveal_price(...)` — create the market through market-core and
  reveal its spec through the resolver in one transaction. The commitment is
  computed from `spec_v2` **locally** (mirroring the resolver's own hashing)
  and passed to `market-core.create_market`, so the commitment and the reveal
  are consistent by construction; a mismatch is impossible rather than merely
  checked. Emits `MarketCreatedAndRevealed`.
- `reveal_spec(market_id, spec_v2)` — the deferred reveal for a market created
  by the commit-now/reveal-later path, validating the rule before
  `resolver.register_spec_v2`.
- `buy_and_publish_trace(trader, market_id, outcome, collateral_in,
  min_shares_out, action, trace_hash, ipfs_cid)` — buys through market-core
  and publishes the trace through the registry in one transaction, so the
  trace cannot be skipped after the trade. Emits `BoughtAndPublishedTrace`.
  Rejects empty `action`/`ipfs_cid` with `InvalidTrace`.

### Authorization

Each entrypoint calls `creator.require_auth()` / `trader.require_auth()` at the
**root** of the call tree. market-core and the registry call `require_auth`
for the same address deeper down; a non-root `require_auth` fails unless the
address is already anchored, so the router anchors it first. A caller still
authorizes exactly one account — the router adds no authority of its own.

`reasoning_registry` is optional: if it is `None`, `buy_and_publish_trace`
returns `NotInitialized`.

## Consequences

- The create+reveal and buy+trace flows are all-or-nothing; there is no window
  in which a market exists without its rule or a trade exists without its
  trace.
- Clients point at one router address and never choose a resolver or registry
  themselves, so they cannot be tricked into a different one.
- The router holds no funds, no roles and no admin, so it is not a target for
  a governance action and needs no timelock.

## Atomic flow coverage

The integration suite (`contracts/router/src/test.rs`) exercises the atomic
paths end to end against the real `market-core`, `resolver` and
`reasoning_registry` contracts, for every supported resolution mode:

- **Create-and-reveal, success.** `create_and_reveal_signers` and
  `create_and_reveal_price` for each supported spec (signer and price), with
  the market created and the spec revealed in a single transaction. The
  commitment stored by `market-core` is asserted to equal the hash the
  resolver recomputes from `spec_v2`, and `MarketCreatedAndRevealed` is
  emitted exactly once with the created `market_id`.
- **Create-and-reveal, failure.** Invalid specs (empty signer set, zero
  threshold, malformed price bounds) are rejected before any state is
  written; a resolver-side failure after `create_market` rolls the market
  creation back.
- **Deferred reveal.** `reveal_spec` succeeds for a market created through the
  commit-now/reveal-later path and rejects a mismatched or invalid spec
  without touching resolver state.
- **Buy-and-publish-trace, success.** `buy_and_publish_trace` buys through
  `market-core` and publishes the trace through the registry in one
  transaction, emitting `BoughtAndPublishedTrace` once, after the trade.
- **Buy-and-publish-trace, failure.** Empty `action`/`ipfs_cid` are rejected
  with `InvalidTrace` before the buy; a registry failure after the buy rolls
  the buy back; a `None` registry returns `NotInitialized`.
- **Authorization.** Each entrypoint requires the caller's authorization at
  the root of the call tree; a call without it fails and leaves no state.
- **Slippage and deadline.** `min_shares_out` above the quoted output and an
  expired deadline are rejected by `market-core` and propagate through the
  router unchanged, with no partial effects.

## Deterministic partial and skip behavior

Every partial or skip condition has a defined outcome rather than an
incidental one:

- Validation that can be performed locally (spec shape, trace fields,
  missing registry) happens **before** any downstream call, so a rejected
  input never reaches `market-core` or the resolver.
- A failure in any downstream subcall aborts the whole transaction; earlier
  subcalls in the same invocation are rolled back by the host. There is no
  "best effort" mode and no path that commits a subset of the steps.
- `reasoning_registry == None` is a hard `NotInitialized` error, not a silent
  skip of trace publication.
- A market created via the commit-now/reveal-later path is the only state
  that may legitimately exist without a revealed spec; the router never
  produces it from the atomic entrypoints.

## Rollback guarantees

Because the router is stateless and all state lives in the callees, rollback
is the host's transaction rollback over the nested calls: when a later
subcall traps, the market created by `create_market`, the trade executed by
`buy`, and any resolver or registry writes from earlier in the same
invocation are all reverted. Tests assert the absence of the market, the
unchanged trader balance and the unchanged trace registry after each induced
failure.

## Budget measurements

The router adds one frame per subcall and no storage of its own beyond the
constructor's address book. Worst-case cross-contract CPU, memory and ledger
footprint for the full create-and-reveal and buy-and-publish-trace paths are
measured in the budget tests and asserted against the configured limits, so a
regression in the nested call depth or in a callee's cost is caught here
rather than in production.

## Event ordering and error mapping

- Events are emitted in call order: the callee's event (e.g. the market
  creation or the trade) precedes the router's aggregate event
  (`MarketCreatedAndRevealed`, `BoughtAndPublishedTrace`), which is emitted
  only after every subcall has succeeded.
- Caller-facing errors are the callees' errors, propagated unchanged, plus the
  router's own `InvalidTrace` and `NotInitialized`. The router does not
  remap or wrap downstream failures, so clients can match on the published
  contract error codes.
- Generated bindings are kept in sync with the published contract; the tests
  use the generated client so any signature drift fails to compile.
