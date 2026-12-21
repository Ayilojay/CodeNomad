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
   * Probes every configured gateway for `cid` and verifies the served bytes
   * against `traceHash`. Each gateway fetch is bounded by `timeoutMs`; a
   * gateway that times out or errors is reported as `missing`, while bytes
   * that do not hash to `traceHash` are reported as `tampered`.
   */
  async check(cid: string, traceHash: string): Promise<TraceAvailabilityEvidence> {
    const expected = traceHash.toLowerCase();
    const probes = await Promise.all(
      this.gateways.map((gateway) => this.probeGateway(gateway, cid, expected)),
    );
    const available = probes.some((p) => p.status === "available");
    const tampered = probes.some((p) => p.status === "tampered");
    return { cid, traceHash, available, tampered, probes, checkedAt: new Date().toISOString() };
  }

  private async probeGateway(
    gateway: string,
    cid: string,
    expectedHash: string,
  ): Promise<GatewayProbeResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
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
    }
  }
}

/**
 * Resilient multi-gateway trace retrieval. Tries each configured gateway in
 * order under a bounded per-attempt timeout, retrying transient failures, and
 * verifies the exact served bytes against the committed `trace_hash` before
 * returning them. A gateway that serves bytes not matching the hash is never
 * treated as verified; it is recorded as `tampered` and retrieval continues to
 * the next gateway. When no gateway yields verified bytes, the result
 * distinguishes `unavailable` (nothing served) from `hash-mismatch` (only
 * invalid bytes were served).
 */
export interface TraceRetrievalOptions {
  /** Gateway base URLs, tried in order. */
  gateways: string[];
  /** Per-attempt fetch timeout in milliseconds. */
  timeoutMs?: number;
  /** Number of attempts per gateway before moving on. */
  maxAttempts?: number;
  /** Injectable fetch for deterministic tests. */
  fetchImpl?: typeof fetch;
  /** Optional cache keyed by CID; only verified bytes are ever cached. */
  cache?: TraceContentCache;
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
 * Retrieves trace content across configured gateways with bounded timeouts,
 * retries, and exact hash verification. Verified bytes may be served from the
 * optional cache; unverified bytes are never cached or returned.
 */
export async function retrieveVerifiedTraceContent(
  ref: { cid: string; traceHash: string },
  options: TraceRetrievalOptions,
): Promise<TraceRetrievalResult> {
  if (!options.gateways.length) throw new TraceGatewayError("at least one gateway is required");
  const expected = ref.traceHash.toLowerCase();
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
  const fetchImpl = options.fetchImpl ?? fetch;
  const probes: GatewayProbeResult[] = [];

  const cached = options.cache?.get(ref.cid);
  if (cached) {
    const digestHex = createHash("sha256").update(cached).digest("hex");
    if (digestHex === expected) {
      return { status: "verified", cid: ref.cid, traceHash: ref.traceHash, bytes: cached, probes };
    }
  }

  let sawTampered = false;
  for (const gateway of options.gateways) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(gatewayUrl(gateway, ref.cid), { signal: controller.signal });
        if (!res.ok) {
          probes.push({
            gateway,
            status: "missing",
            httpStatus: res.status,
            reason: `gateway responded ${res.status}`,
          });
          break;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        const digestHex = createHash("sha256").update(bytes).digest("hex");
        if (digestHex !== expected) {
          sawTampered = true;
          probes.push({
            gateway,
            status: "tampered",
            httpStatus: res.status,
            reason: `served bytes hash to ${digestHex}, expected ${expected}`,
          });
          break;
        }
        probes.push({ gateway, status: "available", httpStatus: res.status });
        options.cache?.set(ref.cid, bytes);
        return { status: "verified", cid: ref.cid, traceHash: ref.traceHash, bytes, probes };
      } catch (err) {
        probes.push({ gateway, status: "missing", reason: errorText(err) });
      } finally {
        clearTimeout(timer);
      }
    }
  }

  if (sawTampered) {
    return {
      status: "hash-mismatch",
      cid: ref.cid,
      traceHash: ref.traceHash,
      reason: `no gateway served bytes matching ${ref.traceHash}`,
      probes,
    };
  }
  return {
    status: "unavailable",
    cid: ref.cid,
    traceHash: ref.traceHash,
    reason: "no gateway could serve the requested content",
    probes,
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
