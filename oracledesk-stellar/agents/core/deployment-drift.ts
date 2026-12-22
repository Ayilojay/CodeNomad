/**
 * Testnet deployment drift detector (#123).
 *
 * Compares a checked-in deployment manifest (deployments/testnet.json)
 * against live contract metadata on the network: instance existence, TTL
 * health, and WASM code hash.  Reports every discrepancy without touching
 * any on-chain state or submitting transactions.
 *
 * Design constraints from the issue:
 *   - Report drift; never automatically replace addresses or submit anything.
 *   - Do not display sample data as live.
 *   - Do not bypass signature or chain verification.
 *   - Do not silently fall back after errors — every error surfaces explicitly
 *     in the returned report.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Address, rpc, StrKey, xdr } from "@stellar/stellar-sdk";
import { DeploymentsSchema, type ValidatedDeployments } from "./config.js";

// ─── Manifest loading ─────────────────────────────────────────────────────────

export class ManifestLoadError extends Error {
  constructor(
    public readonly path: string,
    public readonly reason: string,
  ) {
    super(`cannot load manifest ${path}: ${reason}`);
    this.name = "ManifestLoadError";
  }
}

/**
 * Reads and validates a deployment manifest file.  Throws `ManifestLoadError`
 * when the file is missing, not valid JSON, or fails schema validation.
 * Never returns partial data: either the full validated record or an error.
 */
export function loadManifest(
  path: string,
  readFile: (p: string) => string = (p) => readFileSync(p, "utf8"),
): ValidatedDeployments {
  let raw: unknown;
  try {
    raw = JSON.parse(readFile(path));
  } catch (err) {
    throw new ManifestLoadError(
      path,
      err instanceof Error ? err.message : String(err),
    );
  }
  const result = DeploymentsSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new ManifestLoadError(path, `schema validation failed: ${issues}`);
  }
  return result.data as ValidatedDeployments;
}

// ─── Timelock-admin deployment mode (#338) ────────────────────────────────────

/**
 * Deployment admin mode.  `eoa` keeps the historical behaviour where the
 * deployer account is the contract admin.  `timelock` requires an explicit
 * operator flow: the deployer proposes the timelock as admin, the timelock
 * accepts, and the resulting authority is verified and recorded in a
 * machine-readable manifest so the handover can be independently audited and
 * resumed after a restart.
 */
export type AdminMode = "eoa" | "timelock";

export interface TimelockConfig {
  /** Address of the timelock contract that will become admin. */
  timelockAddress: string;
  /** Minimum delay (ledgers) before a queued proposal can be executed. */
  delayLedgers: number;
  /** Minimum number of approvals required before execution. */
  quorum: number;
  /** Addresses allowed to propose/approve/execute timelock actions. */
  proposers: string[];
  /** Addresses allowed to accept admin handovers. */
  acceptors: string[];
}

export type HandoverStatus =
  | "proposed"
  | "accepted"
  | "cancelled"
  | "expired"
  | "executed";

export interface HandoverRecord {
  contract: keyof ValidatedDeployments["contracts"];
  contractAddress: string;
  /** Deterministic proposal id derived from contract + timelock + nonce. */
  proposalId: string;
  proposer: string;
  acceptor: string;
  status: HandoverStatus;
  /** Ledger at which the proposal was created. */
  proposedAtLedger: number;
  /** Ledger after which the proposal can no longer be executed. */
  expiresAtLedger: number;
  /** Ledger at which the handover was accepted, when applicable. */
  acceptedAtLedger?: number;
  /** Ledger at which the handover was executed, when applicable. */
  executedAtLedger?: number;
  /** Approvals collected so far (addresses). */
  approvals: string[];
  /** Reason recorded for cancellation/expiry, when applicable. */
  reason?: string;
}

export interface TimelockManifest {
  mode: AdminMode;
  network: string;
  timelock: TimelockConfig;
  /** Per-contract accepted admin, verified after deployment. */
  acceptedAdmins: Partial<
    Record<keyof ValidatedDeployments["contracts"], string>
  >;
  handovers: HandoverRecord[];
  /** ISO-8601 timestamp of the last manifest update. */
  updatedAt: string;
}

export class TimelockModeError extends Error {
  constructor(public readonly reason: string) {
    super(`timelock-admin mode error: ${reason}`);
    this.name = "TimelockModeError";
  }
}

/**
 * Deterministic proposal id: sha256 over contract address, timelock address
 * and a monotonically increasing nonce.  Stable across restarts so a resumed
 * operator flow can look up the same proposal.
 */
export function deriveProposalId(
  contractAddress: string,
  timelockAddress: string,
  nonce: number,
): string {
  return createHash("sha256")
    .update(`${contractAddress}:${timelockAddress}:${nonce}`)
    .digest("hex");
}

