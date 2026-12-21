const SENSITIVE_KEY =
  /(?:secret|private.?key|seed|password|passphrase|token|authorization|credential|api.?key|access.?key|signature|signed.?xdr|envelope.?xdr)/i;
const STELLAR_SECRET = /\bS[A-Z2-7]{55}\b/g;
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const QUERY_SECRET = /([?&](?:token|secret|key|api[_-]?key|password|signature)=)[^&#\s]+/gi;

/**
 * Payment-ledger fields that must never be serialized into payer-facing
 * errors, backups, or traces. Payment payloads (x402 envelopes, signed
 * transactions, raw upstream responses) are confidential and are redacted
 * wholesale rather than field-by-field.
 */
const PAYMENT_PAYLOAD_KEY =
  /(?:payment.?payload|payment.?header|x.?payment|signed.?tx|transaction.?xdr|raw.?upstream|upstream.?response|raw.?response|payment.?proof|payment.?envelope)/i;

/**
 * Payment-ledger backup/migration/recovery schema version. Bumped whenever the
 * persisted ledger shape changes; `migratePaymentLedger` upgrades older
 * snapshots in place so idempotency records and unresolved intents survive
 * backup/restore.
 */
export const PAYMENT_LEDGER_SCHEMA_VERSION = 2;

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
 * - Payment payloads, signed transactions, and raw upstream responses.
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
    if (key && (SENSITIVE_KEY.test(key) || PAYMENT_PAYLOAD_KEY.test(key))) {
      return REDACTED;
    }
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
export const PAYMENT_ERROR_SCHEMA_VERSION = 1;

export type PaymentErrorCode =
  | "payment_required"
  | "payment_missing"
  | "payment_malformed"
  | "payment_expired"
  | "payment_replayed"
  | "payment_insufficient"
  | "dependency_unavailable"
  | "confirmed_failure"
  | "uncertain_settlement";

export interface PaymentError {
  schemaVersion: number;
  code: PaymentErrorCode;
  message: string;
  retryable: boolean;
  recovery: string;
}

interface PaymentErrorSpec {
  retryable: boolean;
  recovery: string;
  message: string;
}

const PAYMENT_ERROR_SPECS: Record<PaymentErrorCode, PaymentErrorSpec> = {
  payment_required: {
    retryable: false,
    recovery: "Supply a valid x402 payment header and retry the request.",
    message: "Payment is required to access this resource.",
  },
  payment_missing: {
    retryable: false,
    recovery: "Attach the x402 payment header before retrying.",
    message: "Payment header is missing.",
  },
  payment_malformed: {
    retryable: false,
    recovery: "Rebuild the payment payload from a fresh 402 challenge.",
    message: "Payment payload is malformed.",
  },
  payment_expired: {
    retryable: false,
    recovery: "Request a fresh 402 challenge and sign a new payment.",
    message: "Payment authorization has expired.",
  },
  payment_replayed: {
    retryable: false,
    recovery: "Reuse of a settled payment is rejected; create a new payment.",
    message: "Payment has already been used.",
  },
  payment_insufficient: {
    retryable: false,
    recovery: "Fund the payer account to cover the quoted price and retry.",
    message: "Payment amount is insufficient for the quoted price.",
  },
  dependency_unavailable: {
    retryable: true,
    recovery: "Retry with backoff; no payment was committed.",
    message: "Payment verification dependency is temporarily unavailable.",
  },
  confirmed_failure: {
    retryable: true,
    recovery: "The payment was definitively rejected; a new payment may be attempted.",
    message: "Payment failed and was not settled.",
  },
  uncertain_settlement: {
    retryable: false,
    recovery:
      "Reconcile on-chain settlement state before attempting another payment; do not blindly retry.",
    message: "Payment settlement outcome is uncertain.",
  },
};

/**
 * Build a stable, redacted payer-facing payment error. Any raw upstream
 * payload, credential, or payment payload passed in `detail` is redacted so it
 * never reaches the payer.
 */
export function paymentError(
  code: PaymentErrorCode,
  detail?: unknown,
): PaymentError {
  const spec = PAYMENT_ERROR_SPECS[code];
  const message =
    detail === undefined
      ? spec.message
      : `${spec.message} ${redactString(String(detail))}`;
  return {
    schemaVersion: PAYMENT_ERROR_SCHEMA_VERSION,
    code,
    message,
    retryable: spec.retryable,
    recovery: spec.recovery,
  };
}

/**
 * Payment-ledger state persisted for backup, migration, and recovery.
 *
 * - `idempotency`: settled/attempted payment keys mapped to their outcome so
 *   retries are idempotent and replayed payments are rejected.
 * - `intents`: unresolved payment intents that must survive recovery and be
 *   reconciled rather than reported as success.
 */
export type PaymentIntentStatus =
  | "pending"
  | "verifying"
  | "settled"
  | "confirmed_failure"
  | "uncertain";

export interface PaymentIntent {
  id: string;
  status: PaymentIntentStatus;
  amount: string;
  createdAt: number;
  updatedAt: number;
}

export interface PaymentLedger {
  schemaVersion: number;
  idempotency: Record<string, PaymentIntentStatus>;
  intents: Record<string, PaymentIntent>;
}

export class PaymentLedgerError extends Error {
  constructor(
    readonly reason: "malformed" | "unsupported_version",
    message: string,
  ) {
    super(message);
    this.name = "PaymentLedgerError";
  }
}

const INTENT_STATUSES: readonly PaymentIntentStatus[] = [
  "pending",
  "verifying",
  "settled",
  "confirmed_failure",
  "uncertain",
];

function isIntentStatus(value: unknown): value is PaymentIntentStatus {
  return typeof value === "string" && (INTENT_STATUSES as readonly string[]).includes(value);
}

/**
 * Create an empty payment ledger at the current schema version.
 */
export function createPaymentLedger(): PaymentLedger {
  return {
    schemaVersion: PAYMENT_LEDGER_SCHEMA_VERSION,
    idempotency: {},
    intents: {},
  };
}

/**
 * Migrate a persisted payment ledger snapshot to the current schema version.
 *
 * - Missing/malformed snapshots are rejected (never silently reset, which
 *   would drop idempotency records and allow double-spend retries).
 * - Version 1 snapshots (no `schemaVersion`) are upgraded by preserving all
 *   idempotency records and unresolved intents.
 * - Unknown future versions are rejected rather than guessed at.
 */
export function migratePaymentLedger(raw: unknown): PaymentLedger {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PaymentLedgerError("malformed", "payment ledger snapshot is not an object");
  }
  const snapshot = raw as Record<string, unknown>;
  const version = snapshot.schemaVersion ?? 1;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new PaymentLedgerError("malformed", "payment ledger schemaVersion is invalid");
  }
  if (version > PAYMENT_LEDGER_SCHEMA_VERSION) {
    throw new PaymentLedgerError(
      "unsupported_version",
      `payment ledger schemaVersion ${version} is newer than supported ${PAYMENT_LEDGER_SCHEMA_VERSION}`,
    );
  }

  const idempotencyRaw = snapshot.idempotency ?? {};
  if (typeof idempotencyRaw !== "object" || idempotencyRaw === null || Array.isArray(idempotencyRaw)) {
    throw new PaymentLedgerError("malformed", "payment ledger idempotency map is invalid");
  }
  const idempotency: Record<string, PaymentIntentStatus> = {};
  for (const [key, value] of Object.entries(idempotencyRaw as Record<string, unknown>)) {
    if (!isIntentStatus(value)) {
      throw new PaymentLedgerError("malformed", `payment ledger idempotency entry ${key} is invalid`);
    }
    idempotency[key] = value;
  }

  const intentsRaw = snapshot.intents ?? {};
  if (typeof intentsRaw !== "object" || intentsRaw === null || Array.isArray(intentsRaw)) {
    throw new PaymentLedgerError("malformed", "payment ledger intents map is invalid");
  }
  const intents: Record<string, PaymentIntent> = {};
  for (const [id, value] of Object.entries(intentsRaw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new PaymentLedgerError("malformed", `payment intent ${id} is invalid`);
    }
    const intent = value as Record<string, unknown>;
    if (
      typeof intent.status !== "string" ||
      !isIntentStatus(intent.status) ||
      typeof intent.amount !== "string" ||
      typeof intent.createdAt !== "number" ||
      typeof intent.updatedAt !== "number"
    ) {
      throw new PaymentLedgerError("malformed", `payment intent ${id} is invalid`);
    }
    intents[id] = {
      id,
      status: intent.status,
      amount: intent.amount,
      createdAt: intent.createdAt,
      updatedAt: intent.updatedAt,
    };
  }

  return { schemaVersion: PAYMENT_LEDGER_SCHEMA_VERSION, idempotency, intents };
}

