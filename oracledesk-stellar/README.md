# OracleDesk Stellar

OracleDesk Stellar provides the x402 payment-gated HTTP surface for the OracleDesk agents. This document records the transport hardening defaults and the compatibility policy for the published OpenAPI contract.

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

The x402 server applies the following limits and defaults to every request. They are enforced before any payment verification or settlement logic runs.

### Request body limits

- Maximum request body size: **1 MiB** (`1024 * 1024` bytes).
- Oversized payloads are rejected with HTTP `413` and the stable error envelope:

```json
{
  "error": {
    "code": "payload_too_large",
    "message": "Request body exceeds the configured maximum size."
  }
}
```

### Timeouts

- Request read timeout: **15s**.
- Response write timeout: **30s**.
- Idle keep-alive timeout: **60s**.
- Upstream/payment verification timeout: **10s**.

Requests that exceed a timeout fail with the stable error envelope (`code: "request_timeout"`, HTTP `408` or `504` depending on the stage).

### Secure response headers

Every x402 response includes:

| Header | Value |
| --- | --- |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `no-referrer` |
| `Cache-Control` | `no-store` |

### Trusted-proxy policy

Forwarded headers (`X-Forwarded-For`, `X-Forwarded-Proto`, `Forwarded`) are **only** honored when the immediate peer address matches the configured trusted-proxy allowlist (`X402_TRUSTED_PROXIES`, comma-separated CIDRs or IPs). When the peer is not trusted, forwarded headers are ignored and the direct socket address/protocol is used. This prevents client-supplied forwarding headers from spoofing the client identity or scheme.

### Method handling

Unsupported HTTP methods are rejected with HTTP `405` and an `Allow` header **before** payment verification or settlement is attempted. The x402 endpoints accept only the methods documented in the OpenAPI schema (e.g. `POST` for payment submission, `GET` for resource retrieval).

## OpenAPI contract and compatibility policy

- The published OpenAPI schema is the source of truth for routes, error envelopes, constraints, and pagination.
- **Additive changes** (new optional fields, new routes, new error codes) are backward compatible and may ship in minor versions.
- **Breaking changes** (removing/renaming fields, tightening constraints, changing error shapes, changing pagination semantics) require a major version bump and a deprecation window of at least one minor release.
- Deprecated fields/routes are marked `deprecated: true` in the schema and documented in the changelog before removal.
- All failures use the documented stable error envelope: `{ "error": { "code": string, "message": string } }`.

## Validation

Contract and compatibility tests are network-independent and deterministic in CI. Run the focused test command for the changed package:

```bash
# from the repository root
npm test --workspace oracledesk-stellar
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
