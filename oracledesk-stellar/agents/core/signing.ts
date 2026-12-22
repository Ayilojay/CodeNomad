/**
 * Off-chain Ed25519 agent key binding and trace attestations (#53).
 *
 * An agent binds dedicated Ed25519 signing keys to their registered address
 * with on-chain proof of possession, and signs domain-separated trace attestations
 * that can be verified independently by any consumer offline without trusting
 * the registry admin.
 *
 * Byte layout for key binding message:
 *   "oracledesk-agent-key-v1"               23 ASCII bytes, domain tag
 *   || network_id                           32 bytes, sha256(network passphrase)
 *   || ScVal-XDR(registry contract address) 40 bytes for a C... address
 *   || ScVal-XDR(agent address)             36 bytes for G... or 40 bytes for C...
 *   || public_key                           32 bytes raw Ed25519 public key
 *
 * Byte layout for trace attestation message:
 *   "oracledesk-trace-v1"                   19 ASCII bytes, domain tag
 *   || network_id                           32 bytes, sha256(network passphrase)
 *   || ScVal-XDR(registry contract address) 40 bytes for a C... address
 *   || ScVal-XDR(agent address)             36 bytes for G... or 40 bytes for C...
 *   || market_id                            u64 big-endian (8 bytes)
 *   || action_tag                           1 byte (0..7 canonical, 8 Other + sym XDR)
 *   || trace_hash                           32 bytes
 */

import { createHash } from "node:crypto";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { toTraceAction, type TraceActionString, type TraceActionType } from "./trace.js";

const KEY_BIND_DOMAIN = Buffer.from("oracledesk-agent-key-v1", "ascii");
const TRACE_SIG_DOMAIN = Buffer.from("oracledesk-trace-v1", "ascii");

/** Order of the Ed25519 base-point subgroup. */
const GROUP_ORDER = (1n << 252n) + 27742317777372353535851937790883648493n;

export function actionToAttestationBytes(action: TraceActionType | TraceActionString): Buffer {
  const act = typeof action === "string" ? toTraceAction(action) : action;
  switch (act.tag) {
    case "CreateMarket":
      return Buffer.from([0]);
    case "ProposeMarket":
      return Buffer.from([1]);
    case "Buy":
      return Buffer.from([2]);
    case "Sell":
      return Buffer.from([3]);
    case "Skip":
      return Buffer.from([4]);
    case "Redeem":
      return Buffer.from([5]);
    case "ClaimRemainder":
      return Buffer.from([6]);
    case "Resolve":
      return Buffer.from([7]);
    case "Other": {
      const symScVal = xdr.ScVal.scvSymbol(act.values[0]);
      return Buffer.concat([Buffer.from([8]), symScVal.toXDR()]);
    }
  }
}

export interface KeyBindContext {
  networkPassphrase: string;
  registryId: string;
  agent: string;
  publicKey: Uint8Array;
}

export interface TraceAttestationContext {
  networkPassphrase: string;
  registryId: string;
  agent: string;
  marketId: bigint;
  action: TraceActionType | TraceActionString;
  traceHash: Uint8Array;
}

export interface AttestationSignature {
  publicKey: Uint8Array;
  signature: Uint8Array;
}

export function buildKeyBindMessage(ctx: KeyBindContext): Uint8Array {
  if (ctx.publicKey.length !== 32) {
    throw new Error(`publicKey must be 32 bytes, got ${ctx.publicKey.length}`);
  }
  return Buffer.concat([
    KEY_BIND_DOMAIN,
    createHash("sha256").update(ctx.networkPassphrase).digest(),
    Address.fromString(ctx.registryId).toScVal().toXDR(),
    Address.fromString(ctx.agent).toScVal().toXDR(),
    Buffer.from(ctx.publicKey),
  ]);
}

export function buildTraceAttestationMessage(ctx: TraceAttestationContext): Uint8Array {
  if (ctx.traceHash.length !== 32) {
    throw new Error(`traceHash must be 32 bytes, got ${ctx.traceHash.length}`);
  }
  const marketIdBuf = Buffer.alloc(8);
  marketIdBuf.writeBigUInt64BE(ctx.marketId);
  const actionBuf = actionToAttestationBytes(ctx.action);

  return Buffer.concat([
    TRACE_SIG_DOMAIN,
    createHash("sha256").update(ctx.networkPassphrase).digest(),
    Address.fromString(ctx.registryId).toScVal().toXDR(),
    Address.fromString(ctx.agent).toScVal().toXDR(),
    marketIdBuf,
    actionBuf,
    Buffer.from(ctx.traceHash),
  ]);
}

