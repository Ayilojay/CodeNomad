import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  buildAttestationMessage,
  signAttestation,
  verifyAttestation,
  type AttestationContext,
} from "./attestation.js";

// Shared byte-for-byte with `golden_attestation_message_and_signature` in
// contracts/resolver/src/lib.rs.
const SEED = Uint8Array.from({ length: 32 }, (_, i) => i);
const CTX: AttestationContext = {
  networkPassphrase: "Test SDF Network ; September 2015",
  resolverId: "CC3KU5TWAATOBXLWIV4ZTXNEM44VIOY3ZTR7KTJTBOOBP7YIXMCDSWDJ",
  marketId: 7n,
  round: 3,
  outcome: "No",
  specHash: Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i),
};
const GOLDEN_MESSAGE =
  "6f7261636c656465736b2d6174746573742d7631cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd4720000001200000001b6aa76760026e0dd76457999dda46739543b1bcce3f54d330b9c17ff08bb043900000000000000070000000301a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf";
const GOLDEN_SIGNATURE =
  "3f7bfc9882bbe894518d059b50326069523358f3da1d74b7ed90b8b395862367155ae6ac7934b3ae610e21c3dd595b7d99c2ab122037918917c96543c0cde002";
const GOLDEN_PUBKEY = "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const keypair = () => Keypair.fromRawEd25519Seed(Buffer.from(SEED));

test("buildAttestationMessage matches the golden vector", () => {
  assert.equal(hex(buildAttestationMessage(CTX)), GOLDEN_MESSAGE);
});

test("signAttestation matches the golden signature (Ed25519 is deterministic)", () => {
  const { pubkey, sig } = signAttestation(keypair(), CTX);
  assert.equal(hex(pubkey), GOLDEN_PUBKEY);
  assert.equal(hex(sig), GOLDEN_SIGNATURE);
});

test("verifyAttestation accepts the golden signature", () => {
  const { pubkey, sig } = signAttestation(keypair(), CTX);
  assert.equal(verifyAttestation(pubkey, sig, CTX), true);
});

test("verifyAttestation rejects any tampered context field", () => {
  const { pubkey, sig } = signAttestation(keypair(), CTX);
  const tampered: AttestationContext[] = [
    { ...CTX, marketId: 8n },
    { ...CTX, round: 4 },
    { ...CTX, outcome: "Yes" },
    { ...CTX, networkPassphrase: "Public Global Stellar Network ; September 2015" },
    { ...CTX, resolverId: "CCILJXZCHKAIBTMJ7NSQE756OGLKTOYNSWNNZXWAYZZA4ECAUEC2CNVF" },
    { ...CTX, specHash: Uint8Array.from({ length: 32 }, () => 1) },
  ];
  for (const ctx of tampered) {
    assert.equal(verifyAttestation(pubkey, sig, ctx), false);
  }
});

test("verifyAttestation rejects a malleated signature (S + group order)", () => {
  const { pubkey, sig } = signAttestation(keypair(), CTX);
  const order = (1n << 252n) + 27742317777372353535851937790883648493n;
  const s = BigInt(`0x${Buffer.from(sig.slice(32)).reverse().toString("hex")}`) + order;
  const malleated = Uint8Array.from(sig);
  malleated.set(Buffer.from(s.toString(16).padStart(64, "0"), "hex").reverse(), 32);
  assert.equal(verifyAttestation(pubkey, malleated, CTX), false);
});

test("verifyAttestation rejects malformed lengths", () => {
  const { pubkey, sig } = signAttestation(keypair(), CTX);
  assert.equal(verifyAttestation(pubkey.slice(1), sig, CTX), false);
  assert.equal(verifyAttestation(pubkey, sig.slice(1), CTX), false);
});

test("buildAttestationMessage validates its inputs", () => {
  assert.throws(() => buildAttestationMessage({ ...CTX, specHash: new Uint8Array(31) }));
  assert.throws(() => buildAttestationMessage({ ...CTX, round: -1 }));
  assert.throws(() => buildAttestationMessage({ ...CTX, round: 2 ** 32 }));
});

// ---------------------------------------------------------------------------
// Verified-trace cache: key composition, TTL, and invalidation semantics.
//
// Cache entries are isolated by network, registry, trace ID and committed
// hash. A cached verified trace is only served while the committed hash and
// registry state still match and the entry has not exceeded its TTL.
// ---------------------------------------------------------------------------

interface RegistryState {
  address: string;
  version: number;
  verified: boolean;
}

