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
// Least-privilege signer policy generation (#359)
//
// Generates signer allowlists from an explicit deployment/workflow manifest
// and renders a reviewable diff showing each contract, function, and argument
// hash. Dry-run is the default: live application remains behind the existing
// explicit opt-in, authorization, and treasury risk controls.
// ---------------------------------------------------------------------------

/** A single permitted invocation in the manifest. */
export interface SignerPolicyEntry {
  contract: string;
  fn: string;
  /** Canonical argument values; hashed to produce the allowlist key. */
  args: ReadonlyArray<string>;
}

/** Explicit deployment/workflow manifest describing permitted invocations. */
export interface SignerPolicyManifest {
  networkPassphrase: string;
  signer: string;
  entries: ReadonlyArray<SignerPolicyEntry>;
}

/** A resolved allowlist rule with a deterministic argument hash. */
export interface SignerAllowlistRule {
  contract: string;
  fn: string;
  argHash: string;
}

/** Generated signer allowlist. */
export interface SignerAllowlist {
  networkPassphrase: string;
  signer: string;
  rules: ReadonlyArray<SignerAllowlistRule>;
}

/** A single line in a reviewable policy diff. */
export interface SignerPolicyDiffLine {
  kind: "add" | "remove" | "unchanged";
  contract: string;
  fn: string;
  argHash: string;
}

/** Reviewable diff between two generated allowlists. */
export interface SignerPolicyDiff {
  lines: ReadonlyArray<SignerPolicyDiffLine>;
  added: number;
  removed: number;
}

/** Result of applying a policy. Dry-run is always the default. */
export interface SignerPolicyApplyResult {
  dryRun: boolean;
  applied: boolean;
  diff: SignerPolicyDiff;
  reason?: string;
}

