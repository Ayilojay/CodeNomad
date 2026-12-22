# OracleDesk Stellar

OracleDesk Stellar is the agent and payment layer for the OracleDesk network. It
provides the x402 payment flow, agent signing utilities, metrics, and the
payer-facing error taxonomy used to communicate payment outcomes to clients.

## Browser-safe quote and transaction helpers

The SDK exposes a versioned, browser-compatible package of typed quote,
deadline, slippage, and outcome utilities. Generated bindings remain the
interface source of truth: the helpers are thin wrappers over the checked-in
WASM specs and never invent success defaults for invalid input.

### Package surface

- **Quote helpers** — compute and serialize quotes using the generated contract
  types, with explicit rounding behavior matching the contract.
- **Deadline helpers** — derive and validate transaction deadlines from a
  caller-supplied clock; expired or malformed deadlines raise typed errors.
- **Slippage helpers** — apply and validate slippage bounds, rejecting
  out-of-range values instead of clamping silently.
- **Outcome helpers** — map contract results into a typed outcome union; an
  unconfirmed or invalid result is surfaced as an error, never as success.

### Typed errors

Invalid inputs (bad amounts, expired deadlines, out-of-range slippage, or
unparseable contract results) raise typed errors from the package. Callers
should branch on the error type rather than assuming a successful quote or
outcome.

### Minimal browser-safe usage

```ts
import {
  computeQuote,
  applySlippage,
  validateDeadline,
  parseOutcome,
} from "@oracledesk/sdk/quote";

const quote = computeQuote({ amountIn, reserveIn, reserveOut });
const minOut = applySlippage(quote.amountOut, 50); // 50 bps
validateDeadline(deadline, Date.now());
const outcome = parseOutcome(contractResult);
```

The package has no Node-only dependencies and runs without live network
access; all helpers are pure functions over the generated bindings.

### Parity fixtures

Deterministic fixtures compare client quotes and serialization against the
contract behavior, including rounding and invalid-input boundaries. Keep the
generated types aligned with the checked-in WASM specs when regenerating
bindings.

### Validation

Run the focused tests for the changed package without live network access:

```sh
cd oracledesk-stellar && go test ./sdk/...
```

No external prerequisites beyond a local Go toolchain are required; parity
fixtures are deterministic and run offline.

## x402 payer-facing payment error taxonomy

Payers receive a stable, versioned, machine-readable error envelope. The
envelope is versioned via `X402_ERROR_TAXONOMY_VERSION` so clients can pin to a
known contract and detect breaking changes.

### Envelope shape

```jsonc
{
  "taxonomyVersion": "1.0.0",
  "code": "INVALID_PAYMENT",
  "retryable": false,
  "recovery": "Fix the payment payload and resubmit.",
  "message": "The payment could not be validated."
}
```

### Error codes

| Code | Meaning | Retryable | Recovery guidance |
| --- | --- | --- | --- |
| `INVALID_PAYMENT` | Payment payload failed validation (bad signature, malformed fields, wrong amount/asset). | No | Fix the payment payload and resubmit. |
| `DEPENDENCY_UNAVAILABLE` | A required upstream dependency (RPC, verifier, settlement service) is temporarily unavailable. | Yes | Retry with backoff; the request was not settled. |
| `MISSING_TRACE` | The payment references a trace that cannot be found. | No | Supply a valid trace reference or start a new payment. |
| `UNCERTAIN_SETTLEMENT` | Settlement outcome could not be confirmed. | Yes (with caution) | Do **not** assume success. Re-query settlement status before retrying to avoid double-spend. |

### Guarantees

- **No success-shaped fallback.** `UNCERTAIN_SETTLEMENT` is never reported as a
  success. Payers must treat it as unresolved until settlement is confirmed.
- **Redaction.** Payer-facing output never includes stack traces, internal
  identifiers, secrets, or raw upstream payloads. Only the stable fields above
  are exposed.
- **Payment integrity.** Contract verification and payment integrity checks are
  preserved; the taxonomy only describes outcomes, it does not bypass checks.

### Configuration

No additional configuration is required. The taxonomy version is a compile-time
constant; bump it when adding or changing codes or retryability semantics.

### Validation

Run the focused tests for the changed package:

```sh
cd oracledesk-stellar && go test ./agents/core/...
```

Exercise the flow on localnet or with deterministic fixtures. No external
prerequisites beyond a local Go toolchain are required for the unit tests.

