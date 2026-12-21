const SENSITIVE_KEY =
  /(?:secret|private.?key|seed|password|passphrase|token|authorization|credential|api.?key|access.?key|signature|signed.?xdr|envelope.?xdr)/i;
const STELLAR_SECRET = /\bS[A-Z2-7]{55}\b/g;
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const QUERY_SECRET = /([?&](?:token|secret|key|api[_-]?key|password|signature)=)[^&#\s]+/gi;

export const REDACTED = "[REDACTED]";

/**
 * Confidentiality boundaries for reasoning-registry traces.
 *
 * Public (safe to publish):
 * - On-chain registry metadata: agent id, reasoning CID, timestamp, hashes.
 * - IPFS CID itself (content-addressed pointer, not the payload).
 * - x402 response envelopes: status, price, payment proof references.
 * - Structured logs after redaction is applied.
 *
 * Private (must never be serialized into traces):
 * - Stellar secret keys (S...), PEM private keys, bearer tokens, credentials.
 * - Query-string secrets (token/secret/key/password/signature).
 * - Raw buffers and any field whose key matches SENSITIVE_KEY.
 *
 * Encryption boundary: trace payloads are redacted before serialization; any
 * content that must remain confidential is encrypted off-chain and only its
 * CID is published. Redaction is the last line of defense, not a substitute
 * for encryption.
 */
export const PUBLIC_TRACE_FIELDS = [
  "agentId",
  "reasoningCid",
  "timestamp",
  "contentHash",
] as const;

export function redactString(value: string): string {
  return value
    .replace(STELLAR_SECRET, REDACTED)
    .replace(PEM_PRIVATE_KEY, REDACTED)
    .replace(BEARER, "Bearer [REDACTED]")
    .replace(QUERY_SECRET, `$1${REDACTED}`);
}

export function redact<T>(value: T): T {
  const visited = new WeakMap<object, unknown>();
  const visit = (current: unknown, key?: string): unknown => {
    if (key && SENSITIVE_KEY.test(key)) return REDACTED;
    if (typeof current === "string") return redactString(current);
    if (current === null || typeof current !== "object") return current;
    if (Buffer.isBuffer(current)) return REDACTED;
    const cached = visited.get(current);
    if (cached !== undefined) return cached;
    if (Array.isArray(current)) {
      const copy: unknown[] = [];
      visited.set(current, copy);
      for (const item of current) copy.push(visit(item));
      return copy;
    }
    const copy: Record<string, unknown> = {};
    visited.set(current, copy);
    for (const [childKey, child] of Object.entries(current)) {
      copy[childKey] = visit(child, childKey);
    }
    return copy;
  };
  return visit(value) as T;
}

/**
 * Serialize a trace for publication, applying redaction first so secrets and
 * private keys never enter the serialized output.
 */
export function serializeTrace(value: unknown): string {
  return JSON.stringify(redact(value));
}

/**
 * Signal adapter: normalize provider observations into a canonical record with
 * provenance (source ID + evidence hash) and freshness checks.
 *
 * Operational outcomes (all rejections are surfaced as thrown errors so the
 * caller can log/alert deterministically):
 * - Malformed observations (missing/invalid value, timestamp, source ID or
 *   evidence hash) are rejected.
 * - Future timestamps beyond `maxClockSkewMs` are rejected.
 * - Stale timestamps older than `maxAgeMs` are rejected.
 * - Duplicate observations (same source ID + evidence hash) are rejected.
 * - Credentials embedded in source IDs / evidence hashes are redacted before
 *   they are stored or returned.
 *
 * Compatibility: `normalizeObservation` is pure and deterministic; it never
 * performs I/O and never trades. Callers keep the safe dry-run default.
 */
export interface RawObservation {
  value?: unknown;
  timestamp?: unknown;
  sourceId?: unknown;
  evidenceHash?: unknown;
}

export interface NormalizedObservation {
  value: number;
  timestamp: number;
  sourceId: string;
  evidenceHash: string;
}

export interface FreshnessOptions {
  /** Maximum allowed age of an observation in milliseconds. */
  maxAgeMs: number;
  /** Allowed clock skew into the future in milliseconds. Defaults to 0. */
  maxClockSkewMs?: number;
  /** Reference "now" in epoch milliseconds. Defaults to Date.now(). */
  now?: number;
}

const EVIDENCE_HASH = /^[A-Za-z0-9._:-]{8,}$/;
const SOURCE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export class ObservationError extends Error {
  constructor(
    readonly reason:
      | "malformed"
      | "future"
      | "stale"
      | "duplicate",
    message: string,
  ) {
    super(message);
    this.name = "ObservationError";
  }
}

function parseTimestamp(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const asNumber = Number(raw);
    if (Number.isFinite(asNumber)) return asNumber;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new ObservationError("malformed", "observation timestamp is invalid");
}

function parseValue(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new ObservationError("malformed", "observation value is invalid");
}

function parseString(raw: unknown, field: string, pattern: RegExp): string {
  if (typeof raw !== "string" || !pattern.test(raw)) {
    throw new ObservationError("malformed", `observation ${field} is invalid`);
  }
  return redactString(raw);
}

/**
 * Normalize a single provider observation, enforcing provenance and freshness.
 * Throws `ObservationError` on any rejection.
 */
export function normalizeObservation(
  raw: RawObservation,
  options: FreshnessOptions,
): NormalizedObservation {
  if (!raw || typeof raw !== "object") {
    throw new ObservationError("malformed", "observation is not an object");
  }
  const value = parseValue(raw.value);
  const timestamp = parseTimestamp(raw.timestamp);
  const sourceId = parseString(raw.sourceId, "sourceId", SOURCE_ID);
  const evidenceHash = parseString(raw.evidenceHash, "evidenceHash", EVIDENCE_HASH);

  const now = options.now ?? Date.now();
  const skew = options.maxClockSkewMs ?? 0;
  if (timestamp > now + skew) {
    throw new ObservationError("future", "observation timestamp is in the future");
  }
  if (now - timestamp > options.maxAgeMs) {
    throw new ObservationError("stale", "observation is older than the freshness window");
  }

  return { value, timestamp, sourceId, evidenceHash };
}

/**
 * Normalize a batch of observations, rejecting duplicates (same source ID and
 * evidence hash) within the batch. Returns only accepted observations.
 */
export function normalizeObservations(
  raws: RawObservation[],
  options: FreshnessOptions,
): NormalizedObservation[] {
  const seen = new Set<string>();
  const accepted: NormalizedObservation[] = [];
  for (const raw of raws) {
    const normalized = normalizeObservation(raw, options);
    const key = `${normalized.sourceId}\u0000${normalized.evidenceHash}`;
    if (seen.has(key)) {
      throw new ObservationError("duplicate", "duplicate observation detected");
    }
    seen.add(key);
    accepted.push(normalized);
  }
  return accepted;
}

/**
 * x402 payer-facing payment error taxonomy.
 *
 * Stable, versioned, machine-readable shape returned to payers. Each code
 * carries a fixed retryability flag and recovery guidance so clients can act
 * deterministically without parsing free-form messages.
 *
 * Guarantees:
 * - `PAYMENT_ERROR_SCHEMA_VERSION` is bumped on any breaking shape change.
 * - `uncertain_settlement` is NEVER retryable and never success-shaped: the
 *   payer must reconcile on-chain state before re-attempting payment.
 * - Sensitive internals (stack traces, internal identifiers, secrets, raw
 *   upstream payloads) are redacted from the payer-facing error.
 */
export const PAYMENT_ERROR_SCHEMA_VERSION = 1 as const;

export type PaymentErrorCode =
  | "payment_missing"
  | "payment_malformed"
  | "payment_expired"
  | "payment_replayed"
  | "payment_duplicate"
  | "payment_verification_failed"
  | "payment_dependency_unavailable"
  | "payment_coordination_unavailable"
  | "uncertain_settlement"
  | "payment_confirmed_failed";

export interface PaymentError {
  schemaVersion: typeof PAYMENT_ERROR_SCHEMA_VERSION;
  code: PaymentErrorCode;
  retryable: boolean;
  message: string;
  recovery: string;
}

interface PaymentErrorSpec {
  retryable: boolean;
  message: string;
  recovery: string;
}

const PAYMENT_ERROR_SPECS: Record<PaymentErrorCode, PaymentErrorSpec> = {
  payment_missing: {
    retryable: false,
    message: "Payment proof is required for this operation.",
    recovery: "Attach a valid x402 payment proof and retry the request.",
  },
  payment_malformed: {
    retryable: false,
    message: "Payment proof is malformed.",
    recovery: "Regenerate the payment proof with a supported x402 client.",
  },
  payment_expired: {
    retryable: false,
    message: "Payment proof has expired.",
    recovery: "Request a fresh payment challenge and pay again.",
  },
  payment_replayed: {
    retryable: false,
    message: "Payment proof has already been used.",
    recovery: "Do not reuse payment proofs; request a new challenge.",
  },
  payment_duplicate: {
    retryable: false,
    message: "A concurrent duplicate payment was detected.",
    recovery: "Reconcile the original payment before attempting another.",
  },
  payment_verification_failed: {
    retryable: false,
    message: "Payment verification failed.",
    recovery: "Confirm the payment on-chain and request a new challenge if needed.",
  },
  payment_dependency_unavailable: {
    retryable: true,
    message: "Payment verification dependency is temporarily unavailable.",
    recovery: "Retry with backoff; no payment has been settled.",
  },
  payment_coordination_unavailable: {
    retryable: true,
    message: "Payment coordination is temporarily unavailable.",
    recovery: "Retry with backoff; no payment has been settled.",
  },
  uncertain_settlement: {
    retryable: false,
    message: "Payment settlement outcome is uncertain.",
    recovery:
      "Do not retry blindly; reconcile on-chain state before re-attempting payment.",
  },
  payment_confirmed_failed: {
    retryable: false,
    message: "Payment settlement was confirmed as failed.",
    recovery: "Request a new payment challenge before paying again.",
  },
};

/**
 * Build a stable, redacted payer-facing payment error. Any free-form detail is
 * passed through `redactString` so credentials, payment payloads and raw
 * upstream responses never leak to the payer.
 */
export function paymentError(
  code: PaymentErrorCode,
  detail?: string,
): PaymentError {
  const spec = PAYMENT_ERROR_SPECS[code];
  const message = detail ? `${spec.message} ${redactString(detail)}` : spec.message;
  return {
    schemaVersion: PAYMENT_ERROR_SCHEMA_VERSION,
    code,
    retryable: spec.retryable,
    message,
    recovery: spec.recovery,
  };
}

/**
 * Distributed payment coordination under Redis failure.
 *
 * Guarantees single settlement per payment key even when the coordination
 * backend (Redis) is degraded:
 * - Acquire a short-lived lock before verification; fail closed when the lock
 *   cannot be acquired or the backend is unavailable.
 * - Never commit a paid operation before verification succeeds.
 * - Retries are idempotent: a completed key returns the recorded outcome
 *   instead of re-settling.
 * - Distinguish confirmed failure from uncertain settlement; uncertain work is
 *   never reported as success and never retried blindly.
 * - Lock-holder crash, partition, TTL expiry and cache eviction are handled by
 *   fencing tokens and reconciliation rather than blind retries.
 */
export interface CoordinationStore {
  /** Atomically set key to value if absent, with a TTL in ms. */
  setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean>;
  /** Read a key, returning null when absent or evicted. */
  get(key: string): Promise<string | null>;
  /** Delete a key only if it still holds the expected value (fencing). */
  deleteIfValue(key: string, value: string): Promise<boolean>;
  /** Persist a terminal outcome for a payment key. */
  setOutcome(key: string, outcome: string): Promise<void>;
}

export type SettlementOutcome =
  | { status: "settled"; receipt: string }
  | { status: "confirmed_failed"; reason: string }
  | { status: "uncertain"; reason: string };

export interface CoordinationOptions {
  /** Lock TTL in milliseconds. */
  lockTtlMs: number;
  /** Maximum time to wait for an in-flight lock before failing closed. */
  waitMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

export class CoordinationError extends Error {
  constructor(
    readonly code: PaymentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CoordinationError";
  }
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Execute a paid operation exactly once under distributed coordination.
 *
 * `verify` must not commit any paid side effect; it only validates the payment
 * proof. `settle` performs the paid operation and returns its outcome. The
 * operation is only invoked after the lock is held and verification succeeds.
 */
export async function coordinatePayment<T>(
  store: CoordinationStore,
  paymentKey: string,
  verify: () => Promise<boolean>,
  settle: () => Promise<SettlementOutcome>,
  options: CoordinationOptions,
): Promise<SettlementOutcome> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const lockKey = `lock:${paymentKey}`;
  const outcomeKey = `outcome:${paymentKey}`;
  const token = `${now()}:${Math.random().toString(36).slice(2)}`;

  // Idempotent retry: return a previously recorded terminal outcome.
  let existing: string | null;
  try {
    existing = await store.get(outcomeKey);
  } catch {
    throw new CoordinationError(
      "payment_coordination_unavailable",
      "coordination backend unavailable",
    );
  }
  if (existing) {
    return JSON.parse(existing) as SettlementOutcome;
  }

  // Acquire the lock; fail closed if the backend cannot guarantee exclusivity.
  const deadline = now() + (options.waitMs ?? 0);
  let acquired = false;
  for (;;) {
    try {
      acquired = await store.setIfAbsent(lockKey, token, options.lockTtlMs);
    } catch {
      throw new CoordinationError(
        "payment_coordination_unavailable",
        "coordination backend unavailable",
      );
    }
    if (acquired) break;
    if (now() >= deadline) {
      throw new CoordinationError(
        "payment_duplicate",
        "concurrent duplicate payment in progress",
      );
    }
    await sleep(Math.min(50, Math.max(1, deadline - now())));
  }

  try {
    // Re-check outcome after acquiring the lock (another holder may have won).
    const raced = await store.get(outcomeKey);
    if (raced) return JSON.parse(raced) as SettlementOutcome;

    // Verify before any paid side effect is committed.
    let verified: boolean;
    try {
      verified = await verify();
    } catch {
      throw new CoordinationError(
        "payment_dependency_unavailable",
        "payment verification dependency unavailable",
      );
    }
    if (!verified) {
      throw new CoordinationError(
        "payment_verification_failed",
        "payment verification failed",
      );
    }

    // Fencing: ensure we still hold the lock before settling.
    const held = await store.get(lockKey);
    if (held !== token) {
      throw new CoordinationError(
        "payment_coordination_unavailable",
        "lock lost before settlement",
      );
    }

    let outcome: SettlementOutcome;
    try {
      outcome = await settle();
    } catch {
      outcome = {
        status: "uncertain",
        reason: "settlement threw after verification",
      };
    }

    await store.setOutcome(outcomeKey, JSON.stringify(outcome));
    return outcome;
  } finally {
    try {
      await store.deleteIfValue(lockKey, token);
    } catch {
      // Best-effort release; TTL expiry covers a crashed holder.
    }
  }
}
