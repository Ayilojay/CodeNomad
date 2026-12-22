/**
 * Production {@link TraceStore}: pins the exact trace bytes to IPFS and
 * returns a CID the agent computed and verified itself.
 *
 * The CID is a CIDv1 with the raw codec (0x55) and a sha2-256 multihash, so
 * its digest IS `sha256(bytes)` — the `trace_hash` published next to it in
 * reasoning-registry. Anyone can check CID ↔ hash without fetching anything,
 * and no pinning provider is trusted to name the content: a provider that
 * reports a different CID fails the whole put, because a wrong CID on-chain
 * is permanent. `put` resolves only once enough providers confirmed the pin
 * AND a gateway served bytes hashing to `trace_hash`. See
 * docs/architecture.md, "IPFS trace storage".
 *
 * ## Confidentiality / public-data boundary
 *
 * Everything this module produces is PUBLIC and permanent:
 * - the pinned bytes (anyone with the CID can fetch them from any gateway),
 * - the CID and its `trace_hash` (published on-chain in reasoning-registry),
 * - the gateway probe evidence returned by {@link TraceAvailabilityChecker}.
 *
 * Therefore trace content MUST NOT contain secrets (private keys, seed
 * phrases, API tokens, x402 payment signatures). Callers are responsible for
 * redacting before serialization; {@link assertNoSecrets} is a last-line
 * guard that refuses to pin bytes matching well-known secret shapes so a
 * leaked key can never become a permanent, content-addressed artifact.
 *
 * ## Retention & archival policy (issue #331)
 *
 * - On-chain metadata (trace_hash, CID, Merkle batch roots, event-derived
 *   indexes) is retained for the lifetime of the Soroban contract instance
 *   and is subject to Soroban TTL: entries expire unless extended. The
 *   registry is responsible for extending TTL on live entries; archival
 *   manifests below capture the durable, verifiable record of what was
 *   published so it can be re-verified after any TTL lapse or storage
 *   migration.
 * - Signed traces and Merkle batches are content-addressed: their identity
 *   is `sha256(bytes)` and the CIDv1 raw multihash. As long as the bytes are
 *   retrievable from any gateway (or restored from an archive), verification
 *   against the on-chain `trace_hash` succeeds regardless of which gateway
 *   or storage backend serves them.
 * - Off-chain content storage (IPFS pinning providers) is best-effort and
 *   NOT guaranteed by the chain. Retention of the bytes depends on pinning
 *   providers and archival manifests; see {@link buildArchiveManifest} and
 *   {@link verifyArchiveManifest} for the verifiable record and
 *   {@link recoverTraceContent} for gateway-unavailable recovery.
 * - Key rotation and storage migration are compatible with existing trace
 *   verification because verification depends only on content hashes and
 *   CIDs, never on the publishing key or storage location.
 */
import { createHash } from "node:crypto";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import type { TraceStore } from "./trace.js";

/** One IPFS block: kubo's `chunker=size-1048576` keeps the root a raw leaf. */
export const MAX_TRACE_BYTES = 1024 * 1024;

/**
 * Patterns that must never appear in serialized trace bytes. These are
 * deliberately conservative: a false positive only blocks a pin (recoverable),
 * while a false negative would publish a secret permanently (unrecoverable).
 */
const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  // Stellar secret seeds (S... 56 base32 chars).
  { name: "stellar-secret-seed", re: /\bS[A-Z2-7]{55}\b/ },
  // PEM-encoded private keys.
  { name: "pem-private-key", re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
  // Common bearer / API token shapes.
  { name: "bearer-token", re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/ },
  { name: "api-key", re: /\b(?:api[_-]?key|secret[_-]?key|private[_-]?key)\b\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{16,}/i },
];

/**
 * Throws {@link TraceStoreIntegrityError} when `bytes` contain a recognizable
 * secret. This is a guard, not a redactor: callers must redact before
 * serialization; this only prevents an accidental leak from being pinned.
 */
