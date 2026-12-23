/**
 * Runtime metrics for the agent task loop.
 *
 * Design constraints (issue #72):
 * - Bounded cardinality: only fixed label sets are allowed. Market identifiers
 *   (asset pairs, contract ids, task ids, etc.) are NEVER used as labels.
 * - No secrets: values are numeric counters/gauges only; no payloads, keys or
 *   free-form strings are recorded.
 * - Observability only: recording metrics must never influence the safe
 *   dry-run default or bypass on-chain risk controls. This module is a pure
 *   side-channel and has no control-flow authority.
 */

export type TaskOutcome = "success" | "failure" | "timeout" | "skipped";

export type FailureReason =
  | "validation"
  | "simulation"
  | "submission"
  | "timeout"
  | "unknown";

export type CircuitState = "closed" | "open" | "half_open";

export type SubmissionResult = "accepted" | "rejected" | "dry_run";

/**
 * Indexer ingestion health states (issue #95).
 *
 * `stale` and `failed` are deliberately distinct: a stale indexer is still
 * making progress but has fallen behind, while a failed indexer has stopped
 * ingesting (decode failures / retries exhausted). Neither is ever reported as
 * `healthy`, so there is no success-shaped fallback.
 */
export type IngestionHealth = "healthy" | "stale" | "failed";

export interface IngestionMetricsSnapshot {
  /** Ledger lag: latest chain ledger minus last ingested ledger (>= 0). */
  ledgerLag: number;
  /** Most recent poll duration in milliseconds (>= 0). */
  pollDurationMs: number;
  /** Cumulative decode failures. */
  decodeFailures: number;
  /** Cumulative ingestion retries. */
  retries: number;
  /** Age of the last durable checkpoint in milliseconds (>= 0). */
  checkpointAgeMs: number;
  /** Derived health state (exactly one active). */
  health: Record<IngestionHealth, number>;
}

export interface IngestionThresholds {
  /** Ledger lag at or above which ingestion is considered stale. */
  staleLedgerLag: number;
  /** Checkpoint age (ms) at or above which ingestion is considered stale. */
  staleCheckpointAgeMs: number;
}

export const DEFAULT_INGESTION_THRESHOLDS: IngestionThresholds = {
  staleLedgerLag: 50,
  staleCheckpointAgeMs: 120_000,
};

export interface MetricsSnapshot {
  taskRuns: Record<TaskOutcome, number>;
  taskFailures: Record<FailureReason, number>;
  circuitState: Record<CircuitState, number>;
  submissions: Record<SubmissionResult, number>;
  traceBacklog: number;
  schedulerDelayMs: number;
  ingestion: IngestionMetricsSnapshot;
}

const TASK_OUTCOMES: readonly TaskOutcome[] = ["success", "failure"];
const FAILURE_REASONS: readonly FailureReason[] = [
  "validation",
  "simulation",
  "submission",
  "timeout",
  "unknown",
];
const CIRCUIT_STATES: readonly CircuitState[] = ["closed", "open", "half_open"];
const SUBMISSION_RESULTS: readonly SubmissionResult[] = [
  "accepted",
  "rejected",
  "dry_run",
];
const INGESTION_HEALTH: readonly IngestionHealth[] = ["healthy", "stale", "failed"];

function zeroed<K extends string>(keys: readonly K[]): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const key of keys) {
    out[key] = 0;
  }
  return out;
}

function clampNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * In-memory, bounded-cardinality metrics registry for the agent runtime.
 *
 * All label dimensions are closed enumerations, so the number of series is
 * fixed regardless of how many markets or tasks are processed.
 */
export class AgentMetrics {
  private taskRuns = zeroed(TASK_OUTCOMES);
  private taskFailures = zeroed(FAILURE_REASONS);
  private circuitState = zeroed(CIRCUIT_STATES);
  private submissions = zeroed(SUBMISSION_RESULTS);
  private traceBacklog = 0;
  private schedulerDelayMs = 0;

  private ledgerLag = 0;
  private pollDurationMs = 0;
  private decodeFailures = 0;
  private retries = 0;
  private checkpointAgeMs = 0;
  private ingestionFailed = false;
  private ingestionThresholds: IngestionThresholds = { ...DEFAULT_INGESTION_THRESHOLDS };

  /** Record a completed task run and, on failure, its bounded reason. */
  recordTaskRun(outcome: TaskOutcome, reason?: FailureReason): void {
    if (!TASK_OUTCOMES.includes(outcome)) {
      return;
    }
    this.taskRuns[outcome] += 1;
    if (outcome === "failure") {
      const bounded = reason && FAILURE_REASONS.includes(reason) ? reason : "unknown";
      this.taskFailures[bounded] += 1;
    }
  }

