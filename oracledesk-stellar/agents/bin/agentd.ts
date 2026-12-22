#!/usr/bin/env -S npx tsx
/**
 * agentd: runs the maker and trader tasks continuously in one supervised
 * process (see docs/agent-runtime.md).
 *
 *   npm run agentd -- [--once] [--tasks maker,trader] [--config agentd.json]
 *
 * --once     run each enabled task exactly once and exit (the old CLIs)
 * --tasks    comma-separated subset of: maker, trader (default both)
 * --config   JSON object of env-style overrides, e.g. {"TRADER_INTERVAL_MS": "30000"}
 *
 * Exit codes: 0 clean stop, 1 task failure (--once) / circuit open / lease
 * lost / shutdown with submissions in flight, 2 bad configuration, 75 lease
 * held by another live instance (EX_TEMPFAIL), 130 forced by a second SIGINT.
 *
 * Runtime metrics (issue #72): a bounded-cardinality snapshot of task health
 * and outcomes is emitted as the AGENTD_METRICS log line on every task
 * completion and on shutdown. Labels are limited to the task name and a
 * fixed outcome enum; no market identifiers, addresses, or secrets are
 * included. Metrics are observational only and never alter the dry-run
 * default or on-chain risk controls.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { redactString } from "../core/redact.js";
import { ConfigError, EXIT_CONFIG, EXIT_TEMPFAIL, intEnv, parseAgentMode } from "../runtime/config.js";
import { LeaseHeldError, type Lease } from "../runtime/lease.js";
import { jsonLogger, type Logger } from "../runtime/log.js";
import { Runtime, type Task } from "../runtime/runtime.js";
import type { StateStore } from "../runtime/state.js";
import { makerTask } from "../runtime/tasks/maker.js";
import { traderTask } from "../runtime/tasks/trader.js";
import { loadAgentConfig } from "../core/config.js";
import { buildAdapter, createLease, createStateStore, makerDeps, runtimeOptions, traderDeps } from "../runtime/wiring.js";

export interface AgentdArgs {
  once: boolean;
  tasks: string[];
  config?: string;
}

export function parseArgs(argv: string[]): AgentdArgs {
  const args: AgentdArgs = { once: false, tasks: ["maker", "trader"] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--once") args.once = true;
    else if (a === "--tasks") args.tasks = (argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--config") args.config = argv[++i];
    else throw new ConfigError(`unknown argument ${a}`);
  }
  if (args.tasks.length === 0) throw new ConfigError("--tasks needs at least one task");
  return args;
}

/**
 * Bounded-cardinality runtime metrics for task health and outcomes.
 *
 * Cardinality is bounded by construction: the only label dimension is the
 * task name (a small, fixed set) and outcomes are a fixed enum. No market
 * identifiers, contract addresses, or secrets are ever recorded here.
 */
export type TaskOutcome = "ok" | "error";

export interface TaskMetrics {
  /** Total task runs started. */
  runs: number;
  /** Runs that completed without throwing. */
  successes: number;
  /** Runs that threw (failure boundary). */
  failures: number;
  /** Current circuit state per task (bounded: one entry per task). */
  circuitOpen: Record<string, boolean>;
  /** Submissions attempted / accepted, aggregated across tasks. */
  submissionsAttempted: number;
  submissionsAccepted: number;
  /** Trace backlog: number of traces queued but not yet flushed. */
  traceBacklog: number;
  /** Scheduler delay: ms between scheduled and actual run start (last run). */
  schedulerDelayMs: number;
}

export function emptyMetrics(): TaskMetrics {
  return {
    runs: 0,
    successes: 0,
    failures: 0,
    circuitOpen: {},
    submissionsAttempted: 0,
    submissionsAccepted: 0,
    traceBacklog: 0,
    schedulerDelayMs: 0,
  };
}

/** Records a single task run outcome into the metrics (mutates in place). */
export function recordRun(
  metrics: TaskMetrics,
  task: string,
  outcome: TaskOutcome,
  extra: { schedulerDelayMs?: number; submissionsAttempted?: number; submissionsAccepted?: number; traceBacklog?: number } = {},
): void {
  metrics.runs += 1;
  if (outcome === "ok") metrics.successes += 1;
  else metrics.failures += 1;
  if (extra.schedulerDelayMs !== undefined) metrics.schedulerDelayMs = Math.max(0, extra.schedulerDelayMs);
  if (extra.submissionsAttempted !== undefined) metrics.submissionsAttempted += extra.submissionsAttempted;
  if (extra.submissionsAccepted !== undefined) metrics.submissionsAccepted += extra.submissionsAccepted;
  if (extra.traceBacklog !== undefined) metrics.traceBacklog = Math.max(0, extra.traceBacklog);
  // Circuit state is keyed by task name only (bounded cardinality).
  metrics.circuitOpen[task] = outcome === "error";
}

