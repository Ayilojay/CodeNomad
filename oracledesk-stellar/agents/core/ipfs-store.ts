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
   * Probes every configured gateway for `ref` and returns per-gateway
   * evidence. Never throws for a single gateway failure: unavailable and
   * tampered responses are recorded, not treated as verified.
   */
  async check(ref: { cid: string; traceHash: string }): Promise<TraceAvailabilityEvidence> {
    const probes = await Promise.all(this.gateways.map((g) => this.probe(g, ref)));
    return {
      cid: ref.cid,
      traceHash: ref.traceHash,
      available: probes.some((p) => p.status === "available"),
      tampered: probes.some((p) => p.status === "tampered"),
      probes,
      checkedAt: new Date().toISOString(),
    };
  }

  private async probe(gateway: string, ref: { cid: string; traceHash: string }): Promise<GatewayProbeResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(gatewayUrl(gateway, ref.cid), { signal: controller.signal });
      if (!res.ok) {
        return { gateway, status: "missing", httpStatus: res.status, reason: `HTTP ${res.status}` };
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const digestHex = createHash("sha256").update(bytes).digest("hex");
      if (digestHex !== ref.traceHash.toLowerCase()) {
        return {
          gateway,
          status: "tampered",
          httpStatus: res.status,
          reason: `served bytes hash to ${digestHex}, expected ${ref.traceHash}`,
        };
      }
      return { gateway, status: "available", httpStatus: res.status };
    } catch (err) {
      return { gateway, status: "missing", reason: errorText(err) };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Metadata-only trace discovery record. Deliberately excludes trace bytes:
 * discovery never exposes or bypasses the verified payment flow that gates
 * byte retrieval.
 */
export interface TraceMetadataRecord {
  /** Stable, opaque cursor for this record (its position in the index). */
  cursor: string;
  cid: string;
  traceHash: string;
  /** Optional on-chain/indexer metadata, never trace content. */
  agent?: string;
  timestamp?: string;
}

export interface TraceDiscoveryPage {
  records: TraceMetadataRecord[];
  /** Cursor to pass as `after` for the next page; absent when exhausted. */
  nextCursor?: string;
}

export interface TraceDiscoveryOptions {
  /** Maximum records per page. Bounded to keep pagination stable. */
  limit?: number;
  /** Opaque cursor returned by a previous page. */
  after?: string;
}

export const MAX_DISCOVERY_LIMIT = 100;

/**
 * Cursor-based, bounded, metadata-only trace discovery. Returns at most
 * `limit` records per page and a stable `nextCursor`; never returns trace
 * bytes. Callers must still go through the verified payment flow to fetch
 * content for any discovered `cid`/`traceHash`.
 */
export class TraceMetadataDiscovery {
  private readonly records: TraceMetadataRecord[];

  constructor(records: TraceMetadataRecord[]) {
    this.records = records;
  }

  page(opts: TraceDiscoveryOptions = {}): TraceDiscoveryPage {
    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 20)), MAX_DISCOVERY_LIMIT);
    let start = 0;
    if (opts.after !== undefined) {
      const idx = this.records.findIndex((r) => r.cursor === opts.after);
      if (idx === -1) throw new TraceGatewayError(`unknown discovery cursor: ${opts.after}`);
      start = idx + 1;
    }
    const slice = this.records.slice(start, start + limit);
    const hasMore = start + limit < this.records.length;
    return {
      records: slice,
      nextCursor: hasMore && slice.length > 0 ? slice[slice.length - 1].cursor : undefined,
    };
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