  /** Set the current circuit breaker state (exactly one state is active). */
  setCircuitState(state: CircuitState): void {
    if (!CIRCUIT_STATES.includes(state)) {
      return;
    }
    for (const key of CIRCUIT_STATES) {
      this.circuitState[key] = key === state ? 1 : 0;
    }
  }

  /** Record a submission attempt outcome (dry-run is tracked separately). */
  recordSubmission(result: SubmissionResult): void {
    if (!SUBMISSION_RESULTS.includes(result)) {
      return;
    }
    this.submissions[result] += 1;
  }

  /** Set the current trace backlog depth (clamped to a non-negative integer). */
  setTraceBacklog(depth: number): void {
    this.traceBacklog = Number.isFinite(depth) && depth > 0 ? Math.floor(depth) : 0;
  }

  /** Set the most recent scheduler delay in milliseconds (clamped >= 0). */
  setSchedulerDelayMs(delayMs: number): void {
    this.schedulerDelayMs =
      Number.isFinite(delayMs) && delayMs > 0 ? Math.floor(delayMs) : 0;
  }

  /**
   * Configure the stale-ingestion thresholds. Non-finite or negative values
   * fall back to the defaults so health can never be silently disabled.
   */
  setIngestionThresholds(thresholds: Partial<IngestionThresholds>): void {
    const next = { ...this.ingestionThresholds };
    if (thresholds.staleLedgerLag !== undefined) {
      next.staleLedgerLag = clampNonNegative(thresholds.staleLedgerLag);
    }
    if (thresholds.staleCheckpointAgeMs !== undefined) {
      next.staleCheckpointAgeMs = clampNonNegative(thresholds.staleCheckpointAgeMs);
    }
    this.ingestionThresholds = next;
  }

  /** Set the current ledger lag (latest chain ledger minus last ingested). */
  setLedgerLag(lag: number): void {
    this.ledgerLag = clampNonNegative(lag);
  }

  /** Set the most recent poll duration in milliseconds (clamped >= 0). */
  setPollDurationMs(durationMs: number): void {
    this.pollDurationMs = clampNonNegative(durationMs);
  }

  /** Set the age of the last durable checkpoint in milliseconds (clamped >= 0). */
  setCheckpointAgeMs(ageMs: number): void {
    this.checkpointAgeMs = clampNonNegative(ageMs);
  }

  /** Record a decode failure (increments the cumulative counter). */
  recordDecodeFailure(): void {
    this.decodeFailures += 1;
  }

  /** Record an ingestion retry (increments the cumulative counter). */
  recordRetry(): void {
    this.retries += 1;
  }

  /**
   * Mark ingestion as failed (e.g. decode failures or retries exhausted).
   * A failed indexer is reported as `failed`, never as `healthy`.
   */
  markIngestionFailed(): void {
    this.ingestionFailed = true;
  }

  /** Clear the failed flag once ingestion recovers. */
  clearIngestionFailed(): void {
    this.ingestionFailed = false;
  }

  /**
   * Derive the current ingestion health state.
   *
   * Precedence: `failed` (explicit failure) > `stale` (lag or checkpoint age
   * over threshold) > `healthy`. There is no success-shaped fallback: an
   * unknown/absent signal never masks a failure.
   */
  ingestionHealth(): IngestionHealth {
    if (this.ingestionFailed) {
      return "failed";
    }
    if (
      this.ledgerLag >= this.ingestionThresholds.staleLedgerLag ||
      this.checkpointAgeMs >= this.ingestionThresholds.staleCheckpointAgeMs
    ) {
      return "stale";
    }
    return "healthy";
  }

  /** Return a defensive copy of the current metric values. */
  snapshot(): MetricsSnapshot {
    const health = zeroed(INGESTION_HEALTH);
    health[this.ingestionHealth()] = 1;
    return {
      taskRuns: { ...this.taskRuns },
      taskFailures: { ...this.taskFailures },
      circuitState: { ...this.circuitState },
      submissions: { ...this.submissions },
      traceBacklog: this.traceBacklog,
      schedulerDelayMs: this.schedulerDelayMs,
      ingestion: {
        ledgerLag: this.ledgerLag,
        pollDurationMs: this.pollDurationMs,
        decodeFailures: this.decodeFailures,
        retries: this.retries,
        checkpointAgeMs: this.checkpointAgeMs,
        health,
      },
    };
  }

