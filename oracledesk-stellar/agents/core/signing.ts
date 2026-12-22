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
    len.writeUInt32BE(buf.length, 0);
    h.update(len);
    h.update(buf);
  }
  return h.digest("hex");
}

// ---------------------------------------------------------------------------
// Multisig transaction signing coordination (#361)
//
// Coordinates bounded signature collection for a multisig transaction envelope.
// Envelopes are persisted, expire, and are validated against the exact payload
// they were created for. Stale or mismatched envelopes and duplicate participant
// signatures are rejected. Status is exposed without disclosing participant
// secrets. Dry-run remains the default; live submission stays behind the
// existing explicit opt-in, authorization, and treasury risk controls.
// ---------------------------------------------------------------------------

/** Deterministic clock abstraction for expiry and lifecycle tests. */
export interface SigningClock {
  now(): number;
}

/** Default wall-clock implementation. */
export const systemSigningClock: SigningClock = {
  now: () => Date.now(),
};

/** Persistence adapter for signing envelopes. */
export interface SigningEnvelopeStore {
  load(id: string): Promise<MultisigSigningEnvelope | undefined>;
  save(envelope: MultisigSigningEnvelope): Promise<void>;
  list(): Promise<ReadonlyArray<MultisigSigningEnvelope>>;
}

/** In-memory store used by default and by deterministic tests. */
export class InMemorySigningEnvelopeStore implements SigningEnvelopeStore {
  private readonly envelopes = new Map<string, MultisigSigningEnvelope>();

  async load(id: string): Promise<MultisigSigningEnvelope | undefined> {
    const env = this.envelopes.get(id);
    return env ? cloneEnvelope(env) : undefined;
  }

  async save(envelope: MultisigSigningEnvelope): Promise<void> {
    this.envelopes.set(envelope.id, cloneEnvelope(envelope));
  }

  async list(): Promise<ReadonlyArray<MultisigSigningEnvelope>> {
    return Array.from(this.envelopes.values()).map(cloneEnvelope);
  }
}

/** A single participant signature collected for an envelope. */
export interface ParticipantSignature {
  /** Participant identifier (public key or address); never a secret. */
  participant: string;
  /** Raw signature bytes. */
  signature: Uint8Array;
  /** Timestamp the signature was collected. */
  collectedAt: number;
}

/** Lifecycle state of a multisig signing envelope. */
export type MultisigEnvelopeStatus =
  | "collecting"
  | "ready"
  | "submitted"
  | "expired"
  | "rejected";

/** Persisted multisig signing envelope. */
export interface MultisigSigningEnvelope {
  id: string;
  /** Hex sha256 of the exact transaction payload this envelope signs. */
  payloadHash: string;
  /** Number of distinct participant signatures required. */
  threshold: number;
  /** Maximum number of signatures accepted (bounds collection). */
  maxSignatures: number;
  /** Creation timestamp (ms). */
  createdAt: number;
  /** Expiry timestamp (ms). */
  expiresAt: number;
  /** Collected signatures keyed by participant. */
  signatures: ReadonlyArray<ParticipantSignature>;
  status: MultisigEnvelopeStatus;
  /** Whether the envelope has been submitted on-chain. */
  submittedAt?: number;
  /** Whether a submission result is ambiguous and must not be blindly retried. */
  ambiguousSubmit?: boolean;
}

/** Public, redacted status view of an envelope. */
export interface MultisigEnvelopeStatusView {
  id: string;
  payloadHash: string;
  threshold: number;
  collected: number;
  maxSignatures: number;
  status: MultisigEnvelopeStatus;
  expiresAt: number;
  expired: boolean;
  participants: ReadonlyArray<string>;
  ambiguousSubmit: boolean;
}

/** Options for creating a signing envelope. */
export interface CreateEnvelopeOptions {
  id: string;
  payload: Uint8Array;
  threshold: number;
  maxSignatures?: number;
  ttlMs: number;
  clock?: SigningClock;
}