/**
 * Validates the timelock configuration before any handover is attempted.
 * Returns a list of problems; empty means the config is usable.
 */
export function validateTimelockConfig(config: TimelockConfig): string[] {
  const problems: string[] = [];
  if (!StrKey.isValidContract(config.timelockAddress)) {
    problems.push(
      `timelockAddress is not a valid contract id: ${config.timelockAddress}`,
    );
  }
  if (!Number.isInteger(config.delayLedgers) || config.delayLedgers < 0) {
    problems.push(`delayLedgers must be a non-negative integer`);
  }
  if (!Number.isInteger(config.quorum) || config.quorum < 1) {
    problems.push(`quorum must be a positive integer`);
  }
  if (config.proposers.length === 0) {
    problems.push(`at least one proposer is required`);
  }
  if (config.acceptors.length === 0) {
    problems.push(`at least one acceptor is required`);
  }
  if (config.quorum > config.proposers.length) {
    problems.push(
      `quorum (${config.quorum}) exceeds proposer count (${config.proposers.length})`,
    );
  }
  return problems;
}

/**
 * Checks whether `actor` is allowed to perform a timelock action.  Role
 * boundaries are enforced explicitly so unauthorized execution is rejected
 * before any state transition.
 */
export function assertRole(
  config: TimelockConfig,
  actor: string,
  role: "proposer" | "acceptor",
): void {
  const allowed = role === "proposer" ? config.proposers : config.acceptors;
  if (!allowed.includes(actor)) {
    throw new TimelockModeError(
      `actor ${actor} is not an authorized ${role}`,
    );
  }
}

/**
 * Creates a new handover proposal.  Deterministic and idempotent: re-running
 * with the same nonce returns the existing proposal rather than duplicating.
 */
export function proposeHandover(
  manifest: TimelockManifest,
  contract: keyof ValidatedDeployments["contracts"],
  contractAddress: string,
  proposer: string,
  nonce: number,
  currentLedger: number,
): HandoverRecord {
  assertRole(manifest.timelock, proposer, "proposer");
  const proposalId = deriveProposalId(
    contractAddress,
    manifest.timelock.timelockAddress,
    nonce,
  );
  const existing = manifest.handovers.find((h) => h.proposalId === proposalId);
  if (existing) return existing;
  const record: HandoverRecord = {
    contract,
    contractAddress,
    proposalId,
    proposer,
    acceptor: manifest.timelock.timelockAddress,
    status: "proposed",
    proposedAtLedger: currentLedger,
    expiresAtLedger: currentLedger + manifest.timelock.delayLedgers,
    approvals: [proposer],
  };
  manifest.handovers.push(record);
  manifest.updatedAt = new Date().toISOString();
  return record;
}

/**
 * Records an approval from a proposer.  Rejects replays (duplicate approvals)
 * and approvals after the proposal has left the `proposed` state.
 */
export function approveHandover(
  manifest: TimelockManifest,
  proposalId: string,
  approver: string,
): HandoverRecord {
  assertRole(manifest.timelock, approver, "proposer");
  const record = manifest.handovers.find((h) => h.proposalId === proposalId);
  if (!record) {
    throw new TimelockModeError(`unknown proposal ${proposalId}`);
  }
  if (record.status !== "proposed") {
    throw new TimelockModeError(
      `cannot approve proposal in status ${record.status}`,
    );
  }
  if (record.approvals.includes(approver)) {
    throw new TimelockModeError(`replay: ${approver} already approved`);
  }
  record.approvals.push(approver);
  manifest.updatedAt = new Date().toISOString();
  return record;
}

/**
 * Accepts the admin handover on behalf of the timelock.  Enforces delay and
 * quorum edges, expiry, and role boundaries.
 */
export function acceptHandover(
  manifest: TimelockManifest,
  proposalId: string,
  acceptor: string,
  currentLedger: number,
): HandoverRecord {
  assertRole(manifest.timelock, acceptor, "acceptor");
  const record = manifest.handovers.find((h) => h.proposalId === proposalId);
  if (!record) {
    throw new TimelockModeError(`unknown proposal ${proposalId}`);
  }
  if (record.status !== "proposed") {
    throw new TimelockModeError(
      `cannot accept proposal in status ${record.status}`,
    );
  }
  if (currentLedger < record.proposedAtLedger + manifest.timelock.delayLedgers) {
    throw new TimelockModeError(
      `delay not elapsed: need ledger ${record.proposedAtLedger + manifest.timelock.delayLedgers}, got ${currentLedger}`,
    );
  }
  if (currentLedger > record.expiresAtLedger) {
    record.status = "expired";
    record.reason = `expired at ledger ${record.expiresAtLedger}`;
    manifest.updatedAt = new Date().toISOString();
    throw new TimelockModeError(record.reason);
  }
  if (record.approvals.length < manifest.timelock.quorum) {
    throw new TimelockModeError(
      `quorum not met: need ${manifest.timelock.quorum}, have ${record.approvals.length}`,
    );
  }
  record.status = "accepted";
  record.acceptedAtLedger = currentLedger;
  manifest.updatedAt = new Date().toISOString();
  return record;
}

