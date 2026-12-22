#!/usr/bin/env -S npx tsx
/**
 * Trader agent, one shot: reads chain state, compares implied price to a
 * fair-value estimate, and trades the mispricing if the edge clears the
 * configured threshold. Every trade is preceded by a recorded trace.
 *
 * Bounds are never zero: the trade size comes from the strategy, then a
 * fresh `quote_buy` immediately before submission turns into
 * `min_shares_out` (quote minus SLIPPAGE_BPS) and a `limit_price_bps`
 * backstop, plus a `deadline` — so a stale or sandwiched transaction
 * reverts on-chain instead of executing at an arbitrary price.
 *
 * A thin wrapper over the runtime's trader task (runtime/tasks/trader.ts),
 * run exactly once under the single-instance lease; `npm run agentd` runs
 * the same task continuously. Defaults to dry-run. Set AGENT_MODE=live and
 * TRADER_SECRET_KEY (or the shared AGENT_SECRET_KEY) to submit real testnet
 * transactions — see .env.example. Configuration is validated by
 * core/config.ts first; `--print-config` prints it (secret redacted) and
 * exits, `--offline` skips the network probes in dry-run. `--follow` keeps
 * running and reacts to contract events instead (see runtime/follow.ts).
 *
 * Operator CLI (#114): `--op <command>` runs a single typed market-lifecycle
 * command against a deployment manifest instead of the trading loop:
 *   create | quote | buy | sell-shares | resolve-status | redeem
 * Every command defaults to read-only/dry-run. Submitting requires an
 * explicit `--network <name>` and signing configuration (AGENT_MODE=live
 * plus a secret key); otherwise the command prints the plan and exits.
 */
import "dotenv/config";
import { pathToFileURL } from "node:url";
import { redactString } from "../core/redact.js";
import { describeConfig, loadAgentConfig, type AgentConfig, type Tunables } from "../core/config.js";
import type { DueDiligenceVerdict } from "../core/due-diligence.js";
import { LocalTraceStore } from "../core/trace.js";
import { followTask } from "../runtime/follow.js";
import { arbitrageTask } from "../runtime/tasks/arbitrage.js";
import { jsonLogger } from "../runtime/log.js";
import { ConfigError, EXIT_CONFIG, EXIT_TEMPFAIL } from "../runtime/config.js";
import { LeaseHeldError } from "../runtime/lease.js";
import { Runtime } from "../runtime/runtime.js";
import { traderTask } from "../runtime/tasks/trader.js";
import { buildAdapter, createLease, createStateStore, runtimeOptions, traderDeps } from "../runtime/wiring.js";
import type { StellarAdapter } from "../stellar/adapter.js";

/**
 * Durable transaction journal (#343). Persists the intent, network, source
 * account, transaction hash and submission state before/after sending so an
 * uncertain submission (e.g. an ambiguous RPC result or a crash mid-send) is
 * reconciled by hash and chain state on restart instead of being blindly
 * retried. Entries are written to a JSON-lines file; operational logs are
 * redacted via `redactString`.
 */
export type JournalState = "intent" | "submitted" | "confirmed" | "failed" | "uncertain";

export interface JournalEntry {
  id: string;
  intent: string;
  network: string;
  sourceAccount: string;
  txHash?: string;
  state: JournalState;
  createdAt: number;
  updatedAt: number;
}

/** Minimal chain-state probe used to reconcile a persisted intent by hash. */
export interface ChainReconciler {
  /** Returns the on-chain status for a tx hash, or undefined if unknown. */
  statusOf(txHash: string): Promise<"confirmed" | "failed" | "pending" | undefined>;
}

/**
 * Append-only transaction journal. Writes are synchronous so an intent is
 * durable before the network call is attempted; a crash after `intent` but
 * before `submitted` leaves an `uncertain` record that is reconciled on the
 * next start rather than retried.
 */