export function signKeyBind(
  keypair: Keypair,
  ctx: Omit<KeyBindContext, "publicKey">,
): AttestationSignature {
  const pubkey = new Uint8Array(keypair.rawPublicKey());
  const msg = buildKeyBindMessage({ ...ctx, publicKey: pubkey });
  const sig = new Uint8Array(keypair.sign(Buffer.from(msg)));
  return { publicKey: pubkey, signature: sig };
}

export function verifyKeyBind(
  publicKey: Uint8Array,
  signature: Uint8Array,
  ctx: Omit<KeyBindContext, "publicKey">,
): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  const s = BigInt(`0x${Buffer.from(signature.slice(32)).reverse().toString("hex")}`);
  if (s >= GROUP_ORDER) return false;
  const msg = Buffer.from(buildKeyBindMessage({ ...ctx, publicKey }));
  const key = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(publicKey)));
  return key.verify(msg, Buffer.from(signature));
}

export function signTraceAttestation(
  keypair: Keypair,
  ctx: TraceAttestationContext,
): AttestationSignature {
  const pubkey = new Uint8Array(keypair.rawPublicKey());
  const msg = buildTraceAttestationMessage(ctx);
  const sig = new Uint8Array(keypair.sign(Buffer.from(msg)));
  return { publicKey: pubkey, signature: sig };
}

export function verifyTraceAttestation(
  publicKey: Uint8Array,
  signature: Uint8Array,
  ctx: TraceAttestationContext,
): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  const s = BigInt(`0x${Buffer.from(signature.slice(32)).reverse().toString("hex")}`);
  if (s >= GROUP_ORDER) return false;
  const msg = Buffer.from(buildTraceAttestationMessage(ctx));
  const key = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(publicKey)));
  return key.verify(msg, Buffer.from(signature));
}

// ---------------------------------------------------------------------------
// Remote signing service operational controls (#360)
//
// The remote signing service is hardened with:
// - authentication hooks that default-deny unauthenticated requests;
// - bounded request size and request timeouts;
// - replay handling keyed by request id / nonce;
// - a durable audit interface and readiness checks;
// - redacted operational logging (never logs secrets or raw signing material).
//
// The safe dry-run default is preserved: live signing remains behind the
// existing explicit opt-in, authorization, and treasury risk controls.
// ---------------------------------------------------------------------------

/** Maximum accepted request body size in bytes. */
export const MAX_SIGN_REQUEST_BYTES = 16 * 1024;
/** Maximum time a signing request may take before it is aborted. */
export const SIGN_REQUEST_TIMEOUT_MS = 5_000;

/** Authentication hook. Must return true to authorize a request. */
export type SignAuthHook = (req: SignRequest) => boolean | Promise<boolean>;

/** Durable audit sink. Implementations must persist entries across restarts. */
export interface SignAuditSink {
  append(entry: SignAuditEntry): Promise<void>;
  list(): Promise<ReadonlyArray<SignAuditEntry>>;
}

/** A single durable audit record. Never contains secrets or raw signing material. */
export interface SignAuditEntry {
  requestId: string;
  status: "accepted" | "rejected" | "duplicate" | "timeout" | "error";
  reason?: string;
  at: number;
}

/** Incoming remote signing request. */
export interface SignRequest {
  requestId: string;
  /** Opaque payload; never logged verbatim. */
  payload: string;
  /** Optional bearer credential; never logged. */
  authToken?: string;
}

/** Result of handling a signing request. */
export interface SignResponse {
  requestId: string;
  status: "accepted" | "rejected" | "duplicate" | "timeout" | "error";
  reason?: string;
}

/** Readiness probe result. */
export interface ReadinessResult {
  ready: boolean;
  checks: Record<string, boolean>;
}

/** Deterministic clock fixture for tests. */
export type SignClock = () => number;

/** In-memory durable audit sink (default; replace with a persistent store). */
export class MemorySignAuditSink implements SignAuditSink {
  private readonly entries: SignAuditEntry[] = [];
  async append(entry: SignAuditEntry): Promise<void> {
    this.entries.push(entry);
  }
  async list(): Promise<ReadonlyArray<SignAuditEntry>> {
    return [...this.entries];
  }
}

/** Redact a request for operational logging: never emit secrets or raw payload. */
export function redactSignRequest(req: SignRequest): Record<string, unknown> {
  return {
    requestId: req.requestId,
    payloadBytes: Buffer.byteLength(req.payload, "utf8"),
    hasAuth: Boolean(req.authToken),
  };
}

/**
 * Remote signing service with operational controls.
 *
 * Default-deny: requests are rejected unless an auth hook authorizes them.
 * Live signing is never performed here; this only gates and audits requests,
 * preserving the safe dry-run default and existing risk controls.
 */
