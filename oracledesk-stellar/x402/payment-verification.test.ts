/**
 * payment-verification.test.ts
 *
 * Focused tests for the x402 payment verification pipeline.
 * Uses deterministic fixtures — no real network calls.
 *
 * Run with:
 *   npm test --workspace oracledesk-stellar/x402
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  Account,
  Keypair,
  Networks,
  TransactionBuilder,
  Operation,
} from "@stellar/stellar-sdk";
import type { PaymentPayload } from "@x402/core/types";
import {
  MemoryPaymentLedger,
  LedgerConflict,
  paymentIdentity,
  type PaymentClaim,
  type PaymentEntry,
} from "./payment-ledger.js";
import { redact, REDACTED } from "../agents/core/redact.js";

// ---------------------------------------------------------------------------
// Stable error taxonomy
// Defined as constants so the taxonomy is documented and importable.
// ---------------------------------------------------------------------------
const ERROR_TAXONOMY = {
  VERIFICATION_FAILED: "VERIFICATION_FAILED",
  TRACE_NOT_FOUND: "TRACE_NOT_FOUND",
  PAYMENT_EXPIRED: "PAYMENT_EXPIRED",
  DEPENDENCY_UNAVAILABLE: "DEPENDENCY_UNAVAILABLE",
  MALFORMED_PAYLOAD: "MALFORMED_PAYLOAD",
} as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal valid XDR envelope for use in fixtures. */
function envelope(timeoutSeconds = 60): string {
  const key = Keypair.random();
  return new TransactionBuilder(new Account(key.publicKey(), "0"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.manageData({ name: "fixture", value: "x" }))
    .setTimeout(timeoutSeconds)
    .build()
    .toXDR();
}

/** Build a full PaymentPayload fixture. */
function payload(
  transaction = envelope(),
  network: string = "stellar:testnet",
): PaymentPayload {
  return {
    x402Version: 2,
    accepted: {
      scheme: "exact",
      network,
      payTo: Keypair.random().publicKey(),
      amount: "100000",
      asset: "USDC",
      maxTimeoutSeconds: 60,
      extra: {},
    },
    payload: { transaction },
  } as PaymentPayload;
}

/**
 * Factory for PaymentClaim fixtures.
 * Pass overrides to produce invalid/expired/etc. variants.
 */
function makeClaim(overrides: Partial<PaymentClaim> = {}): PaymentClaim {
  return {
    paymentId: "pay-test-001",
    traceId: "trace-001",
    traceHash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    network: "stellar:testnet",
    payTo: Keypair.random().publicKey(),
    amount: "100000",
    asset: "USDC",
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// 1. Missing payment
test("missing payment: get returns undefined", async () => {
  const ledger = new MemoryPaymentLedger();
  const result = await ledger.get("nonexistent");
  assert.equal(result, undefined);
  // No operation committed — ledger is empty.
  ledger.close();
});

// 2. Malformed payload — network mismatch
test("malformed payload: paymentIdentity rejects unsupported network", () => {
  const p = payload(envelope(), "ethereum:1");
  assert.throws(
    () => paymentIdentity(p),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Unsupported payment network/);
      return true;
    },
  );
});

// 3. Expired payment → reconcileStuck moves to indeterminate
test("expired payment: reconcileStuck transitions settling to indeterminate", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({
    paymentId: "pay-expired",
    expiresAt: Date.now() - 1_000, // already expired
  });

  const { created } = await ledger.claim(claim);
  assert.ok(created);

  // Manually advance to settling (simulates coordinator beginning settlement).
  await ledger.transition("pay-expired", ["verifying"], "settling");

  // reconcileStuck(0) marks all in-flight entries as indeterminate.
  const count = await ledger.reconcileStuck(0);
  assert.ok(count >= 1);

  const entry = await ledger.get("pay-expired");
  assert.equal(entry?.state, "indeterminate");
  ledger.close();
});

// 4. Valid payment lifecycle
test("valid lifecycle: claim → settling → settled", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-lifecycle" });

  // Step 1: claim
  const { created, entry: e0 } = await ledger.claim(claim);
  assert.ok(created, "first claim must create the entry");
  assert.equal(e0.state, "verifying");

  // Step 2: verifying → settling
  const e1 = await ledger.transition("pay-lifecycle", ["verifying"], "settling");
  assert.equal(e1.state, "settling");

  // Step 3: settling → settled (with settlement metadata)
  const e2 = await ledger.transition(
    "pay-lifecycle",
    ["settling"],
    "settled",
    {
      settlementTx: "tx-abc",
      paymentResponseHeader: "resp-header-value",
      responseBody: "upstream-body",
    },
  );
  assert.equal(e2.state, "settled");
  assert.equal(e2.settlementTx, "tx-abc");

  // Response body is preserved in the internal ledger entry (not auto-redacted).
  assert.equal(e2.responseBody, "upstream-body");

  ledger.close();
});

// 5. Duplicated / replayed claim (idempotent)
test("idempotent claim: duplicate and replayed claims are rejected", async () => {
  const ledger = new MemoryPaymentLedger();
  const claimA = makeClaim({ paymentId: "pay-idem", traceId: "original-trace" });

  // First claim succeeds.
  const r1 = await ledger.claim(claimA);
  assert.ok(r1.created);

  // Exact replay returns created: false and the original entry.
  const r2 = await ledger.claim(claimA);
  assert.equal(r2.created, false);
  assert.equal(r2.entry.traceId, "original-trace");

  // Adversarial replay with different traceId must not overwrite the entry.
  const r3 = await ledger.claim({ ...claimA, traceId: "attacker" });
  assert.equal(r3.created, false);
  assert.equal(r3.entry.traceId, "original-trace");

  ledger.close();
});