## Timelock-admin deployment mode

By default the deployment tooling makes the deployer EOA the admin of each
contract. To hand administration to a timelock, opt in explicitly with the
timelock-admin deployment mode. When selected, the deployer EOA is **not** left
as admin; instead each contract's admin is proposed to the timelock and the
handover is completed through the timelock's accept-admin flow.

### Operator-visible behavior

- **Opt-in only.** Timelock-admin mode is enabled by an explicit flag/config
  value. Without it, the existing deployer-EOA-admin behavior is unchanged.
- **Deterministic and restartable.** Re-running the deployment is idempotent:
  already-proposed and already-accepted handovers are detected and skipped, so
  an interrupted run can be resumed without duplicating proposals.
- **Admin verification.** After deployment, each contract's accepted admin is
  read back and compared against the timelock address. A mismatch fails the run
  with a clear, per-contract error rather than silently succeeding.
- **Machine-readable manifest.** The run emits a manifest recording, per
  contract, the proposed admin, the proposal status, and whether the handover
  was completed. The manifest is the source of truth for verifying the handover.

### Validation

Run the deployment and wiring tests against the local Stellar network:

```sh
cd oracledesk-stellar && go test ./deploy/...
```

Re-run the deployment command to confirm the flow is idempotent and that the
manifest reports completed handovers on the second pass.

## Multisig admin rotation runbook

This runbook covers rotating the admin of each contract and the timelock to a
multisig or smart-account address using the two-step transfer (propose, then
accept). It is written for operators and assumes least privilege: the proposer
only needs the current admin key, and the accepter only needs the new admin key.
No single signer should hold both roles.

### Roles and least privilege

| Role | Holds | Can do |
| --- | --- | --- |
| Current admin | Existing admin key (or timelock) | Propose a new admin, cancel a pending transfer. |
| New admin | Multisig / smart-account address | Accept the pending transfer. |
| Observer | Read-only RPC access | Monitor pending transfers and verify state. |

Keep the current-admin key and the new-admin signer set in separate custody.
The proposer must never be able to accept, and the accepter must never be able
to propose.

### Signer verification (before proposing)

Confirm the destination is the intended multisig or smart account and that its
signer set is correct **before** proposing, because a wrong destination can only
be recovered by the current admin cancelling the pending transfer.

1. Resolve the destination address and confirm it is a multisig or smart
   account, not a single EOA.
2. Verify the signer set and threshold meet policy (e.g. 2-of-3) and that every
   signer key is accounted for and under expected custody.
3. Record the destination address, signer set, and threshold in the change
   ticket so the acceptance step can be checked against it.

### Rotation procedure (per contract and the timelock)

Repeat for each contract and for the timelock itself. Do the timelock last so
that contract handovers can still be cancelled if something goes wrong.

1. **Propose.** From the current admin, propose the new admin address. This
   creates a pending transfer; the current admin remains in control until it is
   accepted.
2. **Monitor.** Confirm the pending transfer is visible and points at the
   expected destination (see monitoring below). Do not proceed until verified.
3. **Accept.** From the new admin (multisig / smart account), accept the pending
   transfer. For a multisig this requires reaching the configured threshold.
4. **Verify.** Read back the contract's admin and confirm it equals the new
   address. A mismatch means the transfer did not complete; investigate before
   continuing.

### Pending-transfer monitoring

- Poll each contract's pending-admin state after proposing and record the
  observed destination and proposal status in the change ticket.
- Alert if a pending transfer exists that no open change ticket references, or
  if a pending transfer's destination differs from the recorded signer set.
- Treat an unexpected pending transfer as an incident: cancel it from the
  current admin and re-verify signer custody before retrying.

### Expiry and recovery

- **Expiry.** A pending transfer that is not accepted within its expiry window
  lapses; the current admin remains in control. If acceptance is delayed past
  expiry, re-propose from the current admin and accept promptly.
- **Safe cancellation.** If the destination is wrong or signer verification
  fails, cancel the pending transfer from the current admin. Cancellation only
  clears the pending transfer; it never changes the active admin, so it is safe
  to perform at any point before acceptance.
- **Recovery after a bad acceptance.** If the wrong address was accepted, the
  new admin must propose and accept a transfer back to the intended address
  using the same two-step flow. Keep the current-admin key available until the
  read-back verification in step 4 succeeds.

