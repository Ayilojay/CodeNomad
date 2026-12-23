# x402 Payment Facilitators

This document covers supported facilitators, network IDs, environment
variables, payer testing, settlement risks, and a readiness checklist for
the OracleDesk x402 payment layer.

---

## Supported facilitators

Only `@x402/stellar` (version **2.26.0**, pinned in `x402/package.json`) is
supported. No other facilitator implementations are tested or endorsed; their
URLs and endpoints must not be hardcoded into application code or committed to
this repository.

The facilitator URL is configured at runtime via the `$X402_FACILITATOR_URL`
environment variable (see below). Using a hardcoded URL in source code bypasses
the environment-specific configuration and must be treated as a defect.

---

## Network IDs

Two network identifiers are valid values for `accepted.network`. Any other
value is rejected by `paymentIdentity()` with the error
_"Unsupported payment network"_:

| `accepted.network` value | Stellar network | Network passphrase |
|---|---|---|
| `stellar:testnet` | Testnet | `Test SDF Network ; September 2015` |
| `stellar:pubnet` | Mainnet (pubnet) | `Public Global Stellar Network ; September 2015` |

---

## Environment variables

| Variable | Required | Purpose | Default |
|---|---|---|---|
| `X402_FACILITATOR_URL` | **Yes** | Base URL of the `@x402/stellar` facilitator endpoint. Example: `https://facilitator.example.com`. Do not embed a path; the client appends `/pay` and `/verify`. | None — must be set explicitly. |
| `X402_NETWORK` | **Yes** | Network identifier. Must be `stellar:testnet` or `stellar:pubnet`. | None — must be set explicitly. |
| `X402_PAY_TO` | **Yes** | The Stellar public key (`G...`) to receive payments. Must NOT be an agent or admin signing key. Never log this value. | None — must be set explicitly. |
| `X402_ASSET` | No | Asset code for payments (e.g. `USDC`). | `USDC` |
| `X402_MAX_TIMEOUT_SECONDS` | No | Maximum seconds a payment is considered valid after issuance. Must be a positive integer. | `60` |

> **Security**: `$X402_PAY_TO` is a public key, not a secret — but it must
> never appear in operational logs, debug output, or error responses returned
> to payers, because it leaks treasury topology. The redaction rules in
> `agents/core/redact.ts` cover payment-payload fields via the
> `PAYMENT_PAYLOAD_KEY` pattern; apply `redact()` before serializing any
> log entry that could contain payment state.

---

## Payer testing

Use Stellar testnet accounts. Never use mainnet keys for testing.

1. Create a testnet account via the Stellar Laboratory account creator
   (`https://laboratory.stellar.org/#account-creator?network=test`) or the
   Friendbot faucet (`https://friendbot.stellar.org/?addr=$PUBLIC_KEY`).
2. Fund it with test XLM (available from the faucet above).
3. Set `X402_NETWORK=stellar:testnet` and point `$X402_FACILITATOR_URL` at a
   testnet facilitator endpoint (do not use a mainnet URL for tests).
4. Verify a payment end-to-end using the payment ledger:
   - Confirm the payment enters `verifying` state on `ledger.claim(...)`.
   - Confirm it transitions to `settling` on `ledger.transition(...)`.
   - Confirm it reaches `settled` with a valid `settlementTx` hash.
   - If `reconcileStuck(0)` returns > 0, there are stuck payments from prior
     runs; resolve them before proceeding.

---

## Settlement risks

### 1. `indeterminate` state — uncertain settlement

A payment may reach `indeterminate` when the RPC call to the facilitator
times out after the transaction was sent but before confirmation was
received. This is **not** a failure — the transaction may have landed.

**Risk**: if the system auto-retries an `indeterminate` payment without first
verifying the transaction hash on-chain, it risks a double-spend.

**Mitigation**:
- Call `ledger.reconcileStuck(olderThanMs)` on startup to surface stuck
  entries.
- An `indeterminate` entry cannot transition to `settling` again
  (`LedgerConflict` is thrown). The transition must be to a resolved state
  (`settled` or `failed`) only after a human operator verifies the ledger hash
  for the original `entry.traceHash` on the Stellar network explorer. Only the
  operator — never automated code — may move a payment out of `indeterminate`.