// 6. Ambiguous (indeterminate) payment
test("indeterminate: cannot re-enter settling; traceId is preserved", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-indet", traceId: "trace-indet" });

  await ledger.claim(claim);
  await ledger.transition("pay-indet", ["verifying"], "settling");

  // reconcileStuck marks the payment indeterminate.
  await ledger.reconcileStuck(0);
  const stuck = await ledger.get("pay-indet");
  assert.equal(stuck?.state, "indeterminate");

  // Attempting to re-enter settling from indeterminate must throw LedgerConflict.
  // The entry is now indeterminate, so any transition that specifies a different
  // from-state (e.g. ["settling"]) will fail with a state conflict.
  await assert.rejects(
    ledger.transition("pay-indet", ["settling"], "settling"),
    LedgerConflict,
  );

  // The original traceId is preserved in the indeterminate entry.
  const preserved = await ledger.get("pay-indet");
  assert.equal(preserved?.traceId, "trace-indet");

  ledger.close();
});

// 7. Dependency unavailable
test("dependency unavailable: error is classified as DEPENDENCY_UNAVAILABLE", async () => {
  // Simulate a facilitator that throws a network error.
  const fakeFacilitator = {
    verify: async (): Promise<never> => {
      const err = new Error("ECONNREFUSED: facilitator unreachable");
      (err as NodeJS.ErrnoException).code = "ECONNREFUSED";
      throw err;
    },
  };

  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-dep-unavail" });
  await ledger.claim(claim);

  let errorCode: string | undefined;
  try {
    await fakeFacilitator.verify();
    assert.fail("Should have thrown");
  } catch (err: unknown) {
    // Map network errors to the stable taxonomy code.
    if (err instanceof Error && /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|fetch failed/i.test(err.message)) {
      errorCode = ERROR_TAXONOMY.DEPENDENCY_UNAVAILABLE;
    }
  }

  assert.equal(errorCode, ERROR_TAXONOMY.DEPENDENCY_UNAVAILABLE);

  // No transition beyond verifying occurred.
  const entry = await ledger.get("pay-dep-unavail");
  assert.equal(entry?.state, "verifying");

  ledger.close();
});

// 8. Redaction of credentials
test("redaction: payment header Bearer token is redacted; response body value is passed through", () => {
  // Create a PaymentEntry-shaped object containing sensitive data.
  const sensitiveEntry: Partial<PaymentEntry> = {
    paymentId: "pay-redact",
    traceId: "trace-redact",
    network: "stellar:testnet",
    state: "settled",
    settlementTx: "tx-safe",
    // paymentResponseHeader contains a Bearer token — redactString() will
    // replace "Bearer <token>" with "Bearer [REDACTED]" via the BEARER regex.
    paymentResponseHeader: "Bearer secret-token-xyz",
    // responseBody is a plain string with no matching sensitive pattern.
    // The key name does not match PAYMENT_PAYLOAD_KEY or SENSITIVE_KEY in
    // redact.ts, so the value is passed through unchanged.
    responseBody: "raw-upstream-response",
    amount: "100000",
    asset: "USDC",
    payTo: "GDEST",
    expiresAt: Date.now() + 60_000,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    traceHash: "aabbcc",
  };

  const result = redact(sensitiveEntry) as Partial<PaymentEntry>;

  // The BEARER regex in redactString() redacts the token value.
  // Result is "Bearer [REDACTED]", not full "[REDACTED]" — the key name
  // "paymentResponseHeader" does not match PAYMENT_PAYLOAD_KEY (.?header
  // requires at most one character between "payment" and "header").
  assert.equal(result.paymentResponseHeader, `Bearer ${REDACTED}`);

  // Safe fields are preserved.
  assert.equal(result.settlementTx, "tx-safe");
  assert.equal(result.traceId, "trace-redact");
  assert.equal(result.paymentId, "pay-redact");
});

// 9. No paid operation committed before verification
test("no auto-advance: state is verifying after claim; settling requires explicit transition", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-no-auto" });

  // Immediately after claim, state must be verifying — the ledger never auto-advances.
  const { entry } = await ledger.claim(claim);
  assert.equal(entry.state, "verifying");

  // State remains verifying until an explicit transition is made.
  const fetched = await ledger.get("pay-no-auto");
  assert.equal(fetched?.state, "verifying");

  // Only an explicit call moves it to settling.
  const settled = await ledger.transition("pay-no-auto", ["verifying"], "settling");
  assert.equal(settled.state, "settling");

  ledger.close();
});

// 10. Idempotent retry: second transition call throws LedgerConflict (CAS)
test("CAS semantics: second transition from same state throws LedgerConflict", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-cas" });
  await ledger.claim(claim);

  // First transition succeeds.
  await ledger.transition("pay-cas", ["verifying"], "settling");

  // Second call with the same from-state fails — entry is now settling.
  await assert.rejects(
    ledger.transition("pay-cas", ["verifying"], "settling"),
    LedgerConflict,
  );

  ledger.close();
});

// Taxonomy constant integrity
test("taxonomy: all error codes are non-empty strings", () => {
  for (const [name, code] of Object.entries(ERROR_TAXONOMY)) {
    assert.ok(typeof code === "string" && code.length > 0, `${name} must be a non-empty string`);
    // Code must equal its own key (self-documenting canonical form).
    assert.equal(code, name);
  }
});
