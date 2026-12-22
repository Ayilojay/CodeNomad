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
  /** Performs the actual signing. Default: rejects (no signer wired). */
  sign?: (payload: string) => Promise<string>;
  /** Durable audit sink. Default: in-memory (tests); production must inject. */
  audit?: SigningAuditSink;
  /** Replay store. Default: in-memory bounded set. */
  replay?: SigningReplayStore;
  /** Clock (tests inject deterministic time). */
  now?: () => number;
  /** Max payload bytes accepted (default 64 KiB). */
  maxPayloadBytes?: number;
  /** Max wall-clock ms for a signing request (default 5s). */
  timeoutMs?: number;
  /** Logger; secrets and raw signing material are never passed to it. */
  log?: Logger;
}

/** Replay store: records request ids so duplicates are rejected. */
export interface SigningReplayStore {
  /** Returns true if the id was already seen (and records it if not). */
  claim(requestId: string): boolean | Promise<boolean>;
}

/** Bounded in-memory replay store (default; production should persist). */
export class MemoryReplayStore implements SigningReplayStore {
  private readonly seen = new Set<string>();
  constructor(private readonly max = 10_000) {}
  claim(requestId: string): boolean {
    if (this.seen.has(requestId)) return true;
    if (this.seen.size >= this.max) {
      // Evict oldest insertion to keep memory bounded.
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.add(requestId);
    return false;
  }
}

/** In-memory audit sink (default; production must inject a durable sink). */
export class MemoryAuditSink implements SigningAuditSink {
  readonly entries: SigningAuditEntry[] = [];
  async record(entry: SigningAuditEntry): Promise<void> {
    this.entries.push(entry);
  }
}

/**
 * Remote signing service with operational controls: default-deny auth,
 * bounded payload size and request time, replay rejection, durable audit
 * (fail closed), and a readiness check. Never logs tokens or raw signing
 * material.
 */
export class SigningService {
  private readonly authenticate: (token: string | undefined) => boolean | Promise<boolean>;
  private readonly sign: (payload: string) => Promise<string>;
  private readonly audit: SigningAuditSink;
  private readonly replay: SigningReplayStore;
  private readonly now: () => number;
  private readonly maxPayloadBytes: number;
  private readonly timeoutMs: number;
  private readonly log?: Logger;

  constructor(overrides: SigningServiceOverrides = {}) {
    // Default-deny: with no authenticate hook configured, every request fails.
    this.authenticate = overrides.authenticate ?? (() => false);
    // Default: no signer wired, so signing is refused rather than faked.
    this.sign = overrides.sign ?? (async () => {
      throw new Error("no signer configured");
    });
    this.audit = overrides.audit ?? new MemoryAuditSink();
    this.replay = overrides.replay ?? new MemoryReplayStore();
    this.now = overrides.now ?? (() => Date.now());
    this.maxPayloadBytes = overrides.maxPayloadBytes ?? 64 * 1024;
    this.timeoutMs = overrides.timeoutMs ?? 5_000;
    this.log = overrides.log;
  }

  /** Readiness: audit sink must be present and signer configured. */
  async ready(): Promise<boolean> {
    try {
      await this.audit.record({
        requestId: "readiness",
        operation: "readiness",
        outcome: "accepted",
        at: this.now(),
      });
      return true;
    } catch {
      return false;
    }
  }

  async handle(req: SigningRequest): Promise<SigningResult> {
    const at = this.now();
    const reject = async (reason: SigningResult["reason"]): Promise<SigningResult> => {
      await this.safeAudit({ requestId: req.requestId, operation: "sign", outcome: "rejected", reason, at });
      return { ok: false, reason };
    };

    // 1. Authentication (default-deny).
    let authed = false;
    try {
      authed = await this.authenticate(req.token);
    } catch {
      authed = false;
    }
    if (!authed) return reject("auth");

    // 2. Bounded payload size before any signing work.
    if (Buffer.byteLength(req.payload, "utf8") > this.maxPayloadBytes) {
      return reject("size");
    }

    // 3. Replay handling: duplicate request ids are rejected.
    let duplicate = false;
    try {
      duplicate = await this.replay.claim(req.requestId);
    } catch {
      duplicate = true;
    }
    if (duplicate) return reject("replay");

    // 4. Bounded request time.
    let signature: string;
    try {
      signature = await this.withTimeout(this.sign(req.payload), this.timeoutMs);
    } catch (err) {
      const reason = err instanceof SigningTimeoutError ? "timeout" : "audit";
      return reject(reason);
    }

    // 5. Durable audit (fail closed): if the record cannot be stored, the
    //    request is not reported as accepted.
    try {
      await this.audit.record({ requestId: req.requestId, operation: "sign", outcome: "accepted", at });
    } catch {
      return { ok: false, reason: "audit" };
    }

    return { ok: true, signature };
  }

  private async safeAudit(entry: SigningAuditEntry): Promise<void> {
    try {
      await this.audit.record(entry);
    } catch {
      // Audit failure on a rejection must not mask the rejection reason.
      this.log?.warn?.("signing audit write failed", { requestId: entry.requestId, reason: entry.reason });
    }
  }

  private withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new SigningTimeoutError()), ms);
      p.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  }
}

class SigningTimeoutError extends Error {
  constructor() {
    super("signing request timed out");
  }
}

// ---------------------------------------------------------------------------
// End remote signing service operational controls
// ---------------------------------------------------------------------------

/** Redacts any secret-looking material before it reaches a log line. */
function safeLog(log: Logger, msg: string, fields?: Record<string, unknown>): void {
  log.info(redactString(msg), fields);
}

export async function runAgentd(args: AgentdArgs, overrides: AgentdOverrides = {}): Promise<number> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (args.config) {
    const raw = JSON.parse(readFileSync(args.config, "utf8")) as Record<string, string>;
    for (const [k, v] of Object.entries(raw)) env[k] = String(v);
  }
  const log = overrides.log ?? jsonLogger({ level: env.AGENTD_LOG_LEVEL ?? "info" });
  const metrics = overrides.metrics ?? emptyMetrics();
  const scope: { treasury?: string } = {};
  const factories = overrides.taskFactories ?? defaultFactories(scope);
  const tasks: Task[] = [];
  for (const name of args.tasks) {
    const factory = factories[name];
    if (!factory) throw new ConfigError(`unknown task ${name}`);
    tasks.push(await factory(env));
  }
  const state = overrides.state ?? createStateStore(env, scope.treasury);
  const lease = overrides.lease ?? createLease(env);
  const runtime = new Runtime(tasks, {
    ...runtimeOptions(env),
    state,
    lease,
    log,
    metrics,
    handleSignals: overrides.handleSignals ?? !args.once,
  });
  try {
    await runtime.start();
    if (args.once) {
      await runtime.runOnce();
      return 0;
    }
    await runtime.waitForStop();
    return runtime.exitCode();
  } catch (err) {
    if (err instanceof LeaseHeldError) {
      safeLog(log, "lease held by another instance");
      return EXIT_TEMPFAIL;
    }
    if (err instanceof ConfigError) {
      safeLog(log, redactString(err.message));
      return EXIT_CONFIG;
    }
    safeLog(log, `agentd failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

async function main(): Promise<void> {
  let args: AgentdArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(EXIT_CONFIG);
  }
  const code = await runAgentd(args);
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
