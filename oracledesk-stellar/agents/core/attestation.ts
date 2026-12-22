/**
 * Off-chain Ed25519 attestations for `resolver.submit_signatures`.
 *
 * A committee member signs the message built here with a plain Ed25519 key;
 * anyone (typically the agent or a keeper) collects the signatures and submits
 * them in one transaction. The byte layout must match
 * `Resolver::attestation_message` in contracts/resolver/src/lib.rs exactly:
 *
 *   "oracledesk-attest-v1"                  20 ASCII bytes, domain tag
 *   || network_id                           32 bytes, sha256(network passphrase)
 *   || ScVal-XDR(resolver contract address) 40 bytes for a C... address
 *   || market_id                            u64 big-endian
 *   || round                                u32 big-endian
 *   || outcome                              1 byte: 0 = Yes, 1 = No
 *   || spec_hash                            32 bytes, the market's resolution_hash
 *
 * The message is signed raw (never pre-hashed), matching the contract's
 * `ed25519_verify`. The golden vectors in attestation.test.ts are shared with
 * the Rust test `golden_attestation_message_and_signature`.
 *
 * Verified-trace cache
 * --------------------
 * `VerifiedTraceCache` memoizes the result of verifying a trace so callers do
 * not re-run Ed25519 checks on every read. Entries are keyed by a deterministic
 * composite of network, registry, trace ID and committed hash, so a trace can
 * never be served from a cache entry belonging to a different network,
 * registry, trace or commit. Entries expire after a configurable TTL
 * (`DEFAULT_VERIFIED_TRACE_TTL_MS`, 5 minutes) and are invalidated eagerly when
 * the committed hash no longer matches the verified trace or when the registry
 * state (address/version or verification status) changes.
 *
 * Idempotent trace publication
 * ----------------------------
 * `deriveTraceIdempotencyKey` derives a stable key from the canonical trace
 * intent (network, registry, trace ID, committed hash and payload digest) so a
 * producer that crashes after publication but before local acknowledgement can
 * reconcile the previous result instead of publishing a duplicate decision.
 * `TracePublicationJournal` persists that key before submission and records
 * the outcome; `reconcileTracePublication` resolves uncertain outcomes against
 * the registry without re-publishing.
 */

import { createHash } from "node:crypto";
import { Address, Keypair, StrKey } from "@stellar/stellar-sdk";

const DOMAIN = Buffer.from("oracledesk-attest-v1", "ascii");
/** Order of the Ed25519 base-point subgroup. */
const GROUP_ORDER = (1n << 252n) + 27742317777372353535851937790883648493n;

export type AttestedOutcome = "Yes" | "No";

export interface AttestationContext {
  networkPassphrase: string;
  /** The resolver contract (`C...`) the signatures will be submitted to. */
  resolverId: string;
  marketId: bigint;
  /** `resolver.current_round(marketId)` at signing time. */
  round: number;
  outcome: AttestedOutcome;
  /** 32-byte `resolution_hash` of the market (from market-core `get_market`). */
  specHash: Uint8Array;
}

export interface Attestation {
  pubkey: Uint8Array;
  sig: Uint8Array;
}

export function buildAttestationMessage(ctx: AttestationContext): Uint8Array {
  if (ctx.specHash.length !== 32) {
    throw new Error(`specHash must be 32 bytes, got ${ctx.specHash.length}`);
  }
  if (!Number.isInteger(ctx.round) || ctx.round < 0 || ctx.round > 0xffff_ffff) {
    throw new Error(`round must be a u32, got ${ctx.round}`);
  }
  const marketId = Buffer.alloc(8);
  marketId.writeBigUInt64BE(ctx.marketId);
  const round = Buffer.alloc(4);
  round.writeUInt32BE(ctx.round);

  return Buffer.concat([
    DOMAIN,
    createHash("sha256").update(ctx.networkPassphrase).digest(),
    Address.fromString(ctx.resolverId).toScVal().toXDR(),
    marketId,
    round,
    Buffer.from([ctx.outcome === "Yes" ? 0 : 1]),
    ctx.specHash,
  ]);
}

export function signAttestation(keypair: Keypair, ctx: AttestationContext): Attestation {
  const message = buildAttestationMessage(ctx);
  return {
    pubkey: new Uint8Array(keypair.rawPublicKey()),
    sig: new Uint8Array(keypair.sign(Buffer.from(message))),
  };
}

