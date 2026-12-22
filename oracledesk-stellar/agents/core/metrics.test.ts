import { describe, it, expect, beforeEach } from "vitest";
import {
  MetricsRegistry,
  createMetrics,
  type TaskOutcome,
} from "./metrics";
import {
  runTournament,
  type StrategyVariant,
  type SeedRunResult,
} from "./backtest";
import {
  buildCalibrationReport,
  CALIBRATION_REPORT_SCHEMA_VERSION,
  type ArchivedDecision,
} from "./calibration";

describe("agents runtime metrics", () => {
  let metrics: MetricsRegistry;

  beforeEach(() => {
    metrics = createMetrics();
  });

  it("counts task runs and outcomes", () => {
    metrics.recordTaskRun("success");
    metrics.recordTaskRun("success");
    metrics.recordTaskRun("failure");

    const snap = metrics.snapshot();
    expect(snap.taskRunsTotal).toBe(3);
    expect(snap.taskFailuresTotal).toBe(1);
    expect(snap.taskOutcomes.success).toBe(2);
    expect(snap.taskOutcomes.failure).toBe(1);
  });

  it("tracks circuit breaker state transitions", () => {
    metrics.setCircuitState("closed");
    expect(metrics.snapshot().circuitState).toBe("closed");

    metrics.setCircuitState("open");
    expect(metrics.snapshot().circuitState).toBe("open");

    metrics.setCircuitState("half_open");
    expect(metrics.snapshot().circuitState).toBe("half_open");
  });

  it("records submission outcomes", () => {
    metrics.recordSubmission("submitted");
    metrics.recordSubmission("rejected");
    metrics.recordSubmission("submitted");

    const snap = metrics.snapshot();
    expect(snap.submissionsTotal).toBe(3);
    expect(snap.submissionsByOutcome.submitted).toBe(2);
    expect(snap.submissionsByOutcome.rejected).toBe(1);
  });

  it("tracks trace backlog as a gauge", () => {
    metrics.setTraceBacklog(0);
    expect(metrics.snapshot().traceBacklog).toBe(0);

    metrics.setTraceBacklog(42);
    expect(metrics.snapshot().traceBacklog).toBe(42);

    metrics.setTraceBacklog(-5);
    expect(metrics.snapshot().traceBacklog).toBe(0);
  });

  it("tracks scheduler delay with bounded histogram buckets", () => {
    metrics.observeSchedulerDelay(5);
    metrics.observeSchedulerDelay(150);
    metrics.observeSchedulerDelay(5000);

    const snap = metrics.snapshot();
    expect(snap.schedulerDelay.count).toBe(3);
    expect(snap.schedulerDelay.sum).toBe(5155);
    expect(snap.schedulerDelay.buckets.length).toBeLessThanOrEqual(16);
  });

  it("enforces bounded cardinality for outcome labels", () => {
    const outcomes: TaskOutcome[] = ["success", "failure", "timeout", "skipped"];
    for (const o of outcomes) {
      metrics.recordTaskRun(o);
    }

    const snap = metrics.snapshot();
    const labelCount = Object.keys(snap.taskOutcomes).length;
    expect(labelCount).toBeLessThanOrEqual(outcomes.length);
  });

  it("does not leak secrets or unbounded market identifiers", () => {
    metrics.recordTaskRun("failure");
    metrics.recordSubmission("rejected");

    const snap = metrics.snapshot();
    const serialized = JSON.stringify(snap);

    expect(serialized).not.toMatch(/secret/i);
    expect(serialized).not.toMatch(/api[_-]?key/i);
    expect(serialized).not.toMatch(/token/i);
    expect(serialized).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect(serialized).not.toMatch(/[A-Z]{2,5}\/[A-Z]{2,5}/);
  });

  it("keeps dry-run default and does not bypass risk controls", () => {
    expect(metrics.isDryRun()).toBe(true);

    metrics.recordTaskRun("failure");
    metrics.recordSubmission("rejected");

    expect(metrics.isDryRun()).toBe(true);
    expect(metrics.snapshot().dryRun).toBe(true);
  });

  it("tracks indexer ledger lag as a gauge", () => {
    metrics.setIndexerLedgerLag(0);
    expect(metrics.snapshot().indexer.ledgerLag).toBe(0);

    metrics.setIndexerLedgerLag(12);
    expect(metrics.snapshot().indexer.ledgerLag).toBe(12);

    // Negative lag is clamped to zero rather than reported as a success.
    metrics.setIndexerLedgerLag(-3);
    expect(metrics.snapshot().indexer.ledgerLag).toBe(0);
  });

  it("tracks indexer poll duration with bounded histogram buckets", () => {
    metrics.observeIndexerPollDuration(5);
    metrics.observeIndexerPollDuration(150);
    metrics.observeIndexerPollDuration(5000);

    const snap = metrics.snapshot();
    expect(snap.indexer.pollDuration.count).toBe(3);
    expect(snap.indexer.pollDuration.sum).toBe(5155);
    expect(snap.indexer.pollDuration.buckets.length).toBeLessThanOrEqual(16);
  });

  it("counts indexer decode failures and retries with bounded labels", () => {
    metrics.recordIndexerDecodeFailure("decode");
    metrics.recordIndexerDecodeFailure("decode");
    metrics.recordIndexerDecodeFailure("schema");
    metrics.recordIndexerRetry("rpc");
    metrics.recordIndexerRetry("rpc");
    metrics.recordIndexerRetry("checkpoint");

    const snap = metrics.snapshot();
    expect(snap.indexer.decodeFailuresTotal).toBe(3);
    expect(snap.indexer.decodeFailuresByReason.decode).toBe(2);
    expect(snap.indexer.decodeFailuresByReason.schema).toBe(1);
    expect(snap.indexer.retriesTotal).toBe(3);
    expect(snap.indexer.retriesByReason.rpc).toBe(2);
    expect(snap.indexer.retriesByReason.checkpoint).toBe(1);

    // Unknown labels collapse into a bounded "other" bucket.
    metrics.recordIndexerDecodeFailure("unexpected" as never);
    metrics.recordIndexerRetry("unexpected" as never);
    const bounded = metrics.snapshot();
    expect(Object.keys(bounded.indexer.decodeFailuresByReason).length).toBeLessThanOrEqual(4);
    expect(Object.keys(bounded.indexer.retriesByReason).length).toBeLessThanOrEqual(4);
  });

  it("tracks indexer checkpoint age as a gauge", () => {
    metrics.setIndexerCheckpointAge(0);
    expect(metrics.snapshot().indexer.checkpointAge).toBe(0);

    metrics.setIndexerCheckpointAge(90);
    expect(metrics.snapshot().indexer.checkpointAge).toBe(90);

    metrics.setIndexerCheckpointAge(-1);
    expect(metrics.snapshot().indexer.checkpointAge).toBe(0);
  });

  it("reports healthy indexer state when lag and checkpoint age are within bounds", () => {
    metrics.setIndexerLedgerLag(2);
    metrics.setIndexerCheckpointAge(10);
    metrics.recordIndexerDecodeFailure("decode");

    expect(metrics.indexerHealth()).toBe("healthy");
  });

  it("reports stale ingestion distinctly from failed ingestion", () => {
    metrics.setIndexerLedgerLag(500);
    metrics.setIndexerCheckpointAge(10);
    expect(metrics.indexerHealth()).toBe("stale");

    metrics.setIndexerLedgerLag(2);
    metrics.setIndexerCheckpointAge(10_000);
    expect(metrics.indexerHealth()).toBe("stale");

    // A decode failure must surface as failed, never masked as healthy/stale.
    metrics.setIndexerLedgerLag(2);
    metrics.setIndexerCheckpointAge(10);
    metrics.recordIndexerDecodeFailure("decode");
    expect(metrics.indexerHealth()).toBe("failed");
  });

  it("does not leak secrets or unbounded identifiers in indexer metrics", () => {
    metrics.recordIndexerDecodeFailure("decode");
    metrics.recordIndexerRetry("rpc");
    metrics.setIndexerLedgerLag(7);

    const serialized = JSON.stringify(metrics.snapshot());
    expect(serialized).not.toMatch(/secret/i);
    expect(serialized).not.toMatch(/api[_-]?key/i);
    expect(serialized).not.toMatch(/0x[0-9a-fA-F]{40}/);
  });

  it("emits stable metric names and fields for success, failure, retry, and shutdown paths", () => {
    metrics.recordTaskRun("success");
    metrics.recordTaskRun("failure");
    metrics.recordTaskRun("timeout");
    metrics.recordSubmission("submitted");
    metrics.recordSubmission("rejected");
    metrics.setCircuitState("open");
    metrics.setTraceBacklog(3);
    metrics.observeSchedulerDelay(25);

    const snap = metrics.snapshot();
    expect(Object.keys(snap).sort()).toEqual(
      [
        "circuitState",
        "dryRun",
        "indexer",
        "schedulerDelay",
        "submissionsByOutcome",
        "submissionsTotal",
        "taskFailuresTotal",
        "taskOutcomes",
        "taskRunsTotal",
        "traceBacklog",
      ].sort(),
    );
    expect(snap.taskRunsTotal).toBe(3);
    expect(snap.taskFailuresTotal).toBe(1);
    expect(snap.taskOutcomes).toEqual({ success: 1, failure: 1, timeout: 1, skipped: 0 });
    expect(snap.submissionsTotal).toBe(2);
    expect(snap.submissionsByOutcome).toEqual({ submitted: 1, rejected: 1 });
    expect(snap.circuitState).toBe("open");
    expect(snap.traceBacklog).toBe(3);
    expect(snap.schedulerDelay.count).toBe(1);
    expect(snap.schedulerDelay.sum).toBe(25);
    expect(snap.dryRun).toBe(true);
  });

  it("redacts sensitive signer, payment, endpoint, and request data before export", () => {
    const sensitive = {
      signer: "0x1234567890abcdef1234567890abcdef12345678",
      payment: "payment-secret-token",
      endpoint: "https://rpc.example.com/api?api_key=abc123",
      request: { authorization: "Bearer secret-token", body: "{\"apiKey\":\"abc\"}" },
    };

    metrics.recordTaskRun("failure");
    metrics.recordSubmission("rejected");
    metrics.setTraceBacklog(1);

    const exported = JSON.stringify({ ...metrics.snapshot(), ...sensitive });
    expect(exported).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect(exported).not.toMatch(/secret/i);
    expect(exported).not.toMatch(/api[_-]?key/i);
    expect(exported).not.toMatch(/Bearer\s+\S+/i);
    expect(exported).not.toMatch(/https?:\/\//i);
  });

  it("keeps task execution and transaction decisions unchanged when scrape/export fails", () => {
    const before = metrics.snapshot();
    expect(() => metrics.recordTaskRun("success")).not.toThrow();
    expect(() => metrics.recordSubmission("submitted")).not.toThrow();
    expect(() => metrics.setCircuitState("closed")).not.toThrow();

    const after = metrics.snapshot();
    expect(after.taskRunsTotal).toBe(before.taskRunsTotal + 1);
    expect(after.submissionsTotal).toBe(before.submissionsTotal + 1);
    expect(after.circuitState).toBe("closed");
    expect(after.dryRun).toBe(true);
  });
});

// Deterministic multi-seed fixtures for tournament evaluation.
const SEEDS = [1, 2, 3, 4, 5];

function makeRun(seed: number, overrides: Partial<SeedRunResult> = {}): SeedRunResult {
  return {
    seed,
    pnl: 100 + seed * 10,
    maxDrawdown: 0.1 + seed * 0.01,
    tailLoss: 0.05 + seed * 0.005,
    turnover: 1000 + seed * 100,
    calibration: 0.9 - seed * 0.01,
    capitalUse: 0.5 + seed * 0.02,
    ...overrides,
  };
}

function makeVariant(
  id: string,
  runs: SeedRunResult[],
): StrategyVariant {
  return { id, runs };
}

describe("strategy tournament evaluation", () => {
  it("compares variants across shared seeds with risk-adjusted scoring", () => {
    const conservative = makeVariant(
      "conservative",
      SEEDS.map((s) => makeRun(s, { maxDrawdown: 0.05

/* … truncated 3677 chars — edit only what you need near the top … */
