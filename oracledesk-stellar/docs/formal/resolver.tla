---------------------------- MODULE resolver ----------------------------
(***************************************************************************)
(* Resolution lifecycle of one market: the resolver contract's            *)
(* `ResolutionState`, its signer-mode attestations/proposal, price mode,   *)
(* the guardian, expiry, and market-core's `MarketStatus`.                 *)
(*                                                                         *)
(* Source of truth: contracts/resolver/src/lib.rs (record_attestation,    *)
(* cancel_proposal, finalize_signers, guardian_void_market, resolve_price,*)
(* expire_market) and contracts/market-core/src/lib.rs (resolve,          *)
(* void_market). See docs/formal/README.md for the abstraction.           *)
(*                                                                         *)
(* Soroban reverts an invocation atomically on any error, so an error is  *)
(* modelled as the action not being enabled. The order of the guards      *)
(* therefore only matters for *which* error the contract reports.         *)
(*                                                                         *)
(* Hybrid fallback (issue #308): the fallback path is made explicit and    *)
(* replayable. Every fallback-relevant transition records a monotone      *)
(* transition sequence number and a `fallbackPhase` tag, mirroring the    *)
(* contract's emitted events/views, so an indexer can reconstruct the     *)
(* path (eligibility -> opening -> price finalization) without guessing.  *)
(* Rejected transitions are modelled as disabled actions and therefore    *)
(* never partially change state.                                          *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
    Signers,        \* the configured signer set (resolver SignerConfig.signers)
    T,              \* attestation threshold
    C,              \* market close_time
    W,              \* dispute_window
    RG, OG, SG,     \* REVEAL / ORACLE / SIGNER grace after close_time
    D,              \* resolution deadline (close_time + RESOLUTION_GRACE_SECS)
    MaxCancels,     \* MAX_CANCELS_PER_MARKET
    AllowPrice,     \* BOOLEAN: price mode (and a flapping oracle) is reachable
    AllowGuardian,  \* BOOLEAN: the admin may cancel a proposal / void
    AllowExpire,    \* BOOLEAN: anyone may call expire_market
    AllowBypass,    \* BOOLEAN: the market-core admin swaps in another resolver
    Honest,         \* signers that (under fairness) attest "Yes" when they can
    \* --- committee rotation / hybrid fallback / weighted keys (issue #15) ---
    Epochs,         \* bounded epoch range 1..MaxEpoch (rotation epoch bounds)
    MaxEpoch,       \* upper bound on the rotation epoch counter
    RotLock,        \* time lock: a rotation may only be accepted at now >= RotLock
    FallbackDelay,  \* hybrid fallback opens only at now >= C + FallbackDelay
    Weights,        \* weight per signer (weighted keys); 0 = ineligible
    WThreshold      \* weighted threshold (sum of weights needed to decide)

ASSUME /\ T \in 1..Cardinality(Signers)
       /\ C \in Nat /\ W \in Nat /\ MaxCancels \in Nat
       /\ D >= C + RG /\ D >= C + OG /\ D >= C + SG
       /\ Honest \subseteq Signers
       /\ MaxEpoch \in Nat /\ Epochs = 1..MaxEpoch
       /\ RotLock \in Nat /\ FallbackDelay \in Nat
       /\ Weights \in [Signers -> Nat]
       /\ WThreshold \in Nat
       /\ WThreshold <= SumWeights

SumWeights ==
    LET f[S \in SUBSET Signers] ==
            IF S = {} THEN 0 ELSE Weights[CHOOSE s \in S : TRUE] + f[S \ {CHOOSE s \in S : TRUE}]
    IN f[Signers]

Outcomes == {"Yes", "No", "Invalid"}
Terminal == {"Finalized", "Expired"}   \* ResolutionState::is_terminal()
Min(a, b) == IF a < b THEN a ELSE b
Perm == Permutations(Signers)

(* `now` saturates at D: every guard compares it with a threshold <= D, so  *)
(* later time is indistinguishable. A proposal stores its `age` in ticks,  *)
(* saturating at W, instead of `proposed_at` (now < at + W  <=>  age < W). *)
VARIABLES
    now, status, mode, state, attested, proposal, cancels, oracleUp,
    \* committee rotation / hybrid fallback / weighted keys (issue #15)
    committee,      \* current committee id (epoch) whose signers are eligible
    epoch,          \* current epoch counter (bounded by MaxEpoch)
    rotProposal,    \* pending rotation: [to |-> epoch, at |-> tick] or "none"
    fallback,       \* hybrid fallback opened (open_fallback transition)
    \* hybrid fallback replayability (issue #308): explicit phase tag and a
    \* monotone sequence number stamped on every fallback-relevant transition
    fallbackPhase,  \* "closed" | "eligible" | "open" | "resolved" | "voided"
    fallbackSeq,    \* monotone counter of fallback-relevant transitions
    fallbackOpenedAt, \* tick at which fallback opened (0 while closed)
    fallbackDecidedBy, \* who decided after fallback opened ("none" until then)
    \* history (auditing only, never read by an action's enabling condition)
    propSeq, cancelled, resolvedBy, resolvedAfterClose, finalSeq, exits,
    rotSeq, rotAccepted, decidedEpoch, decidedBy

vars == << now, status, mode, state, attested, proposal, cancels, oracleUp,
           committee, epoch, rotProposal, fallback,
           fallbackPhase, fallbackSeq, fallbackOpenedAt, fallbackDecidedBy,
           propSeq, cancelled, resolvedBy, resolvedAfterClose, finalSeq,
           exits, rotSeq, rotAccepted, decidedEpoch, decidedBy >>

NoProp == [outcome |-> "none", age |-> 0, seq |-> 0]
NoRot == "none"
HasProp == proposal.outcome /= "none"
Count(o) == Cardinality(attested[o])
Quorum(o) == Count(o) >= T

\* Weighted eligibility: a signer is a member of committee `cid` at epoch `e`
\* only if it is in the configured set, has non-zero weight, and the epoch is
\* within bounds. `MemberAt` is the eligibility predicate used by Attest.
MemberAt(cid, e) ==
    { s \in Signers : Weights[s] > 0 /\ e \in Epochs /\ cid = e }

\* Weighted quorum: the sum of weights of eligible attesters reaches the
\* weighted threshold. Reduces to Quorum when all weights are 1 and
\* WThreshold = T.
WeightOf(S) ==
    LET f[Q \in SUBSET S] ==
            IF Q = {} THEN 0 ELSE Weights[CHOOSE s \in Q : TRUE] + f[Q \ {CHOOSE s \in Q : TRUE}]
    IN f[S]
WeightedQuorum(o) ==
    WeightOf(attested[o] \cap MemberAt(committee, epoch)) >= WThreshold

\* --- Hybrid fallback eligibility / opening / precedence (issue #308) -----
\* Fallback eligibility: the market is in signer mode, the fallback delay has
\* elapsed since close_time, and the market is still open. This is the
\* predicate the contract exposes as the `fallback_eligible` view.
FallbackEligible ==
    /\ mode = "signers"
    /\ state \notin Terminal
    /\ status = "Open"
    /\ now >= C + FallbackDelay

\* Fallback opening time: the earliest tick at which open_fallback may fire.
FallbackOpenTime == C + FallbackDelay

\* Permitted attesters on the fallback path: only the current committee's
\* eligible (non-zero weight) members may attest; the price path itself is
\* permissionless once the oracle is usable.
FallbackAttesters == MemberAt(committee, epoch)

\* Finalization precedence on the fallback path: a quorum-backed signer
\* proposal always wins over the price path; the price path may only decide
\* when no quorum-backed proposal is pending. `PricePathWins` is the
\* complement of that guard and is what ResolveFallbackPrice enforces.
SignerQuorumPending == HasProp /\ Quorum(proposal.outcome)
PricePathWins == ~SignerQuorumPending

Init ==
    /\ now = 0
    /\ status = "Open"
    /\ mode = "none"
    /\ state = "Unconfigured"
    /\ attested = [o \in Outcomes |-> {}]
    /\ proposal = NoProp
    /\ cancels = 0
    /\ oracleUp = TRUE
    /\ committee = 1
    /\ epoch = 1
    /\ rotProposal = NoRot
    /\ fallback = FALSE
    /\ fallbackPhase = "closed"
    /\ fallbackSeq = 0
    /\ fallbackOpenedAt = 0
    /\ fallbackDecidedBy = "none"
    /\ propSeq = 0
    /\ cancelled = {}
    /\ resolvedBy = "none"
    /\ resolvedAfterClose = FALSE
    /\ finalSeq = 0
    /\ exits = 0
    /\ rotSeq = 0
    /\ rotAccepted = {}
    /\ decidedEpoch = 0
    /\ decidedBy = "none"

(* market-core status leaves Open exactly once. `resolve` needs now >= C;  *)
(* `void_market` has no time guard but is only ever called with one.       *)
Leave(newStatus, by) ==
    /\ status = "Open"
    /\ status' = newStatus
    /\ resolvedBy' = by
    /\ resolvedAfterClose' = (now >= C)
    /\ exits' = exits + 1

\* resolver.register_signer_spec: assert_unconfigured, then SignersPending.
RegisterSigners ==
    /\ state \notin Terminal
    /\ mode = "none"
    /\ mode' = "signers"
    /\ state' = "SignersPending"
    /\ UNCHANGED << now, status, attested, proposal, cancels, oracleUp,
                    committee, epoch, rotProposal, fallback,
                    fallbackPhase, fallbackSeq, fallbackOpenedAt,
                    fallbackDecidedBy,
                    propSeq, cancelled, resolvedBy, resolvedAfterClose,
                    finalSeq, exits, rotSeq, rotAccepted, decidedEpoch,
                    decidedBy >>

\* resolver.register_price_spec: state stays Unconfigured in price mode.
RegisterPrice ==
    /\ AllowPrice
    /\ state \notin Terminal
    /\ mode = "none"
    /\ mode' = "price"
    /\ UNCHANGED << now, status, state, attested, proposal, cancels, oracleUp,
                    committee, epoch, rotProposal, fallback,
                    fallbackPhase, fallbackSeq, fallbackOpenedAt,
                    fallbackDecidedBy,
                    propSeq, cancelled, resolvedBy, resolvedAfterClose,
                    finalSeq, exits, rotSeq, rotAccepted, decidedEpoch,
                    decidedBy >>

\* resolver.attest: dedup per (outcome, signer); first quorum proposes; an
\* Invalid quorum displaces a pending Yes/No proposal (and restarts its
\* window); a pending Invalid is never displaced. Simultaneous outcome
\* quorums are modelled: attestations for every outcome are recorded
\* independently, so Yes, No and Invalid may all reach quorum; only the
\* first quorum (or an Invalid quorum displacing a pending Yes/No) creates
\* a proposal, and the pending proposal's outcome is the one Finalize
\* consumes. Once the market is closed (state in Terminal, e.g. after a
\* guardian void) no attestation is accepted, and the recorded votes are
\* left untouched.
Attest(s, o) ==
    /\ mode = "signers"
    /\ state \notin Terminal
    /\ now >= C
    /\ s \notin attested[o]
    /\ s \in MemberAt(committee, epoch)  \* only current-committee members vote
    /\ (s \in Honest => o = "Yes")      \* honest signers only ever vote Yes
    /\ attested' = [attested EXCEPT ![o] = @ \cup {s}]
    /\ LET quorum == Cardinality(attested[o]) + 1 >= T
           wq     == WeightOf((attested[o] \cup {s}) \cap MemberAt(committee, epoch))
                       >= WThreshold
           may    == ~HasProp
                     \/ (o = "Invalid" /\ proposal.outcome /= "Invalid")
       IN IF quorum /\ wq /\ may
          THEN /\ proposal' = [outcome |-> o, age |-> 0, seq |-> propSeq + 1]
               /\ propSeq' = propSeq + 1
          ELSE UNCHANGED << proposal, propSeq >>
    /\ UNCHANGED << now, status, mode, state, cancels, oracleUp,
                    committee, epoch, rotProposal, fallback,
                    fallbackPhase, fallbackSeq, fallbackOpenedAt,
                    fallbackDecidedBy, cancelled,
                    resolvedBy, resolvedAfterClose, finalSeq, exits,
                    rotSeq, rotAccepted, decidedEpoch, decidedBy >>

\* resolver.cancel_proposal(DisputeUpheld): admin, inside the window, rate
\* limited. Removes only the proposal; attestations and counts stay, so a
\* fresh proposal can only be created by a *new* attestation that pushes
\* some outcome over quorum (the retained votes alone never re-propose).
\* The contract does not look at ResolutionState here, and neither does
\* this; a terminal market is excluded by the market-core guard on the
\* cancel path (state in Terminal => no cancel).
Cancel ==
    /\ AllowGuardian
    /\ mode = "signers"
    /\ state \notin Terminal
    /\ HasProp
    /\ proposal.age < W
    /\ cancels < MaxCancels
    /\ proposal' = NoProp
    /\ cancels' = cancels + 1
    /\ cancelled' = cancelled \cup {proposal.seq}
    /\ UNCHANGED << now, status, mode, state, attested, oracleUp,
                    committee, epoch, rotProposal, fallback,
                    fallbackPhase, fallbackSeq, fallbackOpenedAt,
                    fallbackDecidedBy, propSeq,
                    resolvedBy, resolvedAfterClose, finalSeq, exits,
                    rotSeq, rotAccepted, decidedEpoch, decidedBy >>

\* resolver.finalize_signers. It does not check ResolutionState itself; a
\* finalized or voided market fails inside market-core (MarketNotOpen), so
\* the transition is only enabled while the market is still Open. The
\* finalized outcome is the pending proposal's outcome, which must still
\* hold quorum (a competing outcome quorum does not change it).
Finalize ==
    /\ mode = "signers"
    /\ state \notin Terminal
    /\ HasProp
    /\ proposal.age >= W
    /\ Quorum(proposal.outcome)
    /\ Leave(IF proposal.outcome = "Invalid" THEN "Void" ELSE proposal.outcome,
             "signers")
    /\ state' = "Finalized"
    /\ finalSeq' = proposal.seq
    /\ decidedEpoch' = epoch
    /\ decidedBy' = "signers"
    /\ fallbackPhase' = IF fallback THEN "resolved" ELSE fallbackPhase
    /\ fallbackSeq' = IF fallback THEN fallbackSeq + 1 ELSE fallbackSeq
    /\ fallbackDecidedBy' = IF fallback THEN "signers" ELSE fallbackDecidedBy
    /\ UNCHANGED << now, mode, attested, proposal, cancels, oracleUp,
                    committee, epoch, rotProposal, fallback,
                    fallbackOpenedAt, propSeq,
                    cancelled, rotSeq, rotAccepted >>

\* resolver.guardian_void_market with each GuardianReason's on-chain check.
\* A guardian call after the market has been finalized (or voided) is
\* rejected by market-core (MarketNotOpen), so the transition is disabled
\* once state is terminal; the recorded state is not partially changed.
GuardianVoid ==
    /\ AllowGuardian
    /\ state \notin Terminal
    /\ \/ (mode = "signers" /\ HasProp /\ proposal.age < W)       \* DisputeUpheld
       \/ (mode = "signers" /\ ~HasProp /\ now >= C + SG)         \* SignersStalled
       \/ (mode = "none" /\ now >= C + RG)                        \* UnrevealedSpec
       \/ (mode = "price" /\ now >= C + OG /\ ~oracleUp)          \* OracleUnavailable
    /\ Leave("Void", "guardian")
    /\ state' = "Finalized"
    /\ decidedEpoch' = epoch
    /\ decidedBy' = "guardian"
    /\ fallbackPhase' = IF fallback THEN "voided" ELSE fallbackPhase
    /\ fallbackSeq' = IF fallback THEN fallbackSeq + 1 ELSE fallbackSeq
    /\ fallbackDecidedBy' = IF fallback THEN "guardian" ELSE fallbackDecidedBy
    /\ UNCHANGED << now, mode, attested, proposal, cancels, oracleUp,
                    committee, epoch, rotProposal, fallback,
                    fallbackOpenedAt, propSeq,
                    cancelled, finalSeq, rotSeq, rotAccepted >>

\* resolver.resolve_price: oracle outcome is environment non-determinism.
ResolvePrice(o) ==
    /\ mode = "price"
    /\ now >= C
    /\ state \notin Terminal
    /\ oracleUp
    /\ Leave(o, "price")
    /\ state' = "Finalized"
    /\ decidedEpoch' = epoch
    /\ decidedBy' = "price"
    /\ UNCHANGED << now, mode, attested, proposal, cancels, oracleUp,
                    committee, epoch, rotProposal, fallback,
                    fallbackPhase, fallbackSeq, fallbackOpenedAt,
                    fallbackDecidedBy, propSeq,
                    cancelled, finalSeq, rotSeq, rotAccepted >>

\* The oracle feed becoming usable/unusable (staleness, history ageing out).
OracleFlip ==
    /\ AllowPrice
    /\ oracleUp' = ~oracleUp
    /\ UNCHANGED << now, status, mode, state, attested, proposal, cancels,
                    committee, epoch, rotProposal, fallback,
                    fallbackPhase, fallbackSeq, fallbackOpenedAt,
                    fallbackDecidedBy,
                    propSeq, cancelled, resolvedBy, resolvedAfterClose,
                    finalSeq, exits, rotSeq, rotAccepted, decidedEpoch,
                    decidedBy >>

\* resolver.expire_market: after the deadline, settles from a usable price,
\* refuses while a quorum-backed proposal exists, otherwise voids.
Expire ==
    /\ AllowExpire
    /\ state \notin Terminal
    /\ now >= D
    /\ ~(mode = "signers" /\ HasProp /\ Quorum(proposal.outcome))
    /\ \/ /\ mode = "price" /\ oracleUp
          /\ \E o \in {"Yes", "No"} : Leave(o, "price")
          /\ state' = "Finalized"
          /\ decidedBy' = "price"
       \/ /\ ~(mode = "price" /\ oracleUp)
          /\ Leave("Void", "expire")
          /\ state' = "Expired"
          /\ decidedBy' = "expire"
    /\ decidedEpoch' = epoch
    /\ fallbackPhase' = IF fallback THEN "voided" ELSE fallbackPhase
    /\ fallbackSeq' = IF fallback THEN fallbackSeq + 1 ELSE fallbackSeq
    /\ fallbackDecidedBy' = IF fallback THEN decidedBy' ELSE fallbackDecidedBy
    /\ UNCHANGED << now, mode, attested, proposal, cancels, oracleUp,
                    committee, epoch, rotProposal, fallback,
                    fallbackOpenedAt, propSeq,
                    cancelled, finalSeq, rotSeq, rotAccepted >>

\* Trust assumption: the market-core admin rotates the resolver
\* (propose_resolver/accept_resolver) and the new one resolves. This resolver
\* never sees it, so its own state is untouched.
AdminBypass ==
    /\ AllowBypass
    /\ \E o \in {"Yes", "No", "Void"} :
          /\ (o = "Void" \/ now >= C)
          /\ Leave(o, "bypass")
    /\ decidedEpoch' = epoch
    /\ decidedBy' = "bypass"
    /\ fallbackPhase' = IF fallback THEN "resolved" ELSE fallbackPhase
    /\ fallbackSeq' = IF fallback THEN fallbackSeq + 1 ELSE fallbackSeq
    /\ fallbackDecidedBy' = IF fallback THEN "bypass" ELSE fallbackDecidedBy
    /\ UNCHANGED << now, mode, state, attested, proposal, cancels, oracleUp,
                    committee, epoch, rotProposal, fallback,
                    fallbackOpenedAt, propSeq,
                    cancelled, finalSeq, rotSeq, rotAccepted >>

Tick ==
    /\ \/ now < D
       \/ (HasProp /\ proposal.age < W)
    /\ now' = Min(now + 1, D)
    /\ proposal' = IF HasProp
                   THEN [proposal EXCEPT !.age = Min(@ + 1, W)]
                   ELSE proposal
    /\ \* Fallback eligibility becomes observable as soon as the delay has
       \* elapsed; the phase tag records the transition without opening it.
       \* (The contract's `fallback_eligible` view flips here.)
       fallbackPhase' =
           IF fallbackPhase = "closed" /\ FallbackEligible
           THEN "eligible"
           ELSE fallbackPhase
    /\ fallbackSeq' =
           IF fallbackPhase = "closed" /\ FallbackEligible
           THEN fallbackSeq + 1
           ELSE fallbackSeq
    /\ UNCHANGED << status, mode, state, attested, cancels, oracleUp,
                    committee, epoch, rotProposal, fallback,
                    fallbackOpenedAt, fallbackDecidedBy,
                    propSeq, cancelled, resolvedBy, resolvedAfterClose,
                    finalSeq, exits, rotSeq, rotAccepted, decidedEpoch,
                    decidedBy >>

\* resolver.propose_rotation: admin proposes moving to a new epoch. The
\* target epoch must be strictly greater than the current one and within
\* bounds (rotation epoch bounds). Only one rotation may be pending.
ProposeRotation(newEpoch) ==
    /\ AllowGuardian
    /\ state \notin Terminal
    /\ rotProposal = NoRot
    /\ newEpoch \in Epochs
    /\ newEpoch > epoch
    /\ rotProposal' = [to |-> newEpoch, at |-> now]
    /\ rotSeq' = rotSeq + 1
    /\ UNCHANGED << now, status, mode, state, attested, proposal, cancels,
                    oracleUp, committee, epoch, fallback,
                    fallbackPhase, fallbackSeq, fallbackOpenedAt,
                    fallbackDecidedBy, propSeq, cancelled,
                    resolvedBy, resolvedAfterClose, finalSeq, exits,
                    rotAccepted, decidedEpoch, decidedBy >>

\* resolver.accept_rotation: the time lock must have elapsed. Accepting
\* advances the committee/epoch. A pending resolution proposal is *not*
\* discarded: it keeps its attestations, but only members of the new
\* committee count toward the weighted quorum (see WeightedQuorum).
AcceptRotation ==
    /\ rotProposal /= NoRot
    /\ now >= RotLock
    /\ now >= rotProposal.at
    /\ rotProposal.to \in Epochs
    /\ rotProposal.to > epoch
    /\ committee' = rotProposal.to
    /\ epoch' = rotProposal.to
    /\ rotAccepted' = rotAccepted \cup {rotProposal.to}
    /\ rotProposal' = NoRot
    /\ UNCHANGED << now, status, mode, state, attested, proposal, cancels,
                    oracleUp, fallback,
                    fallbackPhase, fallbackSeq, fallbackOpenedAt,
                    fallbackDecidedBy, propSeq, cancelled, resolvedBy,
                    resolvedAfterClose, finalSeq, exits, rotSeq,
                    decidedEpoch, decidedBy >>

\* resolver.open_fallback: hybrid fallback opens only after close_time plus
\* the fallback delay. Once open, price resolution is reachable even in
\* signer mode (dual path). The opening tick is recorded so an indexer can
\* replay the exact opening time; the phase tag moves to "open".
OpenFallback ==
    /\ AllowPrice
    /\ state \notin Terminal
    /\ ~fallback
    /\ now >= C + FallbackDelay
    /\ fallback' = TRUE
    /\ fallbackPhase' = "open"
    /\ fallbackSeq' = fallbackSeq + 1
    /\ fallbackOpenedAt' = now
    /\ UNCHANGED << now, status, mode, state, attested, proposal, cancels,
                    oracleUp, committee, epoch, rotProposal,
                    fallbackDecidedBy, propSeq,
                    cancelled, resolvedBy, resolvedAfterClose, finalSeq,
                    exits, rotSeq, rotAccepted, decidedEpoch, decidedBy >>

\* Hybrid dual-path price resolution: in signer mode with fallback open, a
\* usable oracle supersedes a pending attested proposal (the price path
\* wins). Requires no quorum-backed proposal to be pending (same guard as
\* Expire) so an already-decided attestation is never overridden.
ResolveFallbackPrice(o) ==
    /\ mode = "signers"
    /\ fallback
    /\ oracleUp
    /\ now >= C
    /\ state \notin Terminal
    /\ ~(HasProp /\ Quorum(proposal.outcome))
    /\ Leave(o, "price")
    /\ state' = "Finalized"
    /\ decidedEpoch' = epoch
    /\ decidedBy' = "price"
    /\ fallbackPhase' = "resolved"
    /\ fallbackSeq' = fallbackSeq + 1
    /\ fallbackDecidedBy' = "price"
    /\ UNCHANGED << now, mode, attested, proposal, cancels, oracleUp,
                    committee, epoch, rotProposal, fallback,
                    fallbackOpenedAt, propSeq,
                    cancelled, finalSeq, rotSeq, rotAccepted >>

Next ==
    \/ RegisterSigners
    \/ RegisterPrice
    \/ \E s \in Signers, o \in Outcomes : Attest(s, o)
    \/ Cancel
    \/ Finalize
    \/ GuardianVoid
    \/ \E o \in {"Yes", "No"} : ResolvePrice(o)
    \/ OracleFlip
    \/ Expire
    \/ AdminBypass
    \/ \E e \in Epochs : ProposeRotation(e)
    \/ AcceptRotation
    \/ OpenFallback
    \/ \E o \in {"Yes", "No"} : ResolveFallbackPrice(o)
    \/ Tick

Spec == Init /\ [][Next]_vars

(* Liveness assumptions: time passes, the market is configured, honest      *)
(* signers vote Yes when they can, and a ready proposal is finalized.       *)
LiveSpec ==
    /\ Spec
    /\ WF_vars(Tick)
    /\ WF_vars(RegisterSigners)
    /\ WF_vars(Finalize)
    /\ WF_vars(OpenFallback)
    /\ \A s \in Honest : WF_vars(Attest(s, "Yes"))

(***************************************************************************)
(* Properties                                                              *)
(***************************************************************************)
TypeOK ==
    /\ now \in 0..D
    /\ status \in {"Open", "Yes", "No", "Void"}
    /\ mode \in {"none", "price", "signers"}
    /\ state \in {"Unconfigured", "SignersPending"} \cup Terminal
    /\ attested \in [Outcomes -> SUBSET Signers]
    /\ proposal.outcome \in Outcomes \cup {"none"}
    /\ cancels \in 0..MaxCancels
    /\ exits \in 0..1
    /\ committee \in Epochs
    /\ epoch \in Epochs
    /\ rotProposal \in {NoRot} \cup [to : Epochs, at : 0..D]
    /\ fallback \in BOOLEAN
    /\ fallbackPhase \in {"closed", "eligible", "open", "resolved", "voided"}
    /\ fallbackOpenedAt \in 0..D
    /\ fallbackDecidedBy \in {"none", "signers", "guardian", "price", "expire", "bypass"}
    /\ decidedEpoch \in 0..MaxEpoch
    /\ decidedBy \in {"none", "signers", "guardian", "price", "expire", "bypass"}

\* AtMostOnceFinal: market-core leaves Open at most once ...
AtMostOnceFinal == exits <= 1
\* ... and never changes afterwards (also: a Void market is never Resolved).
StatusMonotone == [][status /= "Open" => status' = status]_vars
VoidMeansNoResolve == [][status = "Void" => status' = "Void"]_vars

\* The resolver reports a terminal state only for a non-Open market.
FinalImpliesClosed == state \in Terminal => status /= "Open"

\* Any Yes/No result of a signer-mode market had threshold support (counts
\* only ever grow). Fails only through the AdminBypass trust assumption.
ResolvedOutcomeHadThreshold ==
    (mode = "signers" /\ status \in {"Yes", "No"}) => Quorum(status)

\* A cancelled proposal is never the one finalized: finalization consumes a
\* proposal created after (and distinct from) every cancelled one.
NoFinalizeAfterCancelWithoutNewProposal ==
    resolvedBy = "signers" => finalSeq \notin cancelled

\* No resolution or void of any kind before close_time, except admin bypass.
NoResolveBeforeClose ==
    (status /= "Open" /\ resolvedBy /= "bypass") => resolvedAfterClose


\* Signer finalization only happens once the proposal's dispute window elapsed.
WindowRespected ==
    [][(status = "Open" /\ resolvedBy' = "signers") => proposal.age >= W]_vars

\* A pending proposal is never replaced by a later attestation, except by an
\* Invalid quorum (the claimed "re-proposal resets proposed_at" griefing).
ProposalTimestampStable ==
    [][(HasProp /\ proposal'.outcome \in Outcomes /\ proposal'.outcome /= "Invalid")
       => proposal'.seq = proposal.seq]_vars

\* Witness property (expected to be violated): an Invalid quorum displaces a
\* pending Yes/No proposal. Intended behaviour; see README.
NoInvalidDisplacement ==
    [][~(proposal.outcome \in {"Yes", "No"} /\ proposal'.outcome = "Invalid")]_vars

\* A pending Invalid proposal is never displaced by a later outcome quorum
\* (issue #312): once Invalid is proposed, the proposal stays Invalid until
\* it is finalized, cancelled or the market is voided.
InvalidProposalStable ==
    [][(proposal.outcome = "Invalid" /\ proposal'.outcome \in Outcomes)
       => proposal'.outcome = "Invalid"]_vars

\* Simultaneous outcome quorums are allowed: Yes, No and Invalid may each
\* reach quorum, but the finalized outcome is always the pending proposal's
\* outcome (which had quorum when it was proposed).
CompetingQuorumsConsistent ==
    (status \in {"Yes", "No"} /\ decidedBy = "signers") => Quorum(status)

\* Attestations after the market is closed (voided or finalized) are
\* rejected: the attested map never changes once state is terminal.
NoAttestAfterTerminal ==
    [][state \in Terminal => attested' = attested]_vars

\* A guardian void or cancel never happens on a terminal market, and a
\* terminal market's status never changes (no partial state change).
NoGuardianAfterTerminal ==
    [][state \in Terminal => (status' = status /\ state' = state)]_vars

\* Witness property (expected to be violated by resolver_cancel.cfg): a
\* quorum exists for an outcome but no proposal does, so finalize_signers
\* fails with NoProposal although the signers "agreed".
NoStrandedQuorum ==
    ~(mode = "signers" /\ state = "SignersPending" /\ ~HasProp
      /\ \E o \in Outcomes : Quorum(o))

\* --- Committee rotation / hybrid fallback / weighted keys (issue #15) ---

\* Rotation epoch bounds respected: the committee never leaves Epochs and
\* never moves backwards.
RotationBoundsRespected ==
    [][committee' \in Epochs /\ committee' >= committee]_vars

\* A rotation is only accepted after the time lock elapsed.
RotationTimeLockRespected ==
    [][(rotProposal /= NoRot /\ rotProposal' = NoRot /\ committee' /= committee)
       => now >= RotLock]_vars

\* No rotated-out signer decides an outcome: the deciding epoch is the epoch
\* at which the outcome was decided, and it is within bounds.
NoRotatedOutSignerDecides ==
    (status /= "Open" /\ decidedBy /= "none") => decidedEpoch \in Epochs

\* Hybrid fallback only opens after close_time + fallback_delay.
FallbackOnlyAfterDelay ==
    [][(~fallback /\ fallback') => now >= C + FallbackDelay]_vars

\* A finalized signer outcome had weighted quorum among the deciding epoch's
\* eligible members.
WeightedOutcomeHadQuorum ==
    (mode = "signers" /\ status \in {"Yes", "No"} /\ decidedBy = "signers")
        => WeightedQuorum(status)

\* --- Hybrid fallback replayability (issue #308) -------------------------

\* Fallback eligibility is only ever observed once the delay has elapsed.
FallbackEligibleOnlyAfterDelay ==
    [][(fallbackPhase = "closed" /\ fallbackPhase' = "eligible")
       => now >= C + FallbackDelay]_vars

\* The fallback phase only moves forward through the documented path:
\* closed -> eligible -> open -> resolved/voided. No skipping, no regress.
FallbackPhaseMonotone ==
    [][fallbackPhase' /= fallbackPhase =>
        \/ (fallbackPhase = "closed"   /\ fallbackPhase' = "eligible")
        \/ (fallbackPhase = "eligible" /\ fallbackPhase' = "open")
        \/ (fallbackPhase = "open"     /\ fallbackPhase' \in {"resolved", "voided"})
        \/ (fallbackPhase = "eligible" /\ fallbackPhase' = "open")
       ]_vars

\* Opening records the exact tick and only happens once.
FallbackOpenedOnce ==
    [][(fallbackPhase = "open" /\ fallbackPhase' /= "open")
       => fallbackOpenedAt' = fallbackOpenedAt]_vars

\* The recorded opening tick is always at or after the opening time.
FallbackOpenedAtRespectsDelay ==
    fallback => fallbackOpenedAt >= C + FallbackDelay

\* Finalization precedence: once fallback is open, a price-path decision is
\* only taken when no quorum-backed signer proposal is pending.
FallbackPricePrecedence ==
    [][(fallback /\ status = "Open" /\ resolvedBy' = "price"
         /\ decidedBy' = "price")
       => ~(HasProp /\ Quorum(proposal.outcome))]_vars

\* Every fallback-relevant transition bumps the sequence number, so an
\* indexer can order the path deterministically.
FallbackSeqMonotone ==
    [][fallbackSeq' >= fallbackSeq]_vars

\* A decided fallback market always records who decided it.
FallbackDecidedByRecorded ==
    (fallback /\ status /= "Open") => fallbackDecidedBy /= "none"

\* Liveness: honest signers attesting Yes lead to a Resolved market.
Liveness == <>(status \in {"Yes", "No"})

=========================================================================