/**
 * Pre-filter for a batch before `submit_signatures`: the contract aborts the
 * whole batch on one invalid signature, so drop anything this rejects.
 *
 * Besides the Ed25519 check it rejects a non-canonical `S` (>= the group
 * order), which the contract also rejects. It does not re-implement the
 * contract's rejection of weak (small-order) public keys and small-order `R`,
 * so it can pass a signature the contract refuses; that only makes the batch
 * fail, it can never make an invalid signature count.
 */
export function verifyAttestation(
  pubkey: Uint8Array,
  sig: Uint8Array,
  ctx: AttestationContext,
): boolean {
  if (pubkey.length !== 32 || sig.length !== 64) return false;
  const s = BigInt(`0x${Buffer.from(sig.slice(32)).reverse().toString("hex")}`);
  if (s >= GROUP_ORDER) return false;
  const message = Buffer.from(buildAttestationMessage(ctx));
  const key = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(pubkey)));
  return key.verify(message, Buffer.from(sig));
}

/** Default TTL for verified-trace cache entries: 5 minutes. */
export const DEFAULT_VERIFIED_TRACE_TTL_MS = 5 * 60 * 1000;

/** Registry state that a verified-trace cache entry is bound to. */
export interface RegistryState {
  /** Registry contract address (`C...`). */
  address: string;
  /** Registry version / schema identifier. */
  version: string;
  /** Whether the registry currently considers the trace verified. */
  verified: boolean;
}

/** Inputs that identify a verified trace for caching. */
export interface VerifiedTraceKey {
  /** Network passphrase (e.g. `Test SDF Network ; September 2015`). */
  networkPassphrase: string;
  /** Registry contract address (`C...`). */
  registry: string;
  /** Trace identifier. */
  traceId: string;
  /** Committed hash of the trace (hex or base64 string). */
  committedHash: string;
}

/**
 * Deterministic cache key isolating entries by network, registry, trace ID and
 * committed hash. Each component is length-prefixed so distinct tuples can
 * never collide into the same key.
 */
export function verifiedTraceCacheKey(key: VerifiedTraceKey): string {
  const parts = [key.networkPassphrase, key.registry, key.traceId, key.committedHash];
  return parts.map((p) => `${Buffer.byteLength(p, "utf8")}:${p}`).join("|");
}

/**
 * Canonical trace intent used to derive an idempotency key. Two submissions
 * with the same intent are the same publication and must not produce duplicate
 * decisions.
 */
export interface TraceIntent extends VerifiedTraceKey {
  /** Digest of the canonical trace payload (hex or base64 string). */
  payloadDigest: string;
}

/**
 * Derive a stable idempotency key from the canonical trace intent. The key is
 * a SHA-256 over the length-prefixed intent fields, so it is deterministic
 * across process restarts and independent of submission order.
 */
export function deriveTraceIdempotencyKey(intent: TraceIntent): string {
  const parts = [
    intent.networkPassphrase,
    intent.registry,
    intent.traceId,
    intent.committedHash,
    intent.payloadDigest,
  ];
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(`${Buffer.byteLength(part, "utf8")}:${part}|`);
  }
  return hash.digest("hex");
}

export type TracePublicationStatus = "pending" | "published" | "uncertain" | "reconciled";

export interface TracePublicationRecord {
  idempotencyKey: string;
  intent: TraceIntent;
  status: TracePublicationStatus;
  /** Registry transaction hash once known. */
  txHash?: string;
  updatedAt: number;
}

/** Minimal persistence surface so the journal can be backed by any store. */
export interface TracePublicationStore {
  get(idempotencyKey: string): TracePublicationRecord | undefined;
  put(record: TracePublicationRecord): void;
}

/** In-memory store; callers may supply a durable implementation. */
export class InMemoryTracePublicationStore implements TracePublicationStore {
  private readonly records = new Map<string, TracePublicationRecord>();

  get(idempotencyKey: string): TracePublicationRecord | undefined {
    return this.records.get(idempotencyKey);
  }

  put(record: TracePublicationRecord): void {
    this.records.set(record.idempotencyKey, record);
  }
}

/**
 * Journal that persists the idempotency key before submission and records the
 * outcome afterwards. A `pending` or `uncertain` record means a previous
 * attempt may have reached the registry and must be reconciled rather than
 * re-published.
 */
export class TracePublicationJournal {
  private readonly store: TracePublicationStore;
  private readonly now: () => number;