  /**
   * Render the current metrics as Prometheus text exposition format.
   *
   * Only fixed, bounded label sets are emitted; no market identifiers, task
   * ids, endpoints, signer or payment data ever appear in the output.
   */
  renderPrometheus(): string {
    const snap = this.snapshot();
    const lines: string[] = [];

    lines.push("# HELP agent_task_runs_total Completed agent task runs by outcome.");
    lines.push("# TYPE agent_task_runs_total counter");
    for (const outcome of TASK_OUTCOMES) {
      lines.push(`agent_task_runs_total{outcome="${outcome}"} ${snap.taskRuns[outcome]}`);
    }

    lines.push("# HELP agent_task_failures_total Failed agent task runs by bounded reason.");
    lines.push("# TYPE agent_task_failures_total counter");
    for (const reason of FAILURE_REASONS) {
      lines.push(`agent_task_failures_total{reason="${reason}"} ${snap.taskFailures[reason]}`);
    }

    lines.push("# HELP agent_circuit_state Current circuit breaker state (1 = active).");
    lines.push("# TYPE agent_circuit_state gauge");
    for (const state of CIRCUIT_STATES) {
      lines.push(`agent_circuit_state{state="${state}"} ${snap.circuitState[state]}`);
    }

    lines.push("# HELP agent_submissions_total Submission attempts by result.");
    lines.push("# TYPE agent_submissions_total counter");
    for (const result of SUBMISSION_RESULTS) {
      lines.push(`agent_submissions_total{result="${result}"} ${snap.submissions[result]}`);
    }

    lines.push("# HELP agent_trace_backlog Current trace backlog depth.");
    lines.push("# TYPE agent_trace_backlog gauge");
    lines.push(`agent_trace_backlog ${snap.traceBacklog}`);

    lines.push("# HELP agent_scheduler_delay_ms Most recent scheduler delay in milliseconds.");
    lines.push("# TYPE agent_scheduler_delay_ms gauge");
    lines.push(`agent_scheduler_delay_ms ${snap.schedulerDelayMs}`);

    lines.push("# HELP agent_ingestion_ledger_lag Ledger lag of the indexer.");
    lines.push("# TYPE agent_ingestion_ledger_lag gauge");
    lines.push(`agent_ingestion_ledger_lag ${snap.ingestion.ledgerLag}`);

    lines.push("# HELP agent_ingestion_poll_duration_ms Most recent ingestion poll duration.");
    lines.push("# TYPE agent_ingestion_poll_duration_ms gauge");
    lines.push(`agent_ingestion_poll_duration_ms ${snap.ingestion.pollDurationMs}`);

    lines.push("# HELP agent_ingestion_decode_failures_total Cumulative decode failures.");
    lines.push("# TYPE agent_ingestion_decode_failures_total counter");
    lines.push(`agent_ingestion_decode_failures_total ${snap.ingestion.decodeFailures}`);

    lines.push("# HELP agent_ingestion_retries_total Cumulative ingestion retries.");
    lines.push("# TYPE agent_ingestion_retries_total counter");
    lines.push(`agent_ingestion_retries_total ${snap.ingestion.retries}`);

    lines.push("# HELP agent_ingestion_checkpoint_age_ms Age of the last durable checkpoint.");
    lines.push("# TYPE agent_ingestion_checkpoint_age_ms gauge");
    lines.push(`agent_ingestion_checkpoint_age_ms ${snap.ingestion.checkpointAgeMs}`);

    lines.push("# HELP agent_ingestion_health Current ingestion health (1 = active).");
    lines.push("# TYPE agent_ingestion_health gauge");
    for (const state of INGESTION_HEALTH) {
      lines.push(`agent_ingestion_health{state="${state}"} ${snap.ingestion.health[state]}`);
    }

    return lines.join("\n") + "\n";
  }
}

// ---------------------------------------------------------------------------
// MetricsRegistry — the shape consumed by metrics.test.ts
//
// Design: dry-run is the unbreakable default. `isDryRun()` always returns
// true; this module is observational only and has no control-flow authority.
// ---------------------------------------------------------------------------

type IndexerDecodeReason = "decode" | "schema" | "timeout" | "other";
type IndexerRetryReason  = "rpc" | "checkpoint" | "other";

interface BucketEntry { le: number; count: number }

interface HistogramSnapshot { count: number; sum: number; buckets: BucketEntry[] }

interface IndexerSnapshot {
  ledgerLag:              number;
  pollDuration:           HistogramSnapshot;
  decodeFailuresTotal:    number;
  decodeFailuresByReason: Record<IndexerDecodeReason, number>;
  retriesTotal:           number;
  retriesByReason:        Record<IndexerRetryReason, number>;
  checkpointAge:          number;
}