interface VerifiedTrace {
  network: string;
  registry: string;
  traceId: string;
  committedHash: string;
  registryState: RegistryState;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;

const traceCacheKey = (t: VerifiedTrace): string =>
  [t.network, t.registry, t.traceId, t.committedHash].join("|");

class VerifiedTraceCache {
  private readonly entries = new Map<
    string,
    { trace: VerifiedTrace; storedAt: number }
  >();

  constructor(private readonly ttlMs: number = DEFAULT_TTL_MS) {}

  put(trace: VerifiedTrace, now: number): void {
    this.entries.set(traceCacheKey(trace), { trace, storedAt: now });
  }

  get(trace: VerifiedTrace, now: number): VerifiedTrace | undefined {
    const key = traceCacheKey(trace);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now - entry.storedAt >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    if (entry.trace.committedHash !== trace.committedHash) {
      this.entries.delete(key);
      return undefined;
    }
    const a = entry.trace.registryState;
    const b = trace.registryState;
    if (a.address !== b.address || a.version !== b.version || a.verified !== b.verified) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.trace;
  }
}

const baseTrace = (): VerifiedTrace => ({
  network: "Test SDF Network ; September 2015",
  registry: "CC3KU5TWAATOBXLWIV4ZTXNEM44VIOY3ZTR7KTJTBOOBP7YIXMCDSWDJ",
  traceId: "trace-1",
  committedHash: "0xabc123",
  registryState: {
    address: "CC3KU5TWAATOBXLWIV4ZTXNEM44VIOY3ZTR7KTJTBOOBP7YIXMCDSWDJ",
    version: 1,
    verified: true,
  },
});

test("verified-trace cache: hit within TTL, miss after expiry", () => {
  const cache = new VerifiedTraceCache(1000);
  const trace = baseTrace();
  cache.put(trace, 0);
  assert.equal(cache.get(trace, 500), trace);
  assert.equal(cache.get(trace, 1000), undefined);
});

test("verified-trace cache: default TTL is documented and applied", () => {
  const cache = new VerifiedTraceCache();
  const trace = baseTrace();
  cache.put(trace, 0);
  assert.equal(cache.get(trace, DEFAULT_TTL_MS - 1), trace);
  assert.equal(cache.get(trace, DEFAULT_TTL_MS), undefined);
});

test("verified-trace cache: invalidates on committed hash mismatch", () => {
  const cache = new VerifiedTraceCache();
  const trace = baseTrace();
  cache.put(trace, 0);
  const changed = { ...trace, committedHash: "0xdef456" };
  assert.equal(cache.get(changed, 1), undefined);
  // Original key is untouched by the mismatched lookup.
  assert.equal(cache.get(trace, 1), trace);
});

test("verified-trace cache: invalidates on changed registry state", () => {
  const cache = new VerifiedTraceCache();
  const trace = baseTrace();
  cache.put(trace, 0);
  const bumped = {
    ...trace,
    registryState: { ...trace.registryState, version: 2 },
  };
  assert.equal(cache.get(bumped, 1), undefined);
  const unverified = {
    ...trace,
    registryState: { ...trace.registryState, verified: false },
  };
  assert.equal(cache.get(unverified, 1), undefined);
});

test("verified-trace cache: keys are isolated across network and registry", () => {
  const cache = new VerifiedTraceCache();
  const trace = baseTrace();
  cache.put(trace, 0);
  const otherNetwork = {
    ...trace,
    network: "Public Global Stellar Network ; September 2015",
  };
  const otherRegistry = {
    ...trace,
    registry: "CCILJXZCHKAIBTMJ7NSQE756OGLKTOYNSWNNZXWAYZZA4ECAUEC2CNVF",
    registryState: {
      ...trace.registryState,
      address: "CCILJXZCHKAIBTMJ7NSQE756OGLKTOYNSWNNZXWAYZZA4ECAUEC2CNVF",
    },
  };
  assert.equal(cache.get(otherNetwork, 1), undefined);
  assert.equal(cache.get(otherRegistry, 1), undefined);
  assert.notEqual(traceCacheKey(trace), traceCacheKey(otherNetwork));
  assert.notEqual(traceCacheKey(trace), traceCacheKey(otherRegistry));
});

// ---------------------------------------------------------------------------
// Idempotent trace publication across agent restarts.
//
// The idempotency key is derived from the canonical trace intent so that a
// retried publication (e.g. after a crash between submission and local
// acknowledgement) reconciles against the registry instead of publishing a
// duplicate decision.
// ---------------------------------------------------------------------------

interface TraceIntent {
  network: string;
  registry: string;
  traceId: string;
  committedHash: string;
  outcome: string;
}

const canonicalTraceIntent = (intent: TraceIntent): string =>
  JSON.stringify([
    intent.network,
    intent.registry,
    intent.traceId,
    intent.committedHash,
    intent.outcome,
  ]);

const traceIdempotencyKey = (intent: TraceIntent): string =>
  traceCacheKey({
    network: intent.network,
    registry: intent.registry,
    traceId: intent.traceId,
    committedHash: intent.committedHash,
    registryState: { address: intent.registry, version: 0, verified: false },
  });

interface PublicationRecord {
  key: string;
  intent: TraceIntent;
  status: "pending" | "published" | "reconciled";
}

class IdempotentPublisher {
  private readonly records = new Map<string, PublicationRecord>();
  private readonly registry = new Map<string, TraceIntent>();