export class RemoteSigningService {
  private readonly seen = new Set<string>();
  private readonly authHook: SignAuthHook;
  private readonly audit: SignAuditSink;
  private readonly clock: SignClock;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;

  constructor(opts: {
    authHook?: SignAuthHook;
    audit?: SignAuditSink;
    clock?: SignClock;
    maxBytes?: number;
    timeoutMs?: number;
  } = {}) {
    // Default-deny when no auth hook is supplied.
    this.authHook = opts.authHook ?? (() => false);
    this.audit = opts.audit ?? new MemorySignAuditSink();
    this.clock = opts.clock ?? (() => Date.now());
    this.maxBytes = opts.maxBytes ?? MAX_SIGN_REQUEST_BYTES;
    this.timeoutMs = opts.timeoutMs ?? SIGN_REQUEST_TIMEOUT_MS;
  }

  /** Readiness check: audit sink reachable and service configured. */
  async readiness(): Promise<ReadinessResult> {
    const checks: Record<string, boolean> = {};
    try {
      await this.audit.list();
      checks.audit = true;
    } catch {
      checks.audit = false;
    }
    checks.auth = typeof this.authHook === "function";
    checks.bounds = this.maxBytes > 0 && this.timeoutMs > 0;
    return { ready: Object.values(checks).every(Boolean), checks };
  }

  /** Reconcile persisted intents on restart before accepting new work. */
  async reconcile(): Promise<ReadonlyArray<SignAuditEntry>> {
    const entries = await this.audit.list();
    for (const e of entries) {
      if (e.status === "accepted") this.seen.add(e.requestId);
    }
    return entries;
  }

  /** Handle a single signing request with all operational controls. */
  async handle(req: SignRequest): Promise<SignResponse> {
    const at = this.clock();
    const record = async (
      status: SignResponse["status"],
      reason?: string,
    ): Promise<SignResponse> => {
      await this.audit.append({ requestId: req.requestId, status, reason, at });
      return { requestId: req.requestId, status, reason };
    };

    // Bounded request size.
    if (Buffer.byteLength(req.payload, "utf8") > this.maxBytes) {
      return record("rejected", "payload_too_large");
    }

    // Replay handling: duplicate request ids are never re-executed.
    if (this.seen.has(req.requestId)) {
      return record("duplicate", "replay");
    }

    // Default-deny authentication.
    let authorized = false;
    try {
      authorized = await this.withTimeout(Promise.resolve(this.authHook(req)));
    } catch {
      return record("timeout", "auth_timeout");
    }
    if (!authorized) {
      return record("rejected", "unauthorized");
    }

    // Mark seen before accepting to prevent concurrent duplicate work.
    this.seen.add(req.requestId);
    return record("accepted");
  }

  private async withTimeout<T>(p: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// Least-privilege signer policy generation (#67)
//
// A signer policy is generated from an explicit deployment/workflow manifest.
// Each manifest entry names a contract, a function, and the argument values
// that the agent is permitted to sign. The generator derives a stable argument
// hash for every entry and emits a signer allowlist keyed by
// (contract, function, argumentHash).
//
// Operational notes:
// - The manifest is explicit: nothing is permitted unless it appears in the
//   manifest. There is no wildcard or implicit allow.
// - The generated policy is a pure data structure. It never submits a
//   transaction and never bypasses on-chain risk controls; it only describes
//   which invocations an off-chain signer may authorize. The safe dry-run
//   default is preserved.
// - `diffSignerPolicy` renders a reviewable, line-oriented diff of each
//   contract/function/argument-hash entry so reviewers can inspect additions
//   and removals before a policy is adopted.
// ---------------------------------------------------------------------------

/** A single permitted invocation declared in a deployment/workflow manifest. */
export interface SignerPolicyManifestEntry {
  /** Contract address (C...) the invocation targets. */
  contract: string;
  /** Contract function name. */
  function: string;
  /** Argument values, in call order, that identify the invocation. */
  args: ReadonlyArray<string | number | bigint | boolean>;
}

/** Explicit deployment/workflow manifest consumed by the generator. */
export interface SignerPolicyManifest {
  entries: ReadonlyArray<SignerPolicyManifestEntry>;
}

/** A single allowlist rule keyed by contract, function, and argument hash. */
export interface SignerPolicyRule {
  contract: string;
  function: string;
  argumentHash: string;
}

/** Generated signer allowlist. */
export interface SignerPolicy {
  rules: ReadonlyArray<SignerPolicyRule>;
}

/** A single line in a reviewable signer policy diff. */
export interface SignerPolicyDiffLine {
  kind: "add" | "remove" | "context";
  text: string;
}