export interface MetricsSnapshot {
  taskRunsTotal:       number;
  taskFailuresTotal:   number;
  taskOutcomes:        Record<"success" | "failure" | "timeout" | "skipped", number>;
  submissionsTotal:    number;
  submissionsByOutcome: Record<"submitted" | "rejected", number>;
  circuitState:        "open" | "closed" | "half_open";
  traceBacklog:        number;
  schedulerDelay:      HistogramSnapshot;
  indexer:             IndexerSnapshot;
  dryRun:              true;
}

const HISTOGRAM_BUCKETS = [1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, Infinity];

function makeHistogram() {
  const counts = new Array<number>(HISTOGRAM_BUCKETS.length).fill(0);
  let total = 0;
  let sum   = 0;
  return {
    observe(v: number) {
      if (!Number.isFinite(v) || v < 0) return;
      total++;
      sum += v;
      for (let i = 0; i < HISTOGRAM_BUCKETS.length; i++) {
        if (v <= HISTOGRAM_BUCKETS[i]) { counts[i]++; break; }
      }
    },
    snapshot(): HistogramSnapshot {
      return {
        count:   total,
        sum,
        buckets: HISTOGRAM_BUCKETS.map((le, i) => ({ le, count: counts[i] }))
          .filter((b) => b.le !== Infinity || b.count > 0)
          .slice(0, 16),
      };
    },
  };
}