/** Options for submitting a ready envelope. */
export interface SubmitEnvelopeOptions {
  /** Explicit opt-in required for live submission. Defaults to dry-run. */
  live?: boolean;
  /** Authorization check; must resolve true for live submission. */
  authorize?: () => Promise<boolean>;
  /** Treasury risk control; must resolve true for live submission. */
  riskCheck?: () => Promise<boolean>;
  /** Adapter that performs the actual on-chain submission. */
  submit: (envelope: MultisigSigningEnvelope) => Promise<{ txHash: string }>;
  clock?: SigningClock;
}

/** Result of a submission attempt. */
export interface SubmitEnvelopeResult {
  dryRun: boolean;
  submitted: boolean;
  ambiguous: boolean;
  reason?: string;
  txHash?: string;
}

/** Error thrown when an envelope is stale, mismatched, or otherwise invalid. */
export class MultisigEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MultisigEnvelopeError";
  }
}

function cloneEnvelope(env: MultisigSigningEnvelope): MultisigSigningEnvelope {
  return {
    ...env,
    signatures: env.signatures.map((s) => ({
      participant: s.participant,
      signature: new Uint8Array(s.signature),
      collectedAt: s.collectedAt,
    })),
  };
}

/** Deterministic hash of a transaction payload. */
export function hashMultisigPayload(payload: Uint8Array): string {
  return createHash("sha256").update(Buffer.from(payload)).digest("hex");
}

/**
 * Coordinates bounded multisig signature collection with persistence, expiry,
 * and safe submission semantics.
 */
export class MultisigSigningCoordinator {
  private readonly store: SigningEnvelopeStore;
  private readonly clock: SigningClock;

  constructor(store: SigningEnvelopeStore = new InMemorySigningEnvelopeStore(), clock: SigningClock = systemSigningClock) {
    this.store = store;
    this.clock = clock;
  }

  /** Create and persist a new signing envelope. */
  async createEnvelope(opts: CreateEnvelopeOptions): Promise<MultisigSigningEnvelope> {
    if (!Number.isInteger(opts.threshold) || opts.threshold < 1) {
      throw new MultisigEnvelopeError("threshold must be a positive integer");
    }
    const maxSignatures = opts.maxSignatures ?? opts.threshold;
    if (!Number.isInteger(maxSignatures) || maxSignatures < opts.threshold) {
      throw new MultisigEnvelopeError("maxSignatures must be >= threshold");
    }
    if (!Number.isFinite(opts.ttlMs) || opts.ttlMs <= 0) {
      throw new MultisigEnvelopeError("ttlMs must be positive");
    }
    const now = (opts.clock ?? this.clock).now();
    const envelope: MultisigSigningEnvelope = {
      id: opts.id,
      payloadHash: hashMultisigPayload(opts.payload),
      threshold: opts.threshold,
      maxSignatures,
      createdAt: now,
      expiresAt: now + opts.ttlMs,
      signatures: [],
      status: "collecting",
    };
    await this.store.save(envelope);
    return cloneEnvelope(envelope);
  }

  /**
   * Add a participant signature. Rejects stale, mismatched, duplicate, or
   * over-capacity signatures.
   */
  async addSignature(
    id: string,
    participant: string,
    signature: Uint8Array,
    payload: Uint8Array,
  ): Promise<MultisigSigningEnvelope> {
    const envelope = await this.store.load(id);
    if (!envelope) {
      throw new MultisigEnvelopeError(`envelope ${id} not found`);
    }
    const now = this.clock.now();
    if (envelope.status === "expired" || now >= envelope.expiresAt) {
      envelope.status = "expired";
      await this.store.save(envelope);
      throw new MultisigEnvelopeError(`envelope ${id} has expired`);
    }
    if (envelope.status === "submitted" || envelope.status === "rejected") {
      throw new MultisigEnvelopeError(`envelope ${id} is ${envelope.status}`);
    }
    if (hashMultisigPayload(payload) !== envelope.payloadHash) {
      throw new MultisigEnvelopeError(`envelope ${id} payload mismatch`);
    }
    if (envelope.signatures.some((s) => s.participant === participant)) {
      throw new MultisigEnvelopeError(`duplicate signature from participant ${participant}`);
    }
    if (envelope.signatures.length >= envelope.maxSignatures) {
      throw new MultisigEnvelopeError(`envelope ${id} signature capacity reached`);
    }
    const next: MultisigSigningEnvelope = {
      ...envelope,
      signatures: [
        ...envelope.signatures,
        { participant, signature: new Uint8Array(signature), collectedAt: now },
      ],
    };
    if (next.signatures.length >= next.threshold) {
      next.status = "ready";
    }
    await this.store.save(next);
    return cloneEnvelope(next);
  }