### Validation

Validate the procedure against localnet before touching production:

```sh
cd oracledesk-stellar && go test ./deploy/...
```

On localnet, run propose, monitor, accept, and verify for one contract, then
repeat with an intentional expiry and an intentional cancellation to confirm
recovery paths behave as documented.

## Incident and recovery runbook (agent and payment services)

This runbook covers containment, key rotation, pausing, uncertain
transaction/payment reconciliation, state restore, and service resumption for
the agent and payment services. It is written for on-call operators. Every step
is designed to be **restartable**: if a step is interrupted or its outcome is
uncertain, re-run the read-only verification for that step before taking the
next action. Never assume a write succeeded without reading state back.

### Prerequisites (configuration and backups)

Before an incident, confirm the following are in place and recorded in the
service's operations ticket:

- **Configuration.** Service env/config is validated against the typed schema
  (see the deployment/config validation tests). Keep a copy of the last-known
  good config per environment.
- **RPC access.** Read-only RPC endpoints for the target network, plus a
  separate signer path for admin actions. Observers must not hold signer keys.
- **Backups.** A recent, verified backup of service state (database/ledger
  snapshot) and the deployment manifest. Record the backup timestamp and
  checksum; a backup that has not been restore-tested is not a backup.
- **Key custody.** Current admin key, new admin signer set, and service signing
  keys are held separately with documented owners. Rotation follows the
  multisig admin rotation runbook above.
- **Evidence store.** A durable location (incident ticket + log archive) for
  preserving evidence before any destructive action.

### Reversible vs. irreversible actions

| Action | Reversible? | Notes |
| --- | --- | --- |
| Pause a service / contract entrypoint | Yes | Resume after validation. |
| Rotate a service signing key | Yes (with old key retained until verified) | Keep old key until read-back confirms new key works. |
| Cancel a pending admin transfer | Yes | Never changes the active admin. |
| Propose a new admin | Yes | Pending only; cancel to undo. |
| Accept a new admin | **Irreversible** without the new admin's cooperation | Verify destination before accepting. |
| Restore state from backup | **Irreversible** for state written after the backup | Snapshot current state first. |
| Re-submit / settle a payment | **Irreversible** once settled | Reconcile before retrying; never double-submit. |

Treat every irreversible action as requiring a second operator review and a
recorded decision in the incident ticket.

### Failure mode 1: Agent service degraded or misbehaving

- **Observable symptoms.** Elevated error rate or latency on agent endpoints,
  repeated `DEPENDENCY_UNAVAILABLE` responses, failed health checks, or
  unexpected signing activity in logs.
- **Severity / decision points.** Sev2 if errors are isolated and retryable;
  escalate to Sev1 if signing keys may be compromised or payments are affected.
  Decision: can the fault be contained by pausing, or does it require key
  rotation?
- **Owner actions.** (1) Preserve evidence: archive logs and the current config
  before changing anything. (2) Pause the affected agent entrypoint (reversible).
  (3) Verify the dependency (RPC/verifier) is healthy; if it is the cause, wait
  for recovery rather than rotating keys. (4) If key compromise is suspected,
  proceed to key rotation (failure mode 3).
- **Escalation.** Page the service owner; if payments are affected, page the
  payment owner and open a Sev1 incident.
- **Validation of recovery.** Unpause, confirm health checks pass, error rate
  returns to baseline, and a canary request succeeds before declaring resolved.

### Failure mode 2: Payment service paused or refusing payments

- **Observable symptoms.** Payers receive `DEPENDENCY_UNAVAILABLE` or the
  service is intentionally paused; settlement throughput drops to zero.
- **Severity / decision points.** Sev2 while paused intentionally; Sev1 if the
  pause was triggered by an unexpected fault. Decision: is the pause a
  containment action (keep paused until root cause is fixed) or a false alarm
  (resume after verification)?
- **Owner actions.** (1) Confirm the pause is intentional and recorded in the
  ticket. (2) Preserve evidence (logs, recent payment traces). (3) Fix the
  underlying cause. (4) Resume the service (reversible) only after the cause is
  verified resolved.
- **Escalation.** Payment owner; escalate to Sev1 if any payer funds are at risk.
- **Validation of recovery.** A canary payment settles end-to-end and the
  payer-facing taxonomy reports success; no `UNCERTAIN_SETTLEMENT` remains
  unresolved.