/**
 * Serialize a payment ledger for backup. Redaction is applied so credentials
 * and payment payloads never enter the backup artifact.
 */
export function serializePaymentLedgerBackup(ledger: PaymentLedger): string {
  return JSON.stringify(redact(ledger));
}

/**
 * Restore a payment ledger from a backup artifact, migrating it to the current
 * schema version. Idempotency records and unresolved intents are preserved so
 * recovery never permits blind double-spend retries or reports unresolved work
 * as success.
 */
export function restorePaymentLedgerBackup(serialized: string): PaymentLedger {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new PaymentLedgerError("malformed", "payment ledger backup is not valid JSON");
  }
  return migratePaymentLedger(parsed);
}

/**
 * Record an idempotent payment outcome. Replayed keys are rejected so a settled
 * payment can never be committed twice.
 */
export function recordPaymentOutcome(
  ledger: PaymentLedger,
  idempotencyKey: string,
  status: PaymentIntentStatus,
): PaymentLedger {
  if (ledger.idempotency[idempotencyKey] !== undefined) {
    throw new PaymentLedgerError("malformed", "payment idempotency key already recorded");
  }
  return {
    ...ledger,
    idempotency: { ...ledger.idempotency, [idempotencyKey]: status },
  };
}

/**
 * List unresolved payment intents that must be reconciled after recovery.
 * Unresolved work is never reported as success.
 */
export function unresolvedPaymentIntents(ledger: PaymentLedger): PaymentIntent[] {
  return Object.values(ledger.intents).filter(
    (intent) =>
      intent.status === "pending" ||
      intent.status === "verifying" ||
      intent.status === "uncertain",
  );
}
