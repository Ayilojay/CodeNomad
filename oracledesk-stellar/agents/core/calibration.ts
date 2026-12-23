/**
 * Calibration report aggregation over archived decisions.
 *
 * Design constraints:
 * - Pure computation only: no I/O, no network calls, no transactions.
 * - Observational only: this module has no control-flow authority and cannot
 *   bypass risk controls. It is intentionally side-effect-free.
 * - `decisionsWithUnavailableOutcome` distinguishes pending/unavailable results
 *   from resolved losses; they are NOT counted as 0 in the Brier score.
 */

export const CALIBRATION_REPORT_SCHEMA_VERSION = 1 as const;

/**
 * A single archived decision linking a strategy action to a realized result.
 *
 * `actualOutcome` is `null` when the market has not yet resolved and the
 * outcome is therefore unavailable — this is NOT a loss signal.
 * `edgeRealized` is `null` for the same reason: unrealized decisions do not
 * contribute to realized-edge averages.
 */
export interface ArchivedDecision {
  /** Stable identifier for this decision record. */
  decisionId: string;
  /** Market the decision was made on. */
  marketId: string;
  /** Version of the strategy that produced the decision. */
  strategyVersion: string;
  /** Probability the strategy assigned to the YES outcome (0..1). */
  predictedProb: number;
  /** Resolved outcome: 1 = YES, 0 = NO, null = not yet available. */
  actualOutcome: 0 | 1 | null;
  /** Expected edge at decision time (can be negative). */
  edgeExpected: number;
  /** Realized edge after resolution; null when outcome is unavailable. */
  edgeRealized: number | null;
  /** Reason the decision was skipped, or null if it was acted on. */
  skipReason: string | null;
  /** Notional exposure committed at decision time. */
  exposureAtDecision: bigint | number;
  /** ISO 8601 timestamp of the decision. */
  timestamp: string;
}

/** Histogram-style summary of exposure values across a set of decisions. */
export interface ExposureSummary {
  totalExposure: number;
  meanExposure: number;
}

/**
 * Aggregated calibration report derived from a batch of archived decisions.
 *
 * All counts and averages are computed over the supplied decisions only;
 * nothing is inferred from external state.
 */
export interface CalibrationReport {
  /** Schema version for forward-compatibility checks. */
  schemaVersion: number;
  /** ISO 8601 timestamp at which the report was generated. */
  generatedAt: string;
  /** Total number of decisions in the input batch. */
  totalDecisions: number;
  /** Decisions that were not skipped. */
  decidedCount: number;
  /** Decisions that were skipped (have a non-null skipReason). */
  skippedCount: number;
  /**
   * Decided decisions with a resolved outcome (actualOutcome !== null).
   * These contribute to brierScore and realizedEdge.
   */
  resolvedCount: number;
  /**
   * Decided decisions whose outcome is not yet available (actualOutcome === null).
   * Distinguished from losses: they are excluded from Brier score calculations.
   */
  unavailableCount: number;
  /**
   * Mean squared error over resolved predictions: mean((p - y)^2).
   * null when there are no resolved decisions.
   */
  brierScore: number | null;
  /**
   * Fraction of resolved decisions where the directional call was correct
   * (predictedProb >= 0.5 and outcome = 1, or predictedProb < 0.5 and outcome = 0).
   * 0 when no resolved decisions exist.
   */
  calibration: number;
  /** Mean realized edge over resolved decisions; 0 when none. */
  realizedEdge: number;
  /** Mean expected edge over decided decisions; 0 when none. */
  expectedEdge: number;
  /** Total and mean exposure across all decided decisions. */
  exposureSummary: ExposureSummary;
  /** Count of skip events grouped by their bounded reason string. */
  skipReasonCounts: Record<string, number>;
  /**
   * Number of decided decisions with an unavailable outcome.
   * Alias for `unavailableCount`; retained as a named field for
   * consumer convenience and schema stability.
   */
  decisionsWithUnavailableOutcome: number;
}

/**
 * Build a calibration report from a batch of archived decisions.
 *
 * The computation is pure and deterministic: calling this function twice with
 * the same input always returns structurally identical reports (modulo
 * `generatedAt`, which uses the wall clock).
 *
 * @param decisions - Archived decisions to aggregate.
 * @param opts.schemaVersion - Override the schema version written into the
 *   report. Defaults to `CALIBRATION_REPORT_SCHEMA_VERSION`.
 */
export function buildCalibrationReport(
  decisions: ArchivedDecision[],
  opts?: { schemaVersion?: number },
): CalibrationReport {
  const schemaVersion = opts?.schemaVersion ?? CALIBRATION_REPORT_SCHEMA_VERSION;
  const generatedAt = new Date().toISOString();

  const totalDecisions = decisions.length;

  // Partition into skipped vs decided.
  const skipped = decisions.filter((d) => d.skipReason !== null);
  const decided = decisions.filter((d) => d.skipReason === null);

  const skippedCount = skipped.length;
  const decidedCount = decided.length;

  // Among decided, partition into resolved vs unavailable.
  const resolved = decided.filter((d) => d.actualOutcome !== null);
  const unavailable = decided.filter((d) => d.actualOutcome === null);

  const resolvedCount = resolved.length;
  const unavailableCount = unavailable.length;

  // Brier score: mean((predictedProb - actualOutcome)^2) over resolved only.
  let brierScore: number | null = null;
  if (resolvedCount > 0) {
    let bsSum = 0;
    for (const d of resolved) {
      const diff = d.predictedProb - (d.actualOutcome as number);
      bsSum += diff * diff;
    }
    brierScore = bsSum / resolvedCount;
  }

  // Directional calibration: fraction of correct calls among resolved.
  let calibration = 0;
  if (resolvedCount > 0) {
    let correctCalls = 0;
    for (const d of resolved) {
      const predictedYes = d.predictedProb >= 0.5;
      const actualYes = (d.actualOutcome as number) === 1;
      if (predictedYes === actualYes) {
        correctCalls += 1;
      }
    }
    calibration = correctCalls / resolvedCount;
  }

  // Realized edge: mean over resolved decisions.
  let realizedEdge = 0;
  if (resolvedCount > 0) {
    let sum = 0;
    for (const d of resolved) {
      sum += d.edgeRealized ?? 0;
    }
    realizedEdge = sum / resolvedCount;
  }

  // Expected edge: mean over decided decisions.
  let expectedEdge = 0;
  if (decidedCount > 0) {
    let sum = 0;
    for (const d of decided) {
      sum += d.edgeExpected;
    }
    expectedEdge = sum / decidedCount;
  }

  // Exposure summary: across decided decisions.
  let totalExposure = 0;
  for (const d of decided) {
    totalExposure += typeof d.exposureAtDecision === "bigint"
      ? Number(d.exposureAtDecision)
      : d.exposureAtDecision;
  }
  const meanExposure = decidedCount > 0 ? totalExposure / decidedCount : 0;

  // Skip reason counts: bounded by the reason strings in the data.
  const skipReasonCounts: Record<string, number> = {};
  for (const d of skipped) {
    const reason = d.skipReason as string;
    skipReasonCounts[reason] = (skipReasonCounts[reason] ?? 0) + 1;
  }

  return {
    schemaVersion,
    generatedAt,
    totalDecisions,
    decidedCount,
    skippedCount,
    resolvedCount,
    unavailableCount,
    brierScore,
    calibration,
    realizedEdge,
    expectedEdge,
    exposureSummary: { totalExposure, meanExposure },
    skipReasonCounts,
    decisionsWithUnavailableOutcome: unavailableCount,
  };
}