### Failure mode 3: Suspected key compromise / key rotation

- **Observable symptoms.** Unexpected signing activity, unauthorized admin
  proposals, or a leaked key reported by a signer.
- **Severity / decision points.** Sev1. Decision: rotate the service signing
  key immediately (reversible if the old key is retained until verified) and,
  if the admin key is affected, rotate admin via the multisig rotation runbook
  (accept step is irreversible — verify destination first).
- **Owner actions.** (1) Preserve evidence: export logs and any pending admin
  transfers before rotating. (2) Pause the affected service to stop further
  signing. (3) Rotate the service signing key; keep the old key disabled but
  retained until read-back confirms the new key is active. (4) If admin is
  affected, cancel any unexpected pending transfer from the current admin, then
  follow the multisig admin rotation runbook. (5) Revoke the compromised key.
- **Escalation.** Security owner and service owner; Sev1 incident.
- **Validation of recovery.** Read back the active key/admin and confirm it
  matches the intended new value; confirm no unexpected pending transfers
  remain; resume and run a canary.

### Failure mode 4: Uncertain transaction or payment settlement

- **Observable symptoms.** Payers receive `UNCERTAIN_SETTLEMENT`; settlement
  status cannot be confirmed; RPC timeouts during submission.
- **Severity / decision points.** Sev2, escalating to Sev1 if funds may be
  double-spent or lost. Decision: **never** assume success or failure —
  reconcile against on-chain state before any retry.
- **Owner actions.** (1) Preserve evidence: record the trace id, payload hash,
  and all submission attempts. (2) Re-query settlement status using the trace
  id until a definitive outcome is observed. (3) If confirmed settled, mark
  resolved and do **not** retry. (4) If confirmed not settled, retry once with
  backoff. (5) If still uncertain, pause the payment service and escalate.
- **Escalation.** Payment owner; Sev1 if reconciliation cannot reach a
  definitive outcome.
- **Validation of recovery.** Every affected trace has a definitive settled or
  failed status recorded; no duplicate settlement exists for the same trace.

### Failure mode 5: State corruption / state restore

- **Observable symptoms.** Service state inconsistent with on-chain state,
  failed integrity checks, or a bad deployment manifest.
- **Severity / decision points.** Sev1. Decision: restore from backup is
  **irreversible** for state written after the backup — snapshot current state
  first and get second-operator review.
- **Owner actions.** (1) Preserve evidence: snapshot the current (corrupt)
  state and logs. (2) Pause the service. (3) Identify the last verified backup
  (timestamp + checksum). (4) Restore state from that backup. (5) Reconcile
  restored state against on-chain state before resuming.
- **Escalation.** Service owner and data owner; Sev1 incident.
- **Validation of recovery.** Integrity checks pass, restored state matches
  on-chain state, and a canary request succeeds after resumption.

### Failure mode 6: Service resumption after an incident

- **Observable symptoms.** Service is paused or degraded following containment.
- **Severity / decision points.** Decision: only resume once the root cause is
  fixed and recovery validation for the triggering failure mode has passed.
- **Owner actions.** (1) Confirm all containment actions are complete and
  evidence is preserved. (2) Confirm the triggering failure mode's validation
  passed. (3) Resume the service (reversible). (4) Run a canary request and
  monitor error rate and settlement throughput. (5) If regressions appear,
  re-pause and return to the relevant failure mode.
- **Escalation.** Service owner; reopen the incident if regressions appear.
- **Validation of recovery.** Canary succeeds, metrics return to baseline, and
  the incident ticket records the decision and evidence.

### Evidence preservation

Before any destructive or irreversible action, preserve: service logs, the
current config, the deployment manifest, pending admin transfers, and the trace
ids of any uncertain payments. Store them in the incident ticket and log
archive so post-incident review can reconstruct the timeline.

### Validation of this runbook

Validate the runbook against deterministic failure scenarios or localnet
exercises before relying on it in production:

```sh
cd oracledesk-stellar && go test ./agents/core/... ./deploy/...
```

On localnet, exercise at least: pausing and resuming a service, an uncertain
payment reconciled to a definitive outcome, a key rotation with read-back
verification, and a state restore from a verified backup. Record the results in
the operations ticket. The focused package test/build is run in CI; for
deployment-specific behavior, verify on localnet or with deterministic fixtures
before testnet use.