  /**
   * Reconcile persisted intents on restart before new work. Expires stale
   * envelopes and never blindly repeats uncertain submissions.
   */
  async reconcileOnRestart(): Promise<ReadonlyArray<MultisigEnvelopeStatusView>> {
    const now = this.clock.now();
    const envelopes = await this.store.list();
    const views: MultisigEnvelopeStatusView[] = [];
    for (const env of envelopes) {
      let updated = env;
      if (env.status !== "submitted" && env.status !== "rejected" && now >= env.expiresAt) {
        updated = { ...env, status: "expired" };
        await this.store.save(updated);
      }
      views.push(this.toStatusView(updated, now));
    }
    return views;
  }

  /**
   * Submit a ready envelope. Dry-run is the default; live submission requires
   * explicit opt-in plus authorization and treasury risk controls. Uncertain
   * submissions are marked ambiguous and never blindly repeated.
   */
  async submit(id: string, opts: SubmitEnvelopeOptions): Promise<SubmitEnvelopeResult> {
    const envelope = await this.store.load(id);
    if (!envelope) {
      throw new MultisigEnvelopeError(`envelope ${id} not found`);
    }
    const now = (opts.clock ?? this.clock).now();
    if (envelope.status === "expired" || now >= envelope.expiresAt) {
      envelope.status = "expired";
      await this.store.save(envelope);
      return { dryRun: !opts.live, submitted: false, ambiguous: false, reason: "expired" };
    }
    if (envelope.ambiguousSubmit) {
      return {
        dryRun: !opts.live,
        submitted: false,
        ambiguous: true,
        reason: "ambiguous submission must be reconciled before retry",
      };
    }
    if (envelope.status === "submitted") {
      return { dryRun: !opts.live, submitted: true, ambiguous: false, reason: "already submitted" };
    }
    if (envelope.status !== "ready") {
      return { dryRun: !opts.live, submitted: false, ambiguous: false, reason: "threshold not met" };
    }
    if (!opts.live) {
      return { dryRun: true, submitted: false, ambiguous: false, reason: "dry-run" };
    }
    if (!opts.authorize || !(await opts.authorize())) {
      return { dryRun: false, submitted: false, ambiguous: false, reason: "unauthorized" };
    }
    if (!opts.riskCheck || !(await opts.riskCheck())) {
      return { dryRun: false, submitted: false, ambiguous: false, reason: "risk check failed" };
    }
    try {
      const result = await opts.submit(envelope);
      const submitted: MultisigSigningEnvelope = {
        ...envelope,
        status: "submitted",
        submittedAt: now,
      };
      await this.store.save(submitted);
      return { dryRun: false, submitted: true, ambiguous: false, txHash: result.txHash };
    } catch (err) {
      // Submission outcome is uncertain: mark ambiguous so it is never blindly retried.
      const ambiguous: MultisigSigningEnvelope = {
        ...envelope,
        ambiguousSubmit: true,
      };
      await this.store.save(ambiguous);
      return {
        dryRun: false,
        submitted: false,
        ambiguous: true,
        reason: err instanceof Error ? err.message : "submission failed",
      };
    }
  }

  /** Redacted status view; never discloses participant secrets. */
  async getStatus(id: string): Promise<MultisigEnvelopeStatusView | undefined> {
    const envelope = await this.store.load(id);
    if (!envelope) return undefined;
    return this.toStatusView(envelope, this.clock.now());
  }

  private toStatusView(env: MultisigSigningEnvelope, now: number): MultisigEnvelopeStatusView {
    return {
      id: env.id,
      payloadHash: env.payloadHash,
      threshold: env.threshold,
      collected: env.signatures.length,
      maxSignatures: env.maxSignatures,
      status: env.status,
      expiresAt: env.expiresAt,
      expired: now >= env.expiresAt,
      participants: env.signatures.map((s) => s.participant),
      ambiguousSubmit: Boolean(env.ambiguousSubmit),
    };
  }
}
