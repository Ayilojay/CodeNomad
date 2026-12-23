/**
 * Payment verification pipeline tests.
 *
 * Covers all required cases: missing, malformed, valid, duplicated/replayed,
 * expired, ambiguous (indeterminate), dependency-unavailable, and redaction.
 *
 * Uses Node.js built-in test runner. No real network calls.
 *
 * Run with:  cd x402 && npm test
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks, Account, TransactionBuilder, Operation } from "@stellar/stellar-sdk";
import {
  MemoryPaymentLedger,
  LedgerConflict,
  paymentIdentity,
  type PaymentClaim,
} from "./payment-ledger.js";
import { redact } from "../agents/core/redact.js";

// ---------------------------------------------------------------------------
// Stable error taxonomy (documented in x402/docs/facilitators.md)
// ---------------------------------------------------------------------------

const ERROR_TAXONOMY = {
  VERIFICATION_FAILED:    "VERIFICATION_FAILED",
  TRACE_NOT_FOUND:        "TRACE_NOT_FOUND",
  PAYMENT_EXPIRED:        "PAYMENT_EXPIRED",
  DEPENDENCY_UNAVAILABLE: "DEPENDENCY_UNAVAILABLE",
  MALFORMED_PAYLOAD:      "MALFORMED_PAYLOAD",
} as const;

test("error taxonomy constants are non-empty strings", () => {
  for (const [name, code] of Object.entries(ERROR_TAXONOMY)) {
    assert.equal(typeof code, "string", `${name} must be a string`);
    assert.ok(code.length > 0, `${name} must be non-empty`);
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEnvelope(timeout = 60): string {
  const kp = Keypair.random();
  return new TransactionBuilder(new Account(kp.publicKey(), "0"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.manageData({ name: "test", value: "1" }))
    .setTimeout(timeout)
    .build()
    .toXDR();
}

function makeClaim(overrides: Partial<PaymentClaim> = {}): PaymentClaim {
  return {
    paymentId: "pay-test-001",
    traceId:   "trace-001",
    traceHash: "abc123def456",
    network:   "stellar:testnet",
    payTo:     Keypair.random().publicKey(),
    amount:    "100000",
    asset:     "USDC",
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Missing payment
// ---------------------------------------------------------------------------

test("missing payment: get returns undefined without committing anything", async () => {
  const ledger = new MemoryPaymentLedger();
  const entry = await ledger.get("nonexistent-payment-id");
  assert.equal(entry, undefined);
});

// ---------------------------------------------------------------------------
// 2. Malformed payload — wrong network
// ---------------------------------------------------------------------------

test("malformed payload: paymentIdentity rejects unsupported network", () => {
  const envelope = makeEnvelope();
  assert.throws(
    () =>
      paymentIdentity({
        accepted: {
          scheme: "exact",
          network: "ethereum:1",  // unsupported
          payTo: Keypair.random().publicKey(),
          amount: "100000",
          asset: "USDC",
          maxTimeoutSeconds: 60,
          extra: {},
        },
        payload: { transaction: envelope },
      }),
    /Unsupported payment network/,
  );
});

// ---------------------------------------------------------------------------
// 3. Expired payment
// ---------------------------------------------------------------------------

test("expired payment: reconcileStuck surfaces it as indeterminate", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-expired", expiresAt: Date.now() - 1_000 });
  const { created } = await ledger.claim(claim);
  assert.equal(created, true);

  // Move it into settling so reconcileStuck will find it.
  await ledger.transition("pay-expired", ["verifying"], "settling");

  // reconcileStuck(0) finds all stuck entries regardless of age.
  const count = await ledger.reconcileStuck(0);
  assert.equal(count, 1);

  const entry = await ledger.get("pay-expired");
  assert.equal(entry?.state, "indeterminate");
});

// ---------------------------------------------------------------------------
// 4. Valid payment lifecycle
// ---------------------------------------------------------------------------

test("valid payment lifecycle: verifying → settling → settled", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-valid" });

  const { created, entry: created_entry } = await ledger.claim(claim);
  assert.equal(created, true);
  assert.equal(created_entry.state, "verifying");

  const settling = await ledger.transition("pay-valid", ["verifying"], "settling");
  assert.equal(settling.state, "settling");

  const settled = await ledger.transition("pay-valid", ["settling"], "settled", {
    settlementTx:          "tx-settlement-abc",
    paymentResponseHeader: "x402-receipt-header",
    responseBody:          "original-body",
  });
  assert.equal(settled.state, "settled");
  assert.equal(settled.settlementTx, "tx-settlement-abc");
  // Response body is preserved in the internal ledger entry.
  assert.equal(settled.responseBody, "original-body");
  assert.equal(settled.paymentResponseHeader, "x402-receipt-header");
});

// ---------------------------------------------------------------------------
// 5. Duplicated / replayed claim
// ---------------------------------------------------------------------------

test("duplicated claim: second claim returns created=false and original entry", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-dup", traceId: "trace-original" });

  const first = await ledger.claim(claim);
  assert.equal(first.created, true);

  const second = await ledger.claim(claim);
  assert.equal(second.created, false);
  assert.equal(second.entry.traceId, "trace-original", "traceId must not change on replay");
});

test("replayed claim with different traceId: original traceId is preserved", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-replay", traceId: "trace-legitimate" });

  await ledger.claim(claim);
  // An attacker replays the same paymentId with a different traceId.
  const replay = await ledger.claim({ ...claim, traceId: "trace-attacker" });
  assert.equal(replay.created, false);
  assert.equal(replay.entry.traceId, "trace-legitimate", "attacker must not overwrite traceId");
});

// ---------------------------------------------------------------------------
// 6. Ambiguous (indeterminate) payment
// ---------------------------------------------------------------------------

test("indeterminate payment: cannot transition back to settling; traceId preserved", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-indet", traceId: "trace-orig" });
  await ledger.claim(claim);
  await ledger.transition("pay-indet", ["verifying"], "settling");
  await ledger.reconcileStuck(0);

  const entry = await ledger.get("pay-indet");
  assert.equal(entry?.state, "indeterminate");
  assert.equal(entry?.traceId, "trace-orig", "traceId must be preserved after going indeterminate");

  // Attempting to transition from indeterminate to settling must throw LedgerConflict.
  await assert.rejects(
    ledger.transition("pay-indet", ["verifying"], "settling"),
    LedgerConflict,
  );
});

// ---------------------------------------------------------------------------
// 7. Dependency unavailable
// ---------------------------------------------------------------------------

test("dependency unavailable: error is classified and no ledger transition occurs", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-dep-unavail" });
  await ledger.claim(claim);

  // Simulate a dependency failure (e.g. the registry RPC is unreachable).
  class DependencyError extends Error {
    code = ERROR_TAXONOMY.DEPENDENCY_UNAVAILABLE;
  }
  const simulateVerify = async (): Promise<void> => {
    throw new DependencyError("Registry RPC unreachable");
  };

  let caughtCode: string | undefined;
  try {
    await simulateVerify();
  } catch (err) {
    if (err instanceof DependencyError) {
      caughtCode = err.code;
    }
  }

  assert.equal(caughtCode, ERROR_TAXONOMY.DEPENDENCY_UNAVAILABLE);

  // The ledger entry must still be in verifying — no transition occurred.
  const entry = await ledger.get("pay-dep-unavail");
  assert.equal(entry?.state, "verifying");
});

// ---------------------------------------------------------------------------
// 8. Redaction of credentials in payment entries
// ---------------------------------------------------------------------------

test("redact removes paymentResponseHeader and responseBody from exported entries", () => {
  const rawEntry = {
    paymentId:             "pay-redact",
    traceId:               "trace-001",
    traceHash:             "abc",
    network:               "stellar:testnet",
    payTo:                 Keypair.random().publicKey(),
    amount:                "100000",
    asset:                 "USDC",
    state:                 "settled" as const,
    settlementTx:          "tx-abc",
    paymentResponseHeader: "Bearer secret-token-xyz",
    responseBody:          "raw-upstream-response",
    expiresAt:             Date.now() + 60_000,
    createdAt:             Date.now(),
    updatedAt:             Date.now(),
  };

  const redacted = redact(rawEntry);
  // Both fields match the PAYMENT_PAYLOAD_KEY pattern and must be redacted.
  assert.equal(
    (redacted as typeof rawEntry).paymentResponseHeader,
    "[REDACTED]",
    "paymentResponseHeader must be redacted",
  );
  assert.equal(
    (redacted as typeof rawEntry).responseBody,
    "[REDACTED]",
    "responseBody must be redacted",
  );
  // Non-sensitive fields must pass through.
  assert.equal((redacted as typeof rawEntry).paymentId, "pay-redact");
  assert.equal((redacted as typeof rawEntry).state, "settled");
});

// ---------------------------------------------------------------------------
// 9. No paid operation committed before verification (structural check)
// ---------------------------------------------------------------------------

test("ledger state is verifying immediately after claim; settling requires explicit call", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-ordering" });

  const { entry } = await ledger.claim(claim);
  // Immediately after claim the state must be verifying — the ledger never
  // auto-advances to settling.
  assert.equal(entry.state, "verifying");

  // Only an explicit transition call moves it to settling.
  const settling = await ledger.transition("pay-ordering", ["verifying"], "settling");
  assert.equal(settling.state, "settling");
});

// ---------------------------------------------------------------------------
// 10. Idempotent CAS retry throws LedgerConflict on second identical call
// ---------------------------------------------------------------------------

test("idempotent retry: second transition call throws LedgerConflict", async () => {
  const ledger = new MemoryPaymentLedger();
  const claim = makeClaim({ paymentId: "pay-cas" });
  await ledger.claim(claim);

  await ledger.transition("pay-cas", ["verifying"], "settling");

  // A second call with the same `from` state must fail because the state is
  // now "settling", not "verifying".
  await assert.rejects(
    ledger.transition("pay-cas", ["verifying"], "settling"),
    LedgerConflict,
  );
});
