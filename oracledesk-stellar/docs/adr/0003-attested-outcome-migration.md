# ADR 0003: `AttestedOutcome` and the attestation storage migration

## Status

Accepted.

## Context

Attested markets could only settle `Yes` or `No`: `Resolver::attest` took
market-core's `Outcome`. When signers agreed a question was ambiguous or
unanswerable (event cancelled, contradictory source, bad wording), they had
to vote for an outcome they believed was wrong or wait for the admin's
`guardian_void_market`. market-core already settles invalid markets
(`void_market`, every share redeems at 0.5), so only the resolver had to
change.

Adding `Invalid` to market-core's `Outcome` was rejected. It would change the
vendored `market_core.wasm` copies, the treasury's `agent_buy` ABI and the
meaning of market-core's `MarketResolved` event. Instead the resolver defines
its own `AttestedOutcome { Yes, No, Invalid }`.

The difficulty is storage. `Outcome` was part of persistent keys:

- `DataKey::Attestation(u64, Outcome, Address)`: per-signer dedupe flag
- `DataKey::Count(u64, Outcome)`: vote counter
- `DataKey::Proposal(u64)` → `SignerProposal { outcome: Outcome, .. }`

## Decision

### Versioned keys, never reused names

The resolver writes only new keys, appended to `DataKey`:

- `AttestationV2(u64, AttestedOutcome, Address)`
- `CountV2(u64, AttestedOutcome)`
- `ProposalV2(u64)` → `SignerProposalV2 { outcome: AttestedOutcome, proposed_at }`

Keys are XDR `Vec[Symbol(<variant>), ..fields]`, and both enums happen to
encode `Yes` as `Vec[Symbol("Yes")]`. Reusing `Attestation`/`Count` with the
new payload type would therefore decode old entries as new ones. That works
today, but only by accident, and it would stop being safe the first time
either enum's variants change. Explicit V2 keys make every migrated entry
visible.

Two value types (not keys) changed their `Outcome` field to `AttestedOutcome`:
the `AttestationEvidence.outcome` struct field and the `Attested` /
`FallbackSuperseded` event fields. Old `Yes`/`No` values decode unchanged,
and only `Invalid` is new to consumers.

### Option A (recommended): fresh deployment, sequenced resolver handover

The resolver has no upgrade entrypoint, so in practice the new code is a new
contract. market-core's resolver is **global**: every market resolves
through whichever resolver it currently names. This makes sequencing matter:

*(The `set_resolver` call in step 4 was replaced by `propose_resolver` +
`accept_resolver` in ADR 0006; the sequencing below is unchanged.)*

1. Deploy the new resolver (`__constructor(admin, market_core)`).
2. Stop revealing specs on the old resolver. New markets keep being created
   in market-core as before. Their specs are revealed on the new resolver
   only after step 4.
3. Drain the old resolver. Every market configured there must be finalized
   (`finalize_signers`, `resolve_price`), voided (`guardian_void_market`,
   `expire_market`, `expire_dispute`) or explicitly handed over (re-revealed
   on the new resolver once it is active; the commitment check makes that
   permissionless and safe). Claim any settled dispute bonds
   (`claim_dispute_bond`). Bonds escrowed by the old contract stay there.