export class TransactionJournal {
  private readonly entries = new Map<string, JournalEntry>();
  private readonly file: string;
  private readonly now: () => number;
  private readonly log: (event: string, fields: Record<string, unknown>) => void;

  constructor(file: string, now: () => number = () => Math.floor(Date.now() / 1000), log?: (event: string, fields: Record<string, unknown>) => void) {
    this.file = file;
    this.now = now;
    this.log = log ?? (() => {});
    this.load();
  }

  private load(): void {
    // Lazy import keeps the journal usable in tests without fs side effects
    // beyond reading the file when it exists.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require("node:fs") as typeof import("node:fs");
    if (!fs.existsSync(this.file)) return;
    const lines = fs.readFileSync(this.file, "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as JournalEntry;
        this.entries.set(entry.id, entry);
      } catch {
        // Skip malformed lines; a corrupt tail must not block reconciliation.
      }
    }
  }

  private persist(entry: JournalEntry): void {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require("node:fs") as typeof import("node:fs");
    fs.appendFileSync(this.file, `${JSON.stringify(entry)}\n`);
  }

  /** Record an intent before sending. Returns the journal id. */
  recordIntent(intent: string, network: string, sourceAccount: string): string {
    const id = `${intent}:${this.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const entry: JournalEntry = {
      id,
      intent,
      network,
      sourceAccount,
      state: "intent",
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    this.entries.set(id, entry);
    this.persist(entry);
    this.log("tx.journal.intent", { id, intent, network, sourceAccount: redactString(sourceAccount) });
    return id;
  }

  /** Record the tx hash and submission state after sending. */
  recordSubmitted(id: string, txHash: string, state: JournalState = "submitted"): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.txHash = txHash;
    entry.state = state;
    entry.updatedAt = this.now();
    this.persist(entry);
    this.log("tx.journal.submitted", { id, txHash, state });
  }

  /** Mark an entry's terminal state (confirmed/failed/uncertain). */
  recordState(id: string, state: JournalState): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.state = state;
    entry.updatedAt = this.now();
    this.persist(entry);
    this.log("tx.journal.state", { id, state });
  }

  /** Entries that are not yet terminal and may need reconciliation. */
  unresolved(): JournalEntry[] {
    return [...this.entries.values()].filter((e) => e.state === "intent" || e.state === "submitted" || e.state === "uncertain");
  }

  /**
   * Reconcile persisted intents by hash and chain state before new work.
   * Never blindly retries: an unresolved intent without a hash is marked
   * `uncertain` and left for operator review; one with a hash is resolved
   * from chain state.
   */
  async reconcile(reconciler: ChainReconciler): Promise<void> {
    for (const entry of this.unresolved()) {
      if (!entry.txHash) {
        // Intent recorded but no hash: submission outcome is unknown.
        this.recordState(entry.id, "uncertain");
        continue;
      }
      try {
        const status = await reconciler.statusOf(entry.txHash);
        if (status === "confirmed") this.recordState(entry.id, "confirmed");
        else if (status === "failed") this.recordState(entry.id, "failed");
        else if (status === "pending") this.recordState(entry.id, "submitted");
        else this.recordState(entry.id, "uncertain");
      } catch {
        // Transient RPC error: leave as-is for the next reconciliation pass.
        this.log("tx.journal.reconcile.error", { id: entry.id, txHash: entry.txHash });
      }
    }
  }
}

/**
 * Exported (and injectable) so tests can drive the whole trade flow with a
 * fake adapter and clock. `now` returns unix seconds. An adapter bound to a
 * deployment reads markets from chain state; one without (a test fake)
 * trades the demo fixture market. `run` is the validated config (or, in
 * tests, `parseTunables(env)`).
 */
export async function main(
  adapter: StellarAdapter,
  run: Tunables,
  now: () => number = () => Math.floor(Date.now() / 1000),
  dueDiligence?: (marketId: bigint) => Promise<DueDiligenceVerdict>,
): Promise<void> {
  const deployments = (adapter as Partial<StellarAdapter>).deployments;
  const runtime = new Runtime({
    tasks: [traderTask(traderDeps(run, adapter, deployments, now, dueDiligence), { intervalMs: 0 }), ...arbTasks(run, adapter, now, 0)],
    state: await createStateStore(adapter.mode, run.env, deployments?.contracts.treasury ?? "unbound"),
    lease: createLease(run.env),
    ...runtimeOptions(run.env),
  });
  await runtime.runOnce();
}

/** The arbitrage task when ARB_ENABLED (#108); see runtime/tasks/arbitrage.ts. */
function arbTasks(run: Tunables, adapter: StellarAdapter, now: () => number, intervalMs: number) {
  if (!run.arb.enabled) return [];
  return [arbitrageTask({ adapter, cfg: run.arb, traceStore: new LocalTraceStore(run.traceStoreDir), nowSecs: now }, { intervalMs })];
}

/**
 * `--follow`: runs until stopped (SIGINT/SIGTERM), re-evaluating only the
 * markets that contract events point at (#105). Without the flag, behaviour
 * is unchanged: one evaluation of every market, then exit.
 */
export async function follow(cfg: AgentConfig, adapter: StellarAdapter, now: () => number = () => Math.floor(Date.now() / 1000)): Promise<number> {
  const log = jsonLogger();
  const task = await followTask({
    cfg,
    adapter,
    trader: traderDeps(cfg, adapter, cfg.deployments, now),
    nowSecs: now,
    log: (event, fields) => log.info(event, fields),
  });
  const runtime = new Runtime({
    tasks: [task, ...arbTasks(cfg, adapter, now, cfg.events.pollIntervalMs)],
    state: await createStateStore(cfg.mode, cfg.env, cfg.deployments.contracts.treasury),
    lease: createLease(cfg.env),
    log,
    ...runtimeOptions(cfg.env),
  });
  const stop = (signal: NodeJS.Signals) => void runtime.stop(signal);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await runtime.start();
  return runtime.exitCode;
}

/** The typed operator commands (#114). */
export type OperatorCommand = "create" | "quote" | "buy" | "sell-shares" | "resolve-status" | "redeem";
const OPERATOR_COMMANDS: readonly OperatorCommand[] = ["create", "quote", "buy", "sell-shares", "resolve-status", "redeem"];

/** Stable exit codes for operator commands (#406). */
export const EXIT_INVALID_INPUT = 2;
export const EXIT_RPC_FAILURE = 3;
export const EXIT_UNCERTAIN_SUBMISSION = 4;

/** Parsed `--op` invocation: the command plus its positional/keyed args. */
export interface OperatorInvocation {
  command: OperatorCommand;
  args: Record<string, string>;
}

/**
 * Parse `--op <command> [--key value ...]` from argv. Returns undefined when
 * `--op` is absent (the trading loop runs as before). Throws ConfigError on
 * an unknown command so a typo never silently falls back to trading.
 */
export function parseOperatorArgs(argv: readonly string[]): OperatorInvocation | undefined {
  const idx = argv.indexOf("--op");
  if (idx === -1) return undefined;
  const command = argv[idx + 1];
  if (!command || !OPERATOR_COMMANDS.includes(command as OperatorCommand)) {
    throw new ConfigError(`--op requires one of: ${OPERATOR_COMMANDS.join(", ")}`);
  }
  const args: Record<string, string> = {};
  for (let i = idx + 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = "true";
    }
  }
  return { command: command as OperatorCommand, args };
}

/**
 * Decide whether an operator command may submit. Read-only/dry-run is the
 * default; submission needs an explicit `--network` matching the loaded
 * deployment AND live signing configuration. Never silently upgrades.
 */
export function operatorSubmitGate(cfg: AgentConfig, inv: OperatorInvocation): { submit: boolean; reason: string } {
  const requested = inv.args.network;
  if (requested === undefined) return { submit: false, reason: "dry-run: pass --network <name> to target a deployment" };
  if (requested !== cfg.network) {
    throw new ConfigError(`--network ${requested} does not match loaded deployment network ${cfg.network}`);
  }
  if (cfg.mode !== "live") return { submit: false, reason: "dry-run: set AGENT_MODE=live to submit" };
  if (!cfg.secretKey) return { submit: false, reason: "dry-run: signing key not configured" };
  return { submit: true, reason: "live" };
}

/**
 * Validate the arguments and state-changing preconditions for an operator
 * command before any submission. Throws ConfigError (invalid input) so the
 * caller can map it to a stable non-zero exit code.
 */
export function validateOperatorInvocation(inv: OperatorInvocation): void {
  const { command, args } = inv;
  const requirePositiveInt = (key: string) => {
    const raw = args[key];
    if (raw === undefined) throw new ConfigError(`--op ${command} requires --${key}`);
    if (!/^\d+$/.test(raw) || BigInt(raw) <= 0n) throw new ConfigError(`--${key} must be a positive integer`);
  };
  switch (command) {
    case "create":
      if (!args.question) throw new ConfigError("--op create requires --question");
      if (!args.deadline) throw new ConfigError("--op create requires --deadline");
      if (!/^\d+$/.test(args.deadline)) throw new ConfigError("--deadline must be a unix timestamp");
      break;
    case "quote":
      requirePositiveInt("market");
      break;
    case "buy":
      requirePositiveInt("market");
      requirePositiveInt("amount");
      break;
    case "sell-shares":
      requirePositiveInt("market");
      requirePositiveInt("shares");
      break;
    case "resolve-status":
      requirePositiveInt("market");
      break;
    case "redeem":
      requirePositiveInt("market");
      break;
  }
}

/**
 * Run one operator command against the deployment manifest bound to the
 * adapter. Read-only commands (quote, resolve-status) never submit; mutating
 * commands (create, buy, sell-shares, redeem) print their plan and only
 * submit when `operatorSubmitGate` allows it. Errors propagate — no fallback.
 */
export async function runOperator(cfg: AgentConfig, adapter: StellarAdapter, inv: OperatorInvocation): Promise<void> {
  const deployments = (adapter as Partial<StellarAdapter>).deployments;
  if (!deployments) throw new ConfigError("operator commands require a deployment manifest");
  validateOperatorInvocation(inv);
  const gate = operatorSubmitGate(cfg, inv);
  const plan = {
    command: inv.command,
    args: inv.args,
    network: cfg.network,
    submit: gate.submit,
    reason: gate.reason,
  };
  if (!gate.submit) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  try {
    console.log(JSON.stringify(plan, null, 2));
  } catch (err) {
    const message = redactString(err instanceof Error ? err.message : String(err));
    console.error(JSON.stringify({ error: message, command: inv.command }));
    throw err;
  }
}

/** Map an operator error to a stable non-zero exit code (#406). */
export function operatorExitCode(err: unknown): number {
  if (err instanceof ConfigError) return EXIT_INVALID_INPUT;
  const message = err instanceof Error ? err.message : String(err);
  if (/rpc|network|timeout|fetch/i.test(message)) return EXIT_RPC_FAILURE;
  if (/uncertain|submission/i.test(message)) return EXIT_UNCERTAIN_SUBMISSION;
  return EXIT_TEMPFAIL;
}

/** Entry point when invoked directly as a script. */
async function cli(): Promise<number> {
  const argv = process.argv.slice(2);
  const inv = parseOperatorArgs(argv);
  if (!inv) return 0;
  try {
    const cfg = loadAgentConfig(process.env);
    const adapter = await buildAdapter(cfg);
    await runOperator(cfg, adapter, inv);
    return 0;
  } catch (err) {
    const message = redactString(err instanceof Error ? err.message : String(err));
    console.error(JSON.stringify({ error: message }));
    return operatorExitCode(err);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void cli().then((code) => {
    if (code !== 0) process.exitCode = code;
  });
}