export function assertNoSecrets(bytes: Uint8Array): void {
  const text = Buffer.from(bytes).toString("utf8");
  for (const { name, re } of SECRET_PATTERNS) {
    if (re.test(text)) {
      throw new TraceStoreIntegrityError(
        `refusing to pin trace: detected ${name} in serialized content; redact secrets before publishing`,
      );
    }
  }
}

export class TraceStoreIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceStoreIntegrityError";
  }
}

export interface PinAttempt {
  provider: string;
  attempt: number;
  ok: boolean;
  error?: string;
}

export class TracePinError extends Error {
  constructor(
    message: string,
    readonly attempts: PinAttempt[],
  ) {
    super(message);
    this.name = "TracePinError";
  }
}

export class TraceGatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceGatewayError";
  }
}

export async function rawCidForBytes(bytes: Uint8Array): Promise<{ cid: string; digestHex: string }> {
  const mh = await sha256.digest(bytes);
  return { cid: CID.createV1(raw.code, mh).toString(), digestHex: Buffer.from(mh.digest).toString("hex") };
}

/** CID equality by value (codec + multihash), not by string encoding. */
export function sameCid(a: string, b: string): boolean {
  try {
    return CID.parse(a).toV1().equals(CID.parse(b).toV1());
  } catch {
    return false;
  }
}

/**
 * Distinct, non-success outcomes when resolving indexed trace content through
 * the independent verifier. `unavailable` means the content could not be
 * fetched at all; `hash-mismatch` means bytes were served but did not hash to
 * the expected `trace_hash`/CID. Neither is ever treated as success.
 */
export type TraceContentStatus = "verified" | "unavailable" | "hash-mismatch";

export interface TraceContentResult {
  status: TraceContentStatus;
  /** CID the indexer referenced for this trace event. */
  cid: string;
  /** `trace_hash` published on-chain next to the CID. */
  traceHash: string;
  /** Present only when `status === "verified"`. */
  bytes?: Uint8Array;
  /** Human-readable detail for non-verified states. */
  reason?: string;
}

/**
 * Default TTL for cached verified trace bytes. Entries are additionally
 * invalidated whenever the committed hash or registry state changes, so the
 * TTL only bounds how long a verified entry may be reused without re-checking.
 */
export const VERIFIED_TRACE_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Cache key isolating verified trace bytes by network, registry, trace ID and
 * committed hash. Any change to one of these dimensions yields a distinct key,
 * so a stale entry can never be served for a different commitment.
 */
export interface VerifiedTraceCacheKey {
  network: string;
  registry: string;
  traceId: string;
  committedHash: string;
}

export function verifiedTraceCacheKey(k: VerifiedTraceCacheKey): string {
  return [k.network, k.registry, k.traceId, k.committedHash.toLowerCase()].join("|");
}

interface VerifiedTraceCacheEntry {
  bytes: Uint8Array;
  committedHash: string;
  registryState: string;
  expiresAt: number;
}

/**
 * In-memory cache of verified trace bytes. Only bytes that already passed
 * hash verification are ever stored; entries expire after `ttlMs` and are
 * invalidated on committed-hash mismatch or changed registry state.
 */
export class VerifiedTraceCache {
  private readonly entries = new Map<string, VerifiedTraceCacheEntry>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(o: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = o.ttlMs ?? VERIFIED_TRACE_CACHE_TTL_MS;
    this.now = o.now ?? (() => Date.now());
  }