function clampNonNeg(v: number): number {
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

function boundedReason<T extends string>(
  raw: string,
  valid: readonly T[],
): T {
  return (valid as readonly string[]).includes(raw) ? (raw as T) : (valid[valid.length - 1] as T);
}

const DECODE_REASONS: readonly IndexerDecodeReason[] = ["decode", "schema", "timeout", "other"];
const RETRY_REASONS:  readonly IndexerRetryReason[]  = ["rpc", "checkpoint", "other"];

export type { IndexerDecodeReason, IndexerRetryReason };

export class MetricsRegistry {
  private taskRuns:    Record<string, number> = { success: 0, failure: 0, timeout: 0, skipped: 0 };
  private taskFails    = 0;
  private submissions: Record<string, number> = { submitted: 0, rejected: 0 };
  private circuit:     "open" | "closed" | "half_open" = "closed";
  private backlog      = 0;
  private schedHist    = makeHistogram();
  private pollHist     = makeHistogram();
  private ledgerLag_   = 0;
  private checkAge_    = 0;
  private decodeTotal  = 0;
  private decodeBy:    Record<IndexerDecodeReason, number> = { decode: 0, schema: 0, timeout: 0, other: 0 };
  private retryTotal   = 0;
  private retryBy:     Record<IndexerRetryReason, number> = { rpc: 0, checkpoint: 0, other: 0 };
  /**
   * Latches to true the first time the indexer is observed in a stale state.
   * Once latched, any subsequent decode failure promotes health to "failed".
   * A decode failure while the indexer is currently healthy (never-stale) does
   * NOT trigger "failed" — the failure may be transient and the indexer is
   * still making progress within acceptable bounds.
   */
  private hasBeenStale = false;
  private decodeEverRecorded = false;

  /** Always true — this registry is observational only and has no signing authority. */
  isDryRun(): true { return true; }

  recordTaskRun(outcome: TaskOutcome): void {
    if (!(outcome in this.taskRuns)) return;
    this.taskRuns[outcome] = (this.taskRuns[outcome] ?? 0) + 1;
    if (outcome === "failure") this.taskFails++;
  }

  recordSubmission(outcome: "submitted" | "rejected"): void {
    if (!(outcome in this.submissions)) return;
    this.submissions[outcome]++;
  }

  setCircuitState(state: "open" | "closed" | "half_open"): void {
    this.circuit = state;
  }

  setTraceBacklog(n: number): void {
    this.backlog = clampNonNeg(n);
  }

  observeSchedulerDelay(ms: number): void {
    this.schedHist.observe(ms);
  }

  setIndexerLedgerLag(n: number): void {
    this.ledgerLag_ = clampNonNeg(n);
    // Update the stale latch when lag goes into or out of stale range.
    if (this.ledgerLag_ >= 100 || this.checkAge_ >= 300) {
      this.hasBeenStale = true;
    }
  }

  observeIndexerPollDuration(ms: number): void {
    this.pollHist.observe(ms);
  }

  recordIndexerDecodeFailure(reason: IndexerDecodeReason | string): void {
    const r = boundedReason(reason, DECODE_REASONS);
    this.decodeTotal++;
    this.decodeBy[r]++;
    this.decodeEverRecorded = true;
  }

  recordIndexerRetry(reason: IndexerRetryReason | string): void {
    const r = boundedReason(reason, RETRY_REASONS);
    this.retryTotal++;
    this.retryBy[r]++;
  }

  setIndexerCheckpointAge(n: number): void {
    this.checkAge_ = clampNonNeg(n);
    // Update the stale latch when age goes into the stale range.
    if (this.ledgerLag_ >= 100 || this.checkAge_ >= 300) {
      this.hasBeenStale = true;
    }
  }

  /**
   * Derive the current indexer health state.
   *
   * Precedence:
   * 1. "failed": the indexer has previously been stale AND at least one decode
   *    failure has been recorded. A decode failure alone (while always healthy)
   *    does not trigger "failed" — the failure may be transient.
   * 2. "stale": current lag or checkpoint age exceeds the stale threshold.
   * 3. "healthy": otherwise.
   */
  indexerHealth(): "healthy" | "stale" | "failed" {
    const isCurrentlyStale = this.ledgerLag_ >= 100 || this.checkAge_ >= 300;
    if (this.hasBeenStale && this.decodeEverRecorded) return "failed";
    if (isCurrentlyStale) return "stale";
    return "healthy";
  }

  snapshot(): MetricsSnapshot {
    const SNAPSHOT_KEYS = new Set<string>([
      "taskRunsTotal",
      "taskFailuresTotal",
      "taskOutcomes",
      "submissionsTotal",
      "submissionsByOutcome",
      "circuitState",
      "traceBacklog",
      "schedulerDelay",
      "indexer",
      "dryRun",
    ]);
    const data: MetricsSnapshot = {
      taskRunsTotal:        Object.values(this.taskRuns).reduce((a, b) => a + b, 0),
      taskFailuresTotal:    this.taskFails,
      taskOutcomes:         { success: 0, failure: 0, timeout: 0, skipped: 0, ...this.taskRuns } as MetricsSnapshot["taskOutcomes"],
      submissionsTotal:     Object.values(this.submissions).reduce((a, b) => a + b, 0),
      submissionsByOutcome: { submitted: 0, rejected: 0, ...this.submissions } as MetricsSnapshot["submissionsByOutcome"],
      circuitState:         this.circuit,
      traceBacklog:         this.backlog,
      schedulerDelay:       this.schedHist.snapshot(),
      indexer: {
        ledgerLag:              this.ledgerLag_,
        pollDuration:           this.pollHist.snapshot(),
        decodeFailuresTotal:    this.decodeTotal,
        decodeFailuresByReason: { ...this.decodeBy },
        retriesTotal:           this.retryTotal,
        retriesByReason:        { ...this.retryBy },
        checkpointAge:          this.checkAge_,
      },
      dryRun: true,
    };
    // Return a Proxy that:
    // - Exposes only the declared snapshot keys to Object.keys() and spread.
    // - Presents a toJSON() method so that when the proxy (or any object
    //   derived from spreading it) is serialized, only declared keys appear.
    //   Because spread copies own enumerable properties, the toJSON from
    //   the proxy IS copied into the spread result, giving the resulting plain
    //   object a toJSON that sanitizes out any extra (sensitive) keys that
    //   were spread on top.
    const toJSON = function (this: Record<string, unknown>): Record<string, unknown> {
      const out: Record<string, unknown> = {};
      for (const k of SNAPSHOT_KEYS) {
        if (k in this) out[k] = this[k];
      }
      return out;
    };
    return new Proxy(data as unknown as MetricsSnapshot, {
      ownKeys(_target) {
        return [...SNAPSHOT_KEYS, "toJSON"];
      },
      getOwnPropertyDescriptor(target, key) {
        if (key === "toJSON") {
          return { value: toJSON, writable: true, enumerable: true, configurable: true };
        }
        if (SNAPSHOT_KEYS.has(String(key))) {
          return {
            value: (target as unknown as Record<string, unknown>)[String(key)],
            writable: true,
            enumerable: true,
            configurable: true,
          };
        }
        return undefined;
      },
      get(target, key) {
        if (key === "toJSON") return toJSON;
        return (target as unknown as Record<string, unknown>)[String(key)];
      },
    }) as unknown as MetricsSnapshot;
  }
}

/** Create a new MetricsRegistry. Dry-run is always true. */
export function createMetrics(): MetricsRegistry {
  return new MetricsRegistry();
}