4. Call market-core `propose_resolver(new_resolver)` (then the new resolver's
   `accept_resolver`). From then on the old
   resolver's `resolve`/`void_market` calls fail market-core's
   `require_resolver` auth check (it requires the *new* resolver's auth), so
   any market still in flight there is stuck until it is handed over. That is why step 3 comes first.
5. Point agents, the backend indexer and the frontend at the new address,
   and switch their decoders to the V2 events (see below).

A redeployed resolver starts with empty storage, so the legacy keys never
exist there.

### Option B (implemented regardless): legacy fallback reads

If the resolver ever gains an upgrade path (an in-place code upgrade keeps
storage), the old entries survive. The `legacy_reads` helpers in
`contracts/resolver/src/lib.rs` handle them, so the contract is safe under
either model:

- `attestation_count(id, o)` = `CountV2(id, o)` + legacy `Count(id, o)` (for
  `Yes`/`No` only, since `Invalid` has no legacy key).
- `has_attested(id, o, signer)` = `AttestationV2` exists **or** a legacy
  `Attestation` exists (for `Yes`/`No`), so old votes still deduplicate and
  still count toward committee-mode quorum.
- `load_proposal(id)` reads `ProposalV2`, and otherwise falls back to a
  legacy `Proposal` converted to `SignerProposalV2`.

Migration is lazy and runs on the write path:

- When an attestation for outcome `o` is recorded, the new count
  (`attestation_count + 1`, which already includes the legacy value) is
  written to `CountV2`, and the legacy `Count(id, o)` is deleted **in the
  same invocation**. A legacy count is therefore folded in exactly once and
  never double-counted.
- Legacy `Attestation` flags are only read and never copied. They are
  dedupe markers, and the count already reflects them.
- Writing or removing a proposal (`propose`, `cancel_proposal`, a hybrid
  `resolve_price` superseding the fallback) removes both `ProposalV2` and
  the legacy `Proposal`.

These paths are tested by writing legacy keys directly with
`env.as_contract`: `legacy_count_and_attestation_keys_are_read_and_migrated`,
`legacy_keys_not_double_counted_after_migration` and
`legacy_proposal_is_finalized_through_fallback`.

### Legacy storage-layout compatibility fixtures

The legacy fallback reads are pinned by deterministic fixtures in
`contracts/resolver/src/test.rs` (the `legacy_*` tests). Each fixture writes
the exact XDR of a prior deployed version directly into persistent storage
with `env.as_contract`, then drives the current entrypoints and asserts both
the returned values and the persisted entries afterwards:

- **Legacy counters and dedupe flags.** `Count(id, Outcome::Yes|No)` and
  `Attestation(id, Outcome::Yes|No, signer)` are seeded for a subset of
  signers. Reads report the legacy count, a legacy signer is rejected as a
  duplicate, and the first new attestation folds the legacy count into
  `CountV2` and deletes the legacy `Count` in the same invocation. The legacy
  `Attestation` flags are left in place (they are dedupe markers only) and are
  never copied into `AttestationV2`.
- **Absent optional entries.** A market with no `Proposal`/`ProposalV2`,
  no `Count`/`CountV2` and no `Attestation`/`AttestationV2` entries at all
  reads as zero votes, no proposal and no prior attestation. Absent entries
  are never treated as an error and never written by a read; only the write
  path creates `CountV2`/`AttestationV2`/`ProposalV2`. A legacy `Proposal`
  with no matching `Count` entries is likewise valid and finalizes through
  the fallback.
- **Legacy booleans.** Older layouts stored per-signer and per-outcome flags
  as bare `bool` values (`true` = present). Those decode unchanged: `true`
  behaves exactly like a present `Attestation` entry (dedupe and quorum
  counting), and `false` behaves like an absent entry. A `false` flag is
  never migrated into `AttestationV2` and never counts toward quorum.
- **Legacy proposals.** `Proposal(id)` → `SignerProposal { outcome: Outcome,
  .. }` is converted on read to `SignerProposalV2` with
  `outcome: AttestedOutcome::Yes|No`. Writing or removing a proposal
  (`propose`, `cancel_proposal`, a hybrid `resolve_price` superseding the
  fallback) deletes both `ProposalV2` and the legacy `Proposal`, so a stale
  legacy proposal can never resurface after a cancel.

### Unsupported layouts

The following layouts are explicitly **not** supported and are rejected or
ignored rather than silently reinterpreted:

- Legacy `Count`/`Attestation` entries for `Invalid`. No prior version could
  write them, so `Invalid` counts and dedupe flags come only from
  `CountV2`/`AttestationV2`. A hand-written legacy `Invalid` key is ignored.
- Legacy `Proposal` entries whose `outcome` is anything other than `Yes` or
  `No`. They fail to decode as `SignerProposal` and are treated as absent;
  they are never coerced to `Invalid`.
- `AttestationV2`/`CountV2`/`ProposalV2` entries written with a different
  payload shape (for example a future `AttestedOutcome` variant). Decoding
  fails and the entry is not read as a legacy entry either.
- Mixed layouts where a legacy `Count(id, o)` and a `CountV2(id, o)` both
  exist for the same outcome. The sum is used on read (legacy is folded in
  once), and the next attestation rewrites `CountV2` and deletes the legacy
  key; no attempt is made to reconcile a legacy count that is larger than the
  number of legacy `Attestation` flags.
- Storage written by a resolver that predates `AttestationV2` but already
  emitted `ResolutionProposedV2`/`ResolutionFinalizedV2`. Event history is
  not migrated; indexers must replay from the deployment block.

### Migration and rollout plan

1. Deploy the new resolver (`__constructor(admin, market_core)`). It starts
   with empty storage; no legacy keys exist there.
2. Keep revealing specs on the old resolver until step 4 below; new markets
   created in market-core are revealed on the new resolver only after it is
   active.
3. Drain the old resolver: finalize (`finalize_signers`, `resolve_price`),
   void (`guardian_void_market`, `expire_market`, `expire_dispute`) or hand
   over every market configured there, and claim settled dispute bonds.
4. Call market-core `propose_resolver(new_resolver)` and then the new
   resolver's `accept_resolver`. From then on the old resolver's
   `resolve`/`void_market` calls fail market-core's `require_resolver` check.
5. Point agents, the backend indexer and the frontend at the new address and
   switch decoders to the V2 events.

If an in-place code upgrade is ever used instead, the legacy fallback reads
above make the existing storage safe without a separate migration
entrypoint: migration is lazy and happens on the write path, folding each
legacy count into `CountV2` exactly once. Rollback to the previous resolver
code after step 4 is not supported, because the previous code cannot read
`CountV2`/`AttestationV2`/`ProposalV2` entries.

### Semantics

- `finalize_signers` returns `AttestedOutcome`. `Yes`/`No` call
  `resolve`, while `Invalid` calls `void_market` and emits `CommitteeVoided`
  (distinct from the guardian's `GuardianAction { action: Void }`).
- `void_market` has no `close_time` guard. Attestation rejects
  `now < close_time` before any write, so an `Invalid` proposal, and with it
  a committee void, cannot exist before close.
- Split votes: each outcome has its own counter, and dedupe is per
  `(outcome, signer)`, so one signer may back several outcomes (the
  existing behaviour, extended). The first outcome to reach threshold is
  proposed, and later `Yes`/`No` quorums never move it. A quorum saying the
  question cannot be answered outranks an answer, so `Invalid` reaching
  threshold replaces a pending `Yes`/`No` proposal and restarts the dispute
  window. An `Invalid` proposal is never replaced. A stricter rule, such as
  `Invalid` having to beat every other count, is a possible follow-up.
- Simultaneous quorums: when one attestation brings two outcomes to
  threshold at once (possible because a signer may back several outcomes),
  the outcome being attested is the one proposed; if that outcome is
  `Invalid` it replaces any pending `Yes`/`No` proposal as above. Only one
  proposal exists at a time, and a rejected attestation (duplicate signer
  for that outcome, `now < close_time`, unauthorized signer, or a proposal
  that cannot be replaced) writes nothing: no count, no dedupe flag, no
  proposal change.
- Guardian `cancel_proposal` treats an `Invalid` proposal like any other. It
  removes only the proposal, so votes and counts remain, and the next
  attestation that brings an outcome to threshold proposes again. A fresh
  proposal after a cancel therefore starts a new dispute window from the
  same retained counts; it does not require new votes.
- Invalid quorum: `Invalid` is only reachable through `attest` /
  `attest_with_evidence` with `AttestedOutcome::Invalid` and the same
  threshold, dedupe and close-time rules as `Yes`/`No`. It is never
  proposed by weighted-key markets, and a rejected `Invalid` attestation
  leaves the counts and any pending proposal untouched.
- Post-finalization guardian calls: once a market is finalized (by
  `finalize_signers`, `resolve_price`, `expire_market`, `expire_dispute` or
  `guardian_void_market`), `guardian_void_market`, `cancel_proposal` and
  further attestations are rejected without changing state. The finalized
  outcome, the committed spec and the evidence recorded before
  finalization remain readable and unchanged.
- Attestations after voiding: after `guardian_void_market` (or a committee
  `Invalid` quorum) the market is voided in market-core, so attestations
  and proposals for it are rejected and no new counts, dedupe flags or
  proposals are written. Existing `AttestationV2`/`CountV2` entries are left
  in place so the voiding decision stays auditable.
- Disputes: `dispute(.., None)` claims "invalid", so it is rejected for an
  `Invalid` proposal. A `Verdict::Invalid` ruling *upholds* an `Invalid`
  proposal, and the bond goes to the market-core treasury.
- Weighted-key markets still sign market-core `Outcome`s. The signed
  message format (ADR 0001) is unchanged, so they never propose `Invalid`.
- `AttestedOutcome` is not part of any `ResolutionSpec`, so commitment
  hashes (ADR 0001, ADR 0004) are unaffected. No `ResolutionSpec` encoding
  or commitment hash changes are introduced by these rules; the spec
  committed at reveal time is the same value replayed from the emitted
  events.
=======

### Events: breaking for indexers

`ResolutionProposed` / `ResolutionFinalized` carry `outcome: Outcome`.
Changing their field type would silently change a schema that the backend
indexer decodes. The resolver now emits `ResolutionProposedV2` /
`ResolutionFinalizedV2` (with `outcome: AttestedOutcome`) and
`CommitteeVoided { market_id, finalized_at, invalid_count }`, and it no longer
emits the old two. The old structs stay in the contract spec so historical
events still decode. `OracleDesk-Backend`'s indexer and every consumer of
`packages/bindings/resolver` must switch decoders when they move to this
resolver. The `attest` / `attest_with_evidence` ABI also changed:
`outcome` is now an `AttestedOutcome`. The CLI form `--outcome Yes` still
parses.

Replay of a market's committed spec, evidence and final outcome relies on
these events, and the conflicting-quorum / guardian-action rules above do
not add any new event version:

- `ResolutionProposedV2` carries the proposed `AttestedOutcome` and the
  proposal timestamp; a replacement of a pending `Yes`/`No` proposal by an
  `Invalid` quorum emits a second `ResolutionProposedV2` (with a later
  timestamp), so the dispute window restart is visible in the log.
- `ResolutionFinalizedV2` carries the final `AttestedOutcome` and the
  evidence (`AttestationEvidence`) recorded for it; `CommitteeVoided`
  carries `invalid_count` for a committee void, and `GuardianAction`
  records a guardian void or cancel. Together they let an indexer
  reconstruct which transition finalized the market and which evidence
  was committed.
- Rejected transitions (duplicate signer, pre-close attestation,
  unauthorized signer, post-finalization guardian calls, attestations after
  voiding) emit no event and change no state, so the event log contains
  only committed transitions.
- `ResolutionSpec` encoding and its commitment hash are unchanged, so a
  spec replayed from the reveal event still matches the committed hash.

## Consequences

- market-core and both vendored `market_core.wasm` copies are untouched.
- Signers can void an unanswerable market without the admin key.
- One more persistent entry family per outcome, and bindings consumers
  must handle a third outcome tag on the resolver.