  get(key: VerifiedTraceCacheKey, registryState: string): Uint8Array | undefined {
    const id = verifiedTraceCacheKey(key);
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(id);
      return undefined;
    }
    if (entry.committedHash !== key.committedHash.toLowerCase() || entry.registryState !== registryState) {
      this.entries.delete(id);
      return undefined;
    }
    return entry.bytes;
  }

  set(key: VerifiedTraceCacheKey, registryState: string, bytes: Uint8Array): void {
    this.entries.set(verifiedTraceCacheKey(key), {
      bytes,
      committedHash: key.committedHash.toLowerCase(),
      registryState,
      expiresAt: this.now() + this.ttlMs,
    });
  }

  invalidate(key: VerifiedTraceCacheKey): void {
    this.entries.delete(verifiedTraceCacheKey(key));
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Resolves trace content for an indexed event by fetching through the
 * independent verifier and checking the served bytes against the expected
 * `trace_hash`. Never trusts indexed data: a mismatch is reported as
 * `hash-mismatch`, a fetch failure as `unavailable`.
 */
export async function resolveVerifiedTraceContent(
  verifier: { fetch(cid: string, signal?: AbortSignal): Promise<Uint8Array> },
  ref: { cid: string; traceHash: string },
  signal?: AbortSignal,
): Promise<TraceContentResult> {
  let bytes: Uint8Array;
  try {
    bytes = await verifier.fetch(ref.cid, signal);
  } catch (err) {
    return { status: "unavailable", cid: ref.cid, traceHash: ref.traceHash, reason: errorText(err) };
  }
  const digestHex = createHash("sha256").update(bytes).digest("hex");
  if (digestHex !== ref.traceHash.toLowerCase()) {
    return {
      status: "hash-mismatch",
      cid: ref.cid,
      traceHash: ref.traceHash,
      reason: `served bytes hash to ${digestHex}, expected ${ref.traceHash}`,
    };
  }
  return { status: "verified", cid: ref.cid, traceHash: ref.traceHash, bytes };
}

/**
 * A single gateway probe outcome. `available` means the gateway served bytes
 * hashing to the expected `trace_hash`; `missing` means the gateway could not
 * serve the content; `tampered` means bytes were served but did not match.
 */
export type GatewayProbeStatus = "available" | "missing" | "tampered";

export interface GatewayProbeResult {
  gateway: string;
  status: GatewayProbeStatus;
  /** HTTP status when the gateway responded, if any. */
  httpStatus?: number;
  /** Human-readable detail for non-available states. */
  reason?: string;
}

export interface TraceAvailabilityEvidence {
  cid: string;
  traceHash: string;
  /** True when at least one gateway served bytes matching `traceHash`. */
  available: boolean;
  /** True when any gateway served bytes that did not match `traceHash`. */
  tampered: boolean;
  probes: GatewayProbeResult[];
  checkedAt: string;
}

export interface TraceAvailabilityCheckerOptions {
  /** Gateway base URLs, e.g. `https://ipfs.io/ipfs/`. */
  gateways: string[];
  /** Per-gateway fetch timeout in milliseconds. */
  timeoutMs?: number;
  /** Injectable fetch for deterministic tests. */
  fetchImpl?: typeof fetch;
}

function gatewayUrl(base: string, cid: string): string {
  return `${base.replace(/\/+$/, "")}/${cid}`;
}

/**
 * Samples trace CIDs across configurable IPFS gateways and verifies the served
 * bytes against the on-chain `trace_hash`. Read-only: it never rewrites
 * registry data, it only records availability evidence and reports failures.
 */
export class TraceAvailabilityChecker {
  private readonly gateways: string[];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(o: TraceAvailabilityCheckerOptions) {
    if (!o.gateways.length) throw new TraceGatewayError("at least one gateway is required");
    this.gateways = o.gateways;
    this.timeoutMs = o.timeoutMs ?? 10_000;
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  /**
   * Probes every configured gateway for `ref.cid` and verifies the served
   * bytes against `ref.traceHash`. Never throws for gateway failures: each
   * outcome is captured in the returned evidence so callers can report it.
   */
  async check(ref: { cid: string; traceHash: string }): Promise<TraceAvailabilityEvidence> {
    const expected = ref.traceHash.toLowerCase();
    const probes = await Promise.all(
      this.gateways.map((gateway) => this.probe(gateway, ref.cid, expected)),
    );
    const available = probes.some((p) => p.status === "available");
    const tampered = probes.some((p) => p.status === "tampered");
    return {
      cid: ref.cid,
      traceHash: ref.traceHash,
      available,
      tampered,
      probes,
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * Samples a batch of trace references and returns evidence for each. Order
   * is preserved so callers can correlate results with their input list.
   */
  async sample(refs: Array<{ cid: string; traceHash: string }>): Promise<TraceAvailabilityEvidence[]> {
    const out: TraceAvailabilityEvidence[] = [];
    for (const ref of refs) {
      out.push(await this.check(ref));
    }
    return out;
  }
  const sorted = [...entries].sort((a, b) => (a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0));
  const manifestHash = createHash("sha256").update(canonicalEntries(entries)).digest("hex");
  return { version: 1, createdAt, entries: sorted, manifestHash };
}

  private async probe(gateway: string, cid: string, expectedHash: string): Promise<GatewayProbeResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await this.fetchImpl(gatewayUrl(gateway, cid), { signal: controller.signal });
      if (!res.ok) {
        return {
          gateway,
          status: "missing",
          httpStatus: res.status,
          reason: `gateway responded ${res.status}`,
        };
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const digestHex = createHash("sha256").update(bytes).digest("hex");
      if (digestHex !== expectedHash) {
        return {
          gateway,
          status: "tampered",
          httpStatus: res.status,
          reason: `served bytes hash to ${digestHex}, expected ${expectedHash}`,
        };
      }
      return { gateway, status: "available", httpStatus: res.status };
    } catch (err) {
      return { gateway, status: "missing", reason: errorText(err) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  return problems;
}

/**
 * Recovers trace content when a gateway is unavailable: first tries inline
 * archive content, then falls back to the provided verifier. Returns a
 * {@link TraceContentResult} so callers get the same verified/unavailable/
 * hash-mismatch semantics as {@link resolveVerifiedTraceContent}.
 */
export async function recoverTraceContent(
  entry: ArchiveManifestEntry,
  verifier?: { fetch(cid: string, signal?: AbortSignal): Promise<Uint8Array> },
  signal?: AbortSignal,
): Promise<TraceContentResult> {
  if (entry.contentBase64 !== undefined) {
    const bytes = Buffer.from(entry.contentBase64, "base64");
    const digestHex = createHash("sha256").update(bytes).digest("hex");
    if (digestHex !== entry.traceHash.toLowerCase()) {
      return {
        status: "hash-mismatch",
        cid: entry.cid,
        traceHash: entry.traceHash,
        reason: `archive content hashes to ${digestHex}, expected ${entry.traceHash}`,
      };
    }
    return { status: "verified", cid: entry.cid, traceHash: entry.traceHash, bytes };
  }
  if (!verifier) {
    return {
      status: "unavailable",
      cid: entry.cid,
      traceHash: entry.traceHash,
      reason: "no inline archive content and no verifier available",
    };
  }
  return resolveVerifiedTraceContent(verifier, { cid: entry.cid, traceHash: entry.traceHash }, signal);
}

export interface TraceContentCache {
  get(cid: string): Uint8Array | undefined;
  set(cid: string, bytes: Uint8Array): void;
}

export interface TraceRetrievalResult extends TraceContentResult {
  /** Per-gateway probe outcomes observed during retrieval. */
  probes: GatewayProbeResult[];
}

/**
 * Reports availability failures from a batch of evidence without mutating any
 * registry data. Returns the subset of evidence that is not fully available
 * (missing on all gateways or tampered on any gateway).
 */
export function reportAvailabilityFailures(
  evidence: TraceAvailabilityEvidence[],
): TraceAvailabilityEvidence[] {
  return evidence.filter((e) => !e.available || e.tampered);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