- Never surface an `indeterminate` entry to the payer as `settled` or
  `failed`. Report `indeterminate` and direct the operator to inspect the
  ledger before reprocessing.

### 2. Double-spend on blind retry

Retrying a payment without checking its current state in the ledger risks
charging the payer twice. The `MemoryPaymentLedger` and `SqlitePaymentLedger`
implement compare-and-swap (CAS) semantics: `transition()` throws
`LedgerConflict` if the entry's current state does not match the `from` list,
preventing concurrent or replayed transitions.

**Risk**: calling `reconcileStuck` to clear `indeterminate` entries and then
blindly resubmitting them can result in duplicate charges if the original
transaction landed.

**Mitigation**: always load the current entry via `ledger.get(paymentId)` and
check its state before calling `transition()`. Never call `transition()` on a
payment in `indeterminate`, `settled`, or `failed` state without first
confirming on-chain status.

### 3. Clock skew

If the server's wall-clock time differs from the Stellar ledger's time by more
than `X402_MAX_TIMEOUT_SECONDS` seconds, a valid payment may be rejected as
expired, or an expired payment may be accepted.

**Mitigation**: synchronize the server clock (NTP). The recommended
`X402_MAX_TIMEOUT_SECONDS` is 60s, which tolerates ≤ 30s of clock skew.
For tighter security set it lower; for high-latency environments set it higher.

---

## Readiness checklist

Complete every item before accepting live payments.

- [ ] `X402_NETWORK` is set and matches the deployed contract network
  (`stellar:testnet` for testnet, `stellar:pubnet` for mainnet).

- [ ] `X402_PAY_TO` public key is set and is **not** the agent signing key,
  the treasury admin key, or the deployment key. It must be a dedicated
  receiving address.

- [ ] The payment ledger (`SqlitePaymentLedger` or equivalent) is on a durable
  volume (not `/tmp`). Confirm the file exists and is accessible:

  ```sh
  ls -la "${X402_LEDGER_PATH:-./x402-ledger.sqlite}"
  ```

- [ ] `reconcileStuck(0)` has been run and returns 0 (no stuck payments before
  first start). Any non-zero result means prior stuck payments require manual
  review before the service accepts new traffic.

- [ ] The `@x402/stellar` facilitator endpoint is reachable:

  ```sh
  curl -s "$X402_FACILITATOR_URL/health"
  ```

  **Expected**: HTTP 200. A failure means the facilitator is unreachable or
  misconfigured; payments will fail with `DEPENDENCY_UNAVAILABLE`.

- [ ] Payment taxonomy is in effect. Test a known-invalid payment (e.g. a
  missing or wrong-network transaction) and confirm the response includes an
  `error.code` from the stable taxonomy:

  | Code | Meaning |
  |---|---|
  | `VERIFICATION_FAILED` | On-chain verification failed (trace not found, amount mismatch). |
  | `TRACE_NOT_FOUND` | The trace hash does not exist in the reasoning registry. |
  | `PAYMENT_EXPIRED` | The payment's time-bound passed before it was processed. |
  | `DEPENDENCY_UNAVAILABLE` | A required upstream service (RPC, facilitator, registry) is unreachable. |
  | `MALFORMED_PAYLOAD` | The payment payload is structurally invalid (missing fields, wrong network). |

- [ ] No paid operation is committed before verification: confirm
  `payment-coordinator.ts` calls `verify()` before
  `ledger.transition(id, ["verifying"], "settling")`. The payment-verification
  tests assert this invariant; run them to confirm:

  ```sh
  cd x402 && npm test
  ```

- [ ] Credentials and payment payloads are redacted from logs: run `npm test`
  and grep for `paymentResponseHeader` or `transaction` in stdout — expect no
  matches:

  ```sh
  cd x402 && npm test 2>&1 | grep -E "paymentResponseHeader|Bearer [A-Za-z0-9]" \
    && echo "FAIL: secrets in logs" || echo "OK: no secrets in logs"
  ```