/** Deterministic argument hash for an allowlist rule. */
export function hashSignerArgs(args: ReadonlyArray<string>): string {
  const h = createHash("sha256");
  for (const arg of args) {
    const buf = Buffer.from(arg, "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(buf.length);
    h.update(len);
    h.update(buf);
  }
  return h.digest("hex");
}

function ruleKey(rule: SignerAllowlistRule): string {
  return `${rule.contract}\u0000${rule.fn}\u0000${rule.argHash}`;
}

/** Generate a least-privilege signer allowlist from an explicit manifest. */
export function generateSignerAllowlist(manifest: SignerPolicyManifest): SignerAllowlist {
  const seen = new Set<string>();
  const rules: SignerAllowlistRule[] = [];
  for (const entry of manifest.entries) {
    const rule: SignerAllowlistRule = {
      contract: entry.contract,
      fn: entry.fn,
      argHash: hashSignerArgs(entry.args),
    };
    const key = ruleKey(rule);
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push(rule);
  }
  rules.sort((a, b) => ruleKey(a).localeCompare(ruleKey(b)));
  return {
    networkPassphrase: manifest.networkPassphrase,
    signer: manifest.signer,
    rules,
  };
}

/** Render a reviewable diff between a previous and next allowlist. */
export function diffSignerAllowlists(
  previous: SignerAllowlist,
  next: SignerAllowlist,
): SignerPolicyDiff {
  const prevMap = new Map(previous.rules.map((r) => [ruleKey(r), r]));
  const nextMap = new Map(next.rules.map((r) => [ruleKey(r), r]));
  const keys = new Set<string>([...prevMap.keys(), ...nextMap.keys()]);
  const lines: SignerPolicyDiffLine[] = [];
  let added = 0;
  let removed = 0;
  for (const key of [...keys].sort((a, b) => a.localeCompare(b))) {
    const prev = prevMap.get(key);
    const next = nextMap.get(key);
    if (prev && next) {
      lines.push({ kind: "unchanged", contract: next.contract, fn: next.fn, argHash: next.argHash });
    } else if (next) {
      added += 1;
      lines.push({ kind: "add", contract: next.contract, fn: next.fn, argHash: next.argHash });
    } else if (prev) {
      removed += 1;
      lines.push({ kind: "remove", contract: prev.contract, fn: prev.fn, argHash: prev.argHash });
    }
  }
  return { lines, added, removed };
}

/** Check whether an invocation is permitted by an allowlist. */
export function isInvocationPermitted(
  allowlist: SignerAllowlist,
  invocation: SignerPolicyEntry,
): boolean {
  const argHash = hashSignerArgs(invocation.args);
  return allowlist.rules.some(
    (r) => r.contract === invocation.contract && r.fn === invocation.fn && r.argHash === argHash,
  );
}

/**
 * Apply a generated allowlist. Dry-run is the default; live application
 * requires an explicit opt-in plus authorization and treasury risk controls.
 */
export function applySignerPolicy(
  previous: SignerAllowlist,
  next: SignerAllowlist,
  options: {
    dryRun?: boolean;
    authorized?: boolean;
    treasuryRiskApproved?: boolean;
  } = {},
): SignerPolicyApplyResult {
  const dryRun = options.dryRun !== false;
  const diff = diffSignerAllowlists(previous, next);
  if (dryRun) {
    return { dryRun: true, applied: false, diff };
  }
  if (!options.authorized) {
    return { dryRun: false, applied: false, diff, reason: "unauthorized" };
  }
  if (!options.treasuryRiskApproved) {
    return { dryRun: false, applied: false, diff, reason: "treasury-risk-unapproved" };
  }
  return { dryRun: false, applied: true, diff };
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

/** Deterministic clock abstraction for tests. */
export interface SignClock {
  now(): number;
}

/** Deterministic adapter abstraction for tests. */
export interface SignAdapter {
  submit(req: SignRequest): Promise<{ ok: boolean; ambiguous?: boolean }>;
}

/** Persisted intent used to reconcile uncertain submissions on restart. */
export interface SignIntent {
  requestId: string;
  status: "pending" | "submitted" | "confirmed" | "ambiguous";
  at: number;
}

/** Durable intent store. Implementations must persist across restarts. */
export interface SignIntentStore {
  get(requestId: string): Promise<SignIntent | undefined>;
  put(intent: SignIntent): Promise<void>;
  list(): Promise<ReadonlyArray<SignIntent>>;
}

/** Redacted operational log line. Never contains secrets or raw signing material. */
export interface SignLogEntry {
  requestId: string;
  event: string;
  at: number;
}

/** Redacted operational logger. */
export interface SignLogger {
  log(entry: SignLogEntry): void;
}

/**
 * Reconcile persisted intents before new work on restart. Uncertain
 * submissions are never blindly repeated.
 */
export async function reconcileSignIntents(
  store: SignIntentStore,
  logger?: SignLogger,
  clock?: SignClock,
): Promise<ReadonlyArray<SignIntent>> {
  const intents = await store.list();
  const reconciled: SignIntent[] = [];
  for (const intent of intents) {
    if (intent.status === "ambiguous" || intent.status === "submitted") {
      const next: SignIntent = {
        requestId: intent.requestId,
        status: "ambiguous",
        at: clock ? clock.now() : intent.at,
      };
      await store.put(next);
      reconciled.push(next);
      logger?.log({ requestId: intent.requestId, event: "reconciled-ambiguous", at: next.at });
    } else {
      reconciled.push(intent);
    }
  }
  return reconciled;
}

/**
 * Handle a remote signing request with auth, replay, timeout, and audit
 * controls. Dry-run is the default; live submission requires explicit opt-in.
 */
export async function handleSignRequest(
  req: SignRequest,
  deps: {
    auth: SignAuthHook;
    audit: SignAuditSink;
    intents: SignIntentStore;
    adapter: SignAdapter;
    clock: SignClock;
    logger?: SignLogger;
    dryRun?: boolean;
  },
): Promise<SignResponse> {
  const at = deps.clock.now();
  const dryRun = deps.dryRun !== false;

  if (Buffer.byteLength(req.payload, "utf8") > MAX_SIGN_REQUEST_BYTES) {
    await deps.audit.append({ requestId: req.requestId, status: "rejected", reason: "payload-too-large", at });
    return { requestId: req.requestId, status: "rejected", reason: "payload-too-large" };
  }

  const authorized = await deps.auth(req);
  if (!authorized) {
    await deps.audit.append({ requestId: req.requestId, status: "rejected", reason: "unauthorized", at });
    return { requestId: req.requestId, status: "rejected", reason: "unauthorized" };
  }

  const existing = await deps.intents.get(req.requestId);
  if (existing) {
    await deps.audit.append({ requestId: req.requestId, status: "duplicate", at });
    deps.logger?.log({ requestId: req.requestId, event: "duplicate", at });
    return { requestId: req.requestId, status: "duplicate" };
  }

  if (dryRun) {
    await deps.audit.append({ requestId: req.requestId, status: "accepted", reason: "dry-run", at });
    deps.logger?.log({ requestId: req.requestId, event: "dry-run", at });
    return { requestId: req.requestId, status: "accepted", reason: "dry-run" };
  }

  await deps.intents.put({ requestId: req.requestId, status: "pending", at });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), SIGN_REQUEST_TIMEOUT_MS);
  });

  try {
    const result = await Promise.race([deps.adapter.submit(req), timeout]);
    if (result === "timeout") {
      await deps.intents.put({ requestId: req.requestId, status: "ambiguous", at: deps.clock.now() });
      await deps.audit.append({ requestId: req.requestId, status: "timeout", at: deps.clock.now() });
      deps.logger?.log({ requestId: req.requestId, event: "timeout", at: deps.clock.now() });
      return { requestId: req.requestId, status: "timeout" };
    }
    if (result.ambiguous) {
      await deps.intents.put({ requestId: req.requestId, status: "ambiguous", at: deps.clock.now() });
      await deps.audit.append({ requestId: req.requestId, status: "error", reason: "ambiguous", at: deps.clock.now() });
      deps.logger?.log({ requestId: req.requestId, event: "ambiguous", at: deps.clock.now() });
      return { requestId: req.requestId, status: "error", reason: "ambiguous" };
    }
    if (!result.ok) {
      await deps.intents.put({ requestId: req.requestId, status: "pending", at: deps.clock.now() });
      await deps.audit.append({ requestId: req.requestId, status: "error", reason: "submit-failed", at: deps.clock.now() });
      deps.logger?.log({ requestId: req.requestId, event: "submit-failed", at: deps.clock.now() });
      return { requestId: req.requestId, status: "error", reason: "submit-failed" };
    }
    await deps.intents.put({ requestId: req.requestId, status: "confirmed", at: deps.clock.now() });
    await deps.audit.append({ requestId: req.requestId, status: "accepted", at: deps.clock.now() });
    deps.logger?.log({ requestId: req.requestId, event: "accepted", at: deps.clock.now() });
    return { requestId: req.requestId, status: "accepted" };
  } catch {
    await deps.intents.put({ requestId: req.requestId, status: "ambiguous", at: deps.clock.now() });
    await deps.audit.append({ requestId: req.requestId, status: "error", reason: "adapter-error", at: deps.clock.now() });
    deps.logger?.log({ requestId: req.requestId, event: "adapter-error", at: deps.clock.now() });
    return { requestId: req.requestId, status: "error", reason: "adapter-error" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