/**
 * Executes an accepted handover, recording the verified accepted admin.
 * Rejects replay (already executed) and unauthorized actors.
 */
export function executeHandover(
  manifest: TimelockManifest,
  proposalId: string,
  executor: string,
  currentLedger: number,
): HandoverRecord {
  assertRole(manifest.timelock, executor, "acceptor");
  const record = manifest.handovers.find((h) => h.proposalId === proposalId);
  if (!record) {
    throw new TimelockModeError(`unknown proposal ${proposalId}`);
  }
  if (record.status === "executed") {
    throw new TimelockModeError(`replay: proposal ${proposalId} already executed`);
  }
  if (record.status !== "accepted") {
    throw new TimelockModeError(
      `cannot execute proposal in status ${record.status}`,
    );
  }
  if (currentLedger > record.expiresAtLedger) {
    record.status = "expired";
    record.reason = `expired at ledger ${record.expiresAtLedger}`;
    manifest.updatedAt = new Date().toISOString();
    throw new TimelockModeError(record.reason);
  }
  record.status = "executed";
  record.executedAtLedger = currentLedger;
  manifest.acceptedAdmins[record.contract] = manifest.timelock.timelockAddress;
  manifest.updatedAt = new Date().toISOString();
  return record;
}

/**
 * Cancels a pending proposal.  Only proposers may cancel, and only while the
 * proposal has not been executed.
 */
export function cancelHandover(
  manifest: TimelockManifest,
  proposalId: string,
  actor: string,
  reason: string,
): HandoverRecord {
  assertRole(manifest.timelock, actor, "proposer");
  const record = manifest.handovers.find((h) => h.proposalId === proposalId);
  if (!record) {
    throw new TimelockModeError(`unknown proposal ${proposalId}`);
  }
  if (record.status === "executed") {
    throw new TimelockModeError(`cannot cancel executed proposal ${proposalId}`);
  }
  record.status = "cancelled";
  record.reason = reason;
  manifest.updatedAt = new Date().toISOString();
  return record;
}

/**
 * Verifies that each contract's accepted admin matches the timelock address.
 * Returns a list of mismatches; empty means every contract is timelock-admin.
 */
export function verifyAcceptedAdmins(
  manifest: TimelockManifest,
  contracts: ValidatedDeployments["contracts"],
): string[] {
  const problems: string[] = [];
  for (const name of Object.keys(contracts) as Array<
    keyof ValidatedDeployments["contracts"]
  >) {
    const accepted = manifest.acceptedAdmins[name];
    if (accepted !== manifest.timelock.timelockAddress) {
      problems.push(
        `contract ${name} accepted admin is ${accepted ?? "(none)"}, expected timelock ${manifest.timelock.timelockAddress}`,
      );
    }
  }
  return problems;
}

/**
 * Serializes the timelock manifest to a stable, machine-readable JSON string
 * so operators can independently verify proposals and completed handovers.
 */
export function serializeTimelockManifest(manifest: TimelockManifest): string {
  return JSON.stringify(manifest, null, 2);
}

// ─── Live contract probing ────────────────────────────────────────────────────

export interface LiveContractInfo {
  /** sha256 of the contract's uploaded WASM, as a 64-character hex string. */
  wasmHash: string;
  /** Ledger sequence at which this instance expires; undefined when missing. */
  liveUntilLedger: number | undefined;
}

export type ProbeOutcome =
  | { tag: "ok"; info: LiveContractInfo }
  | { tag: "missing" }
  | { tag: "archived"; liveUntilLedger: number }
  | { tag: "error"; reason: string };

export interface ContractProbe {
  /**
   * Fetches instance metadata for `contractId` and the current ledger
   * sequence.  Must never throw; return `{ tag: "error" }` on any failure.
   */
  probe(
    rpcUrl: string,
    contractId: string,
  ): Promise<{ outcome: ProbeOutcome; latestLedger: number }>;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  const timer = new Promise<never>((_, reject) => {
    t = setTimeout(
      () => reject(new Error(`${what} timed out after ${ms} ms`)),
      ms,
    );
  });
  return Promise.race([p, timer]).finally(() => clearTimeout(t!));
}