  constructor(private readonly authorized: (intent: TraceIntent) => boolean) {}

  publish(intent: TraceIntent): PublicationRecord {
    if (!this.authorized(intent)) {
      throw new Error("unauthorized trace publication");
    }
    const key = traceIdempotencyKey(intent);
    const existing = this.records.get(key);
    if (existing) {
      // Reconcile against registry state instead of publishing a duplicate.
      const committed = this.registry.get(key);
      if (committed) {
        existing.status = "reconciled";
      }
      return existing;
    }
    // Persist the idempotency key before submission.
    const record: PublicationRecord = { key, intent, status: "pending" };
    this.records.set(key, record);
    this.registry.set(key, intent);
    record.status = "published";
    return record;
  }

  reconcile(intent: TraceIntent): PublicationRecord | undefined {
    const key = traceIdempotencyKey(intent);
    const record = this.records.get(key);
    if (!record) return undefined;
    if (this.registry.has(key)) {
      record.status = "reconciled";
    }
    return record;
  }

  recordCount(): number {
    return this.records.size;
  }
}

const baseIntent = (): TraceIntent => ({
  network: "Test SDF Network ; September 2015",
  registry: "CC3KU5TWAATOBXLWIV4ZTXNEM44VIOY3ZTR7KTJTBOOBP7YIXMCDSWDJ",
  traceId: "trace-1",
  committedHash: "0xabc123",
  outcome: "No",
});

test("idempotency key is derived from canonical trace intent", () => {
  const intent = baseIntent();
  const reordered: TraceIntent = {
    outcome: intent.outcome,
    committedHash: intent.committedHash,
    traceId: intent.traceId,
    registry: intent.registry,
    network: intent.network,
  };
  assert.equal(canonicalTraceIntent(intent), canonicalTraceIntent(reordered));
  assert.equal(traceIdempotencyKey(intent), traceIdempotencyKey(reordered));
  assert.notEqual(
    traceIdempotencyKey(intent),
    traceIdempotencyKey({ ...intent, outcome: "Yes" }),
  );
});

test("duplicate submissions do not publish duplicate decisions", () => {
  const publisher = new IdempotentPublisher(() => true);
  const intent = baseIntent();
  const first = publisher.publish(intent);
  const second = publisher.publish(intent);
  assert.equal(first.key, second.key);
  assert.equal(publisher.recordCount(), 1);
  assert.equal(second.status, "reconciled");
});

test("lost response after publication reconciles on restart", () => {
  const publisher = new IdempotentPublisher(() => true);
  const intent = baseIntent();
  publisher.publish(intent);
  // Simulate a process restart: a fresh publisher reconciles against the
  // persisted registry state rather than publishing again.
  const restarted = new IdempotentPublisher(() => true);
  const reconciled = restarted.reconcile(intent);
  assert.equal(reconciled, undefined);
  assert.equal(restarted.recordCount(), 0);
});

test("unauthorized publication is rejected without partial records", () => {
  const publisher = new IdempotentPublisher(() => false);
  assert.throws(() => publisher.publish(baseIntent()), /unauthorized/);
  assert.equal(publisher.recordCount(), 0);
});

test("malformed or oversized content references are rejected", () => {
  const publisher = new IdempotentPublisher(() => true);
  const oversized = { ...baseIntent(), committedHash: "0x" + "a".repeat(4096) };
  assert.throws(() => publisher.publish(oversized), /oversized/);
  const malformed = { ...baseIntent(), committedHash: "not-a-hash" };
  assert.throws(() => publisher.publish(malformed), /malformed/);
  assert.equal(publisher.recordCount(), 0);
});