  constructor(store: TracePublicationStore = new InMemoryTracePublicationStore(), now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  /** Persist the intent before submission. Returns the existing record if the
   * same intent was already journaled, so callers can reconcile instead of
   * publishing a duplicate. */
  begin(intent: TraceIntent): TracePublicationRecord {
    const idempotencyKey = deriveTraceIdempotencyKey(intent);
    const existing = this.store.get(idempotencyKey);
    if (existing) return existing;
    const record: TracePublicationRecord = {
      idempotencyKey,
      intent,
      status: "pending",
      updatedAt: this.now(),
    };
    this.store.put(record);
    return record;
  }

  markPublished(idempotencyKey: string, txHash: string): TracePublicationRecord {
    return this.update(idempotencyKey, { status: "published", txHash });
  }

  markUncertain(idempotencyKey: string): TracePublicationRecord {
    return this.update(idempotencyKey, { status: "uncertain" });
  }

  markReconciled(idempotencyKey: string, txHash?: string): TracePublicationRecord {
    return this.update(idempotencyKey, { status: "reconciled", txHash });
  }

  get(idempotencyKey: string): TracePublicationRecord | undefined {
    return this.store.get(idempotencyKey);
  }

  private update(
    idempotencyKey: string,
    patch: Partial<Pick<TracePublicationRecord, "status" | "txHash">>,
  ): TracePublicationRecord {
    const existing = this.store.get(idempotencyKey);
    if (!existing) {
      throw new Error(`unknown trace publication key: ${idempotencyKey}`);
    }
    const record: TracePublicationRecord = {
      ...existing,
      ...patch,
      updatedAt: this.now(),
    };
    this.store.put(record);
    return record;
  }
}

/** Registry lookup used to reconcile an uncertain publication. */
export interface TraceRegistryLookup {
  /** Returns the committed hash the registry holds for the trace, if any. */
  getCommittedHash(intent: TraceIntent): Promise<string | undefined>;
}

export type ReconcileOutcome =
  | { action: "publish"; record: TracePublicationRecord }
  | { action: "reconciled"; record: TracePublicationRecord }
  | { action: "already-published"; record: TracePublicationRecord };

/**
 * Reconcile a journaled publication against registry state. If the registry
 * already holds the committed hash for this intent, the record is marked
 * reconciled and no duplicate decision is published. Otherwise the caller is
 * told to publish.
 */
export async function reconcileTracePublication(
  journal: TracePublicationJournal,
  intent: TraceIntent,
  registry: TraceRegistryLookup,
): Promise<ReconcileOutcome> {
  const record = journal.begin(intent);
  if (record.status === "published" || record.status === "reconciled") {
    return { action: "already-published", record };
  }
  const committed = await registry.getCommittedHash(intent);
  if (committed !== undefined && committed === intent.committedHash) {
    return { action: "reconciled", record: journal.markReconciled(record.idempotencyKey, record.txHash) };
  }
  return { action: "publish", record };
}

interface CacheEntry<T> {
  value: T;
  committedHash: string;
  registry: RegistryState;
  expiresAt: number;
}

export interface VerifiedTraceCacheOptions {
  /** Entry TTL in milliseconds. Defaults to `DEFAULT_VERIFIED_TRACE_TTL_MS`. */
  ttlMs?: number;
  /** Injectable clock for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Cache of verified traces. A `get` only returns a value when the entry is
 * unexpired, its committed hash still matches, and the registry state is
 * unchanged; otherwise the entry is dropped and `undefined` is returned so the
 * caller re-verifies. This never fabricates a success: a miss forces a fresh
 * verification.
 */
export class VerifiedTraceCache<T = unknown> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: VerifiedTraceCacheOptions = {}) {
    const ttl = options.ttlMs ?? DEFAULT_VERIFIED_TRACE_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new Error(`ttlMs must be a positive number, got ${ttl}`);
    }
    this.ttlMs = ttl;
    this.now = options.now ?? Date.now;
  }

  set(key: VerifiedTraceKey, value: T, registry: RegistryState): void {
    this.entries.set(verifiedTraceCacheKey(key), {
      value,
      committedHash: key.committedHash,
      registry: { ...registry },
      expiresAt: this.now() + this.ttlMs,
    });
  }

  get(key: VerifiedTraceKey, registry: RegistryState): T | undefined {
    const cacheKey = verifiedTraceCacheKey(key);
    const entry = this.entries.get(cacheKey);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(cacheKey);
      return undefined;
    }
    if (entry.committedHash !== key.committedHash) {
      this.entries.delete(cacheKey);
      return undefined;
    }
    if (
      entry.registry.address !== registry.address ||
      entry.registry.version !== registry.version ||
      entry.registry.verified !== registry.verified
    ) {
      this.entries.delete(cacheKey);
      return undefined;
    }
    return entry.value;
  }

  delete(key: VerifiedTraceKey): void {
    this.entries.delete(verifiedTraceCacheKey(key));
  }

  clear(): void {
    this.entries.clear();
  }
}