/**
 * Production probe: hits the Soroban RPC `getLedgerEntries` and reads the
 * contract-instance XDR to extract the WASM hash.
 */
export function rpcContractProbe(timeoutMs = 10_000): ContractProbe {
  return {
    async probe(rpcUrl, contractId) {
      try {
        const server = new rpc.Server(rpcUrl, {
          allowHttp: rpcUrl.startsWith("http://"),
        });
        const instanceKey = xdr.LedgerKey.contractData(
          new xdr.LedgerKeyContractData({
            contract: new Address(contractId).toScAddress(),
            key: xdr.ScVal.scvLedgerKeyContractInstance(),
            durability: xdr.ContractDataDurability.persistent(),
          }),
        );
        const [{ entries, latestLedger }] = await withTimeout(
          Promise.all([server.getLedgerEntries(instanceKey)]),
          timeoutMs,
          `getLedgerEntries(${contractId})`,
        );
        if (entries.length === 0) {
          return { outcome: { tag: "missing" }, latestLedger };
        }
        const entry = entries[0];
        const liveUntilLedger = entry.liveUntilLedgerSeq;
        if (liveUntilLedger !== undefined && liveUntilLedger < latestLedger) {
          return {
            outcome: { tag: "archived", liveUntilLedger },
            latestLedger,
          };
        }
        // Extract the WASM hash from the contract instance data.
        const val = entry.val.contractData().val();
        const instance = val.instance();
        const rawHash = instance.executable().wasmHash();
        const wasmHash = Buffer.from(rawHash).toString("hex");
        return {
          outcome: {
            tag: "ok",
            info: { wasmHash, liveUntilLedger },
          },
          latestLedger,
        };
      } catch (err) {
        return {
          outcome: {
            tag: "error",
            reason: err instanceof Error ? err.message : String(err),
          },
          latestLedger: 0,
        };
      }
    },
  };
}

// ─── Expected WASM hashes ─────────────────────────────────────────────────────

/**
 * Per-contract expected WASM hashes, keyed by contract name.
 * These are set by the operator after a known-good deployment and checked
 * into source control.  An empty map means "no hash pinned yet" and the
 * drift report will note the absence without failing.
 */
export type ExpectedHashes = Partial<
  Record<keyof ValidatedDeployments["contracts"], string>
>;

/**
 * Validates an expected-hash map: each value must be a 64-character
 * lowercase hex string.  Returns a list of validation errors, empty on success.
 */
export function validateExpectedHashes(hashes: ExpectedHashes): string[] {
  const errors: string[] = [];
  for (const [name, hash] of Object.entries(hashes)) {
    if (hash === undefined) continue;
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      errors.push(
        `expected hash for ${name} is not a 64-character lowercase hex string: ${JSON.stringify(hash)}`,
      );
    }
  }
  return errors;
}

// ─── Drift detection ──────────────────────────────────────────────────────────

export type ContractDriftStatus =
  | { tag: "live"; wasmHash: string; liveUntilLedger: number | undefined }
  | { tag: "missing" }
  | { tag: "archived"; liveUntilLedger: number }
  | { tag: "wasm-drift"; liveHash: string; expectedHash: string; liveUntilLedger: number | undefined }
  | { tag: "probe-error"; reason: string };

export interface ContractDriftEntry {
  name: keyof ValidatedDeployments["contracts"];
  address: string;
  status: ContractDriftStatus;
}

export interface DriftReport {
  manifestPath: string;
  rpcUrl: string;
  network: string;
  checkedAt: string; // ISO-8601
  latestLedger: number;
  contracts: ContractDriftEntry[];
  /**
   * True when every contract is live and every pinned hash matches.
   * No drift means nothing needs operator attention.
   */
  clean: boolean;
  /**
   * Human-readable summary lines for each problem found.
   * Empty when `clean` is true.
   */
  problems: string[];
  /**
   * Addresses from the manifest that do not look like valid C... Stellar
   * contract IDs.  An address check failure blocks the probe step.
   */
  invalidAddresses: string[];
}

export interface DriftCheckOptions {
  rpcUrl: string;
  manifest: ValidatedDeployments;
  manifestPath: string;
  expectedHashes?: ExpectedHashes;
  probe?: ContractProbe;
  /** Milliseconds; defaults to 10 000. */
  probeTimeoutMs?: number;
  /** Injected clock for deterministic tests; defaults to `() => new Date()`. */
  now?: () => Date;
}

/**
 * Checks every contract in `manifest.contracts` against the network.
 * Returns a full `DriftReport`; never throws.
 *
 * The network passphrase is not re-verified here (that is `l

/* … truncated 4510 chars — edit only what you need near the top … */