export interface AgentdOverrides {
  /** Task factories by name (tests inject fakes; default: maker, trader). */
  taskFactories?: Record<string, TaskFactory>;
  state?: StateStore;
  lease?: Lease;
  log?: Logger;
  /** Installs SIGINT/SIGTERM handlers (default true outside --once). */
  handleSignals?: boolean;
  /** Shared metrics sink (tests inspect; default a fresh instance). */
  metrics?: TaskMetrics;
}

type TaskFactory = (env: NodeJS.ProcessEnv) => Task | Promise<Task>;

/** Each real task validates its own role's config (core/config.ts), including
 * the network probes and mainnet interlock; `scope` records the treasury the
 * state store is keyed by. */
function defaultFactories(scope: { treasury?: string }): Record<string, TaskFactory> {
  return {
    maker: async (env) => {
      const cfg = await loadAgentConfig({ role: "maker", env, argv: [] });
      scope.treasury = cfg.deployments.contracts.treasury;
      const adapter = buildAdapter(cfg);
      return makerTask(makerDeps(cfg, adapter, cfg.deployments), {
        intervalMs: intEnv(env, "MAKER_INTERVAL_MS", 5 * 60_000),
        jitterMs: intEnv(env, "MAKER_JITTER_MS", 15_000),
      });
    },
    trader: async (env) => {
      const cfg = await loadAgentConfig({ role: "trader", env, argv: [] });
      scope.treasury = cfg.deployments.contracts.treasury;
      const adapter = buildAdapter(cfg);
      return traderTask(traderDeps(cfg, adapter, cfg.deployments, () => Math.floor(Date.now() / 1000)), {
        intervalMs: intEnv(env, "TRADER_INTERVAL_MS", 60_000),
        jitterMs: intEnv(env, "TRADER_JITTER_MS", 5_000),
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Versioned runtime state files (issue #363)
// ---------------------------------------------------------------------------

/**
 * Current on-disk state schema version. Bump this and add a sequential
 * migration entry in STATE_MIGRATIONS whenever the persisted shape changes.
 */
export const STATE_SCHEMA_VERSION = 2;

/** Number of previous state snapshots retained alongside the live file. */
export const STATE_BACKUP_RETENTION = 3;

/**
 * A persisted intent that has not yet been resolved on-chain. `status`
 * "submitted" means the submit result was ambiguous (timeout / RPC error) and
 * must be reconciled before any new work is attempted; it is never blindly
 * re-submitted.
 */
export interface PersistedIntent {
  id: string;
  status: "pending" | "submitted" | "confirmed" | "failed";
  submittedAt?: number;
  txHash?: string;
}

export interface RuntimeStateFile {
  version: number;
  intents: PersistedIntent[];
  /** Free-form task bookkeeping (bounded, non-secret). */
  tasks?: Record<string, unknown>;
}

export class StateVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateVersionError";
  }
}

type StateMigration = (raw: Record<string, unknown>) => Record<string, unknown>;

/**
 * Sequential migrations keyed by the version they upgrade FROM. Each step
 * receives the previous shape and returns the next shape; the runner applies
 * them in order until STATE_SCHEMA_VERSION is reached.
 */
export const STATE_MIGRATIONS: Record<number, StateMigration> = {
  // v1 -> v2: intents were stored as a bare array of ids; promote to objects.
  1: (raw) => {
    const legacy = Array.isArray(raw.intents) ? raw.intents : [];
    const intents: PersistedIntent[] = legacy.map((entry) => {
      if (typeof entry === "string") return { id: entry, status: "pending" };
      const obj = (entry ?? {}) as Record<string, unknown>;
      return {
        id: String(obj.id ?? ""),
        status: (obj.status as PersistedIntent["status"]) ?? "pending",
        submittedAt: typeof obj.submittedAt === "number" ? obj.submittedAt : undefined,
        txHash: typeof obj.txHash === "string" ? obj.txHash : undefined,
      };
    });
    return { ...raw, version: 2, intents };
  },
};

function validateStateShape(raw: unknown): RuntimeStateFile {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new StateVersionError("state file is not a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.version !== "number" || !Number.isInteger(obj.version) || obj.version < 1) {
    throw new StateVersionError("state file is missing a valid integer version");
  }
  if (!Array.isArray(obj.intents)) {
    throw new StateVersionError("state file is missing an intents array");
  }
  for (const intent of obj.intents) {
    if (typeof intent !== "object" || intent === null) {
      throw new StateVersionError("state file contains a malformed intent");
    }
    const i = intent as Record<string, unknown>;
    if (typeof i.id !== "string" || i.id.length === 0) {
      throw new StateVersionError("state file contains an intent without an id");
    }
    if (i.status !== "pending" && i.status !== "submitted" && i.status !== "confirmed" && i.status !== "failed") {
      throw new StateVersionError(`state file contains an intent with unknown status ${String(i.status)}`);
    }
  }
  return obj as unknown as RuntimeStateFile;
}

/**
 * Parses and migrates a raw state file to the current schema version.
 *
 * Fails closed: a version newer than STATE_SCHEMA_VERSION (an unknown future
 * version) or a corrupted/unparseable file throws StateVersionError so the
 * caller never overwrites unresolved intents with a downgraded shape.
 */
export function migrateStateFile(rawText: string): RuntimeStateFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new StateVersionError("state file is not valid JSON");
  }
  let state = validateStateShape(parsed);
  if (state.version > STATE_SCHEMA_VERSION) {
    throw new StateVersionError(
      `state file version ${state.version} is newer than supported version ${STATE_SCHEMA_VERSION}; refusing to overwrite`,
    );
  }
  while (state.version < STATE_SCHEMA_VERSION) {
    const step = STATE_MIGRATIONS[state.version];
    if (!step) {
      throw new StateVersionError(`no migration registered from state version ${state.version}`);
    }
    state = validateStateShape(step(state as unknown as Record<string, unknown>));
  }
  return state;
}

/**
 * Atomically replaces the state file: writes a temp file in the same directory
 * then renames it over the target, so a crash mid-write never leaves a
 * truncated state file. Previous snapshots are retained up to
 * STATE_BACKUP_RETENTION.
 */
export function writeStateFileAtomic(path: string, state: RuntimeStateFile, now: number = Date.now()): void {
  const dir = path.slice(0, path.lastIndexOf("/") + 1) || "./";
  const base = path.slice(path.lastIndexOf("/") + 1);
  const tmp = `${dir}.${base}.tmp-${process.pid}-${now}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  try {
    // Retain a timestamped backup of the previous file before replacing it.
    try {
      const previous = readFileSync(path, "utf8");
      writeFileSync(`${dir}${base}.bak-${now}`, previous);
    } catch {
      // No previous file (first write) — nothing to back up.
    }
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // best effort cleanup
    }
    throw err;
  }
  pruneStateBackups(dir, base);
}

function pruneStateBackups(dir: string, base: string): void {
  try {
    const prefix = `${base}.bak-`;
    const backups = readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .sort()
      .reverse();
    for (const stale of backups.slice(STATE_BACKUP_RETENTION)) {
      try {
        unlinkSync(`${dir}${stale}`);
      } catch {
        // best effort retention
      }
    }
  } catch {
    // directory listing failure must not fail the write
  }
}

/**
 * Reconciles persisted intents on restart before any new work is scheduled.
 * Intents whose submit result was ambiguous (status "submitted") are reported
 * as uncertain and are never blindly re-submitted; the caller must resolve
 * them against chain state first.
 */
export function reconcilePersistedIntents(state: RuntimeStateFile): {
  unresolved: PersistedIntent[];
  uncertain: PersistedIntent[];
} {
  const unresolved = state.intents.filter((i) => i.status === "pending" || i.status === "submitted");
  const uncertain = state.intents.filter((i) => i.status === "submitted");
  return { unresolved, uncertain };
}

// ---------------------------------------------------------------------------
// Remote signing service operational controls (issue #68)
// ---------------------------------------------------------------------------

/** Durable audit sink. Implementations must persist synchronously enough that
 * a thrown error means the record was NOT durably stored (fail closed). */
export interface SigningAuditSink {
  record(entry: SigningAuditEntry): Promise<void>;
}

export interface SigningAuditEntry {
  /** Monotonic request id supplied by the caller (never a secret). */
  requestId: string;
  /** Opaque operation label, e.g. "sign". */
  operation: string;
  /** Outcome of the request. */
  outcome: "accepted" | "rejected";
  /** Reason code for rejections (auth, replay, size, timeout, audit). */
  reason?: string;
  /** Wall-clock ms when the request was received. */
  at: number;
}

export interface SigningRequest {
  /** Bearer token presented by the caller. */
  token?: string;
  /** Caller-supplied unique id used for replay detection. */
  requestId: string;
  /** Serialized payload; size is bounded before any signing work. */
  payload: string;
}

export interface SigningResult {
  ok: boolean;
  reason?: "auth" | "replay" | "size" | "timeout" | "audit";
  /** Signed material; never logged by this module. */
  signature?: string;
}

export interface SigningServiceOverrides {
  /** Verifies a bearer token. Default: deny everything (no token configured). */
  authenticate?: (token: string | undefined) => boolean | Promise<boolean>;
  /** Performs the actual signing. Default: rejects (no signer w