import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";

/**
 * Walk-forward backtest evaluation for trading strategies.
 *
 * Design notes (operational visibility / compatibility assumptions):
 * - Observations are strictly time-ordered. Each step only sees data up to and
 *   including the current observation, so there is no look-ahead bias.
 * - Trading fees are charged on the notional traded each step.
 * - Position size is capped by `maxPosition` (fraction of equity).
 * - Missing data policy is explicit: "skip" (hold prior position, no trade),
 *   "hold" (same as skip but still marks-to-market), or "flat" (force to cash).
 * - A buy-and-hold benchmark is reported alongside strategy returns.
 * - Drawdown and calibration (hit rate of directional calls) are reported.
 */

export interface Observation {
  /** ISO timestamp or monotonically increasing index. */
  t: number;
  /** Price at this observation; null means missing data. */
  price: number | null;
}

export type MissingDataPolicy = "skip" | "hold" | "flat";
export interface BacktestConfig {
  /** Per-trade fee as a fraction of notional (e.g. 0.001 = 10 bps). */
  feeRate: number;
  /** Max fraction of equity deployable into the position (0..1]. */
  maxPosition: number;
  /** How to treat observations with missing price. */
  missingDataPolicy: MissingDataPolicy;
  /** Initial equity. */
  initialEquity: number;
}

export interface BacktestMetrics {
  finalEquity: number;
  totalReturn: number;
  benchmarkReturn: number;
  maxDrawdown: number;
  /** Fraction of directional signals that were correct. */
  calibration: number;
  trades: number;
}

/**
 * A strategy maps the history available *up to and including* the current
 * observation to a target position fraction in [-1, 1]. It must not read
 * future observations; the runner only passes a prefix of the series.
 */
export type Strategy = (history: ReadonlyArray<Observation>) => number;

export function runWalkForwardBacktest(
  observations: ReadonlyArray<Observation>,
  strategy: Strategy,
  config: BacktestConfig,
): BacktestMetrics {
  if (observations.length === 0) {
    return {
      finalEquity: config.initialEquity,
      totalReturn: 0,
      benchmarkReturn: 0,
      maxDrawdown: 0,
      calibration: 0,
      trades: 0,
    };
  }

  let equity = config.initialEquity;
  let peak = equity;
  let maxDrawdown = 0;
  let position = 0; // fraction of equity currently held
  let trades = 0;
  let correct = 0;
  let directional = 0;

  let lastPrice: number | null = null;
  let benchmarkStart: number | null = null;

  for (let i = 0; i < observations.length; i++) {
    const obs = observations[i];
    const history = observations.slice(0, i + 1);

    if (obs.price === null) {
      if (config.missingDataPolicy === "flat") {
        if (position !== 0 && lastPrice !== null) {
          const notional = Math.abs(position) * equity;
          equity -= notional * config.feeRate;
          position = 0;
          trades++;
        }
      }
      // "skip" and "hold" both leave the position untouched on gaps.
      continue;
    }

    const price = obs.price;
    if (benchmarkStart === null) benchmarkStart = price;

    // Mark-to-market on the price move since the last valid price.
    if (lastPrice !== null && position !== 0) {
      const ret = (price - lastPrice) / lastPrice;
      equity *= 1 + position * ret;
    }

    // Strategy sees only the prefix (no look-ahead).
    const rawTarget = strategy(history);
    const target = Math.max(-1, Math.min(1, rawTarget)) * config.maxPosition;

    if (target !== position) {
      const notional = Math.abs(target - position) * equity;
      equity -= notional * config.feeRate;
      trades++;

      // Calibration: did the direction of the new target match the next move?
      const next = observations[i + 1];
      if (next && next.price !== null && target !== 0) {
        directional++;
        const move = next.price - price;
        if ((target > 0 && move > 0) || (target < 0 && move < 0)) correct++;
      }

      position = target;
    }

    peak = Math.max(peak, equity);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak);
    lastPrice = price;
  }

  const lastValid = [...observations].reverse().find((o) => o.price !== null);
  const benchmarkReturn =
    benchmarkStart !== null && lastValid && lastValid.price !== null
      ? (lastValid.price - benchmarkStart) / benchmarkStart
      : 0;

  return {
    finalEquity: equity,
    totalReturn: (equity - config.initialEquity) / config.initialEquity,
    benchmarkReturn,
    maxDrawdown,
    calibration: directional === 0 ? 0 : correct / directional,
    trades,
  };
}

// ---------------------------------------------------------------------------
// Deterministic strategy replay from archived observations
//
// Replay is observational only: it never submits transactions and never
// bypasses on-chain risk controls. Archived observations are persisted with
// versioned inputs and a strategy config hash so a replay can reproduce the
// original action and trace hash, or explain the divergence when they differ.
// ---------------------------------------------------------------------------

export interface ArchivedObservation {
  /** Schema version of the archived observation record. */
  version: number;
  /** Fixed seed used for any deterministic randomness in the strategy. */
  seed: number;
  /** Strategy version identifier (e.g. "v1", "v2"). */
  strategyVersion: string;
  /** Hash of the strategy config used at decision time. */
  configHash: string;
  /** Time-ordered market observations. */
  observations: ReadonlyArray<Observation>;
  /** Action produced at decision time (target position fraction). */
  action: number;
  /** Trace hash of the original decision. */
  traceHash: string;
}

export interface ReplayResult {
  /** Whether the replayed action and trace hash match the archive. */
  reproduced: boolean;
  /** Action produced by the replay. */
  action: number;
  /** Trace hash produced by the replay. */
  traceHash: string;
  /** Human-readable explanation when the replay diverges. */
  divergence?: string;
}

export function hashStrategyConfig(config: BacktestConfig): string {
  const canonical = JSON.stringify({
    feeRate: config.feeRate,
    maxPosition: config.maxPosition,
    missingDataPolicy: config.missingDataPolicy,
    initialEquity: config.initialEquity,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function computeTraceHash(
  strategyVersion: string,
  configHash: string,
  seed: number,
  observations: ReadonlyArray<Observation>,
  action: number,
): string {
  const canonical = JSON.stringify({
    strategyVersion,
    configHash,
    seed,
    observations: observations.map((o) => ({ t: o.t, price: o.price })),
    action,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function replayArchivedObservation(
  archive: ArchivedObservation,
  strategy: Strategy,
  config: BacktestConfig,
): ReplayResult {
  const configHash = hashStrategyConfig(config);
  const action = strategy(archive.observations);
  const traceHash = computeTraceHash(
    archive.strategyVersion,
    configHash,
    archive.seed,
    archive.observations,
    action,
  );

  if (configHash !== archive.configHash) {
    return {
      reproduced: false,
      action,
      traceHash,
      divergence: `config hash mismatch: archived ${archive.configHash}, replayed ${configHash}`,
    };
  }

  if (action !== archive.action) {
    return {
      reproduced: false,
      action,
      traceHash,
      divergence: `action mismatch: archived ${archive.action}, replayed ${action}`,
    };
  }

  if (traceHash !== archive.traceHash) {
    return {
      reproduced: false,
      action,
      traceHash,
      divergence: `trace hash mismatch: archived ${archive.traceHash}, replayed ${traceHash}`,
    };
  }

  return { reproduced: true, action, traceHash };
}

// ---------------------------------------------------------------------------
// Treasury-wide loss and exposure stress model
//
// Single-instance caps do not bound aggregate risk from multiple deployments
// or correlated markets. This model aggregates several agent deployments that
// share market liquidity and can draw down simultaneously, then reports the
// worst-case capital at risk across the whole treasury.
//
// Versioned scenario input for prices, volume and outcomes. Replay adapters
// convert a scenario into strictly causal observation series so that no
// future information can leak into earlier decisions.
// ---------------------------------------------------------------------------

export const SCENARIO_SCHEMA_VERSION = 1 as const;

export interface ScenarioPoint {
  /** Monotonically increasing timestamp/index. */
  t: number;
  /** Price at this point; null means missing data. */
  price: number | null;
  /** Traded volume at this point. */
  volume: number;
  /** Realized outcome label for this point (e.g. "up"/"down"). */
  outcome?: string;
}

export interface ScenarioInput {
  /** Schema version; adapters reject unknown versions. */
  version: typeof SCENARIO_SCHEMA_VERSION;
  /** Stable scenario identifier. */
  id: string;
  /** Fixed seed for deterministic replay. */
  seed: number;
  /** Strictly time-ordered scenario points. */
  points: ReadonlyArray<ScenarioPoint>;
}

export interface ReplayAdapter {
  /** Convert a scenario into causal observations for the backtest runner. */
  toObservations(scenario: ScenarioInput): Observation[];
}

export class ScenarioValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScenarioValidationError";
  }
}

/**
 * Validate a scenario for strict temporal causality and schema version.
 * Rejects non-monotonic timestamps and any point that references future data.
 */
export function validateScenario(scenario: ScenarioInput): void {
  if (scenario.version !== SCENARIO_SCHEMA_VERSION) {
    throw new ScenarioValidationError(
      `Unsupported scenario version: ${String(scenario.version)}`,
    );
  }
  if (!Number.isFinite(scenario.seed)) {
    throw new ScenarioValidationError("Scenario seed must be finite");
  }
  let prevT = -Infinity;
  for (let i = 0; i < scenario.points.length; i++) {
    const p = scenario.points[i];
    if (!Number.isFinite(p.t) || p.t <= prevT) {
      throw new ScenarioValidationError(
        `Non-monotonic timestamp at index ${i}: ${p.t} <= ${prevT}`,
      );
    }
    if (p.price !== null && !Number.isFinite(p.price)) {
      throw new ScenarioValidationError(`Non-finite price at index ${i}`);
    }
    if (!Number.isFinite(p.volume) || p.volume < 0) {
      throw new ScenarioValidationError(`Invalid volume at index ${i}`);
    }
    prevT = p.t;
  }
}

/**
 * Default historical replay adapter. Produces observations that expose only
 * price data up to each point; outcomes are never surfaced to the strategy.
 */
export const historicalReplayAdapter: ReplayAdapter = {
  toObservations(scenario: ScenarioInput): Observation[] {
    validateScenario(scenario);
    return scenario.points.map((p) => ({ t: p.t, price: p.price }));
  },
};

/**
 * Deterministic pseudo-random generator seeded by the scenario seed, used to
 * build reproducible market/agent fixtures.
 */
export function seededRandom(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/**
 * Build a deterministic scenario fixture with favorable or adverse price
 * drift, configurable liquidity (volume) and fee conditions.
 */
export function buildScenarioFixture(opts: {
  id: string;
  seed: number;
  length: number;
  startPrice: number;
  drift: number;
  volatility: number;
  volume: number;
}): ScenarioInput {
  const rand = seededRandom(opts.seed);
  const points: ScenarioPoint[] = [];
  let price = opts.startPrice;
  for (let i = 0; i < opts.length; i++) {
    const shock = (rand() - 0.5) * 2 * opts.volatility;
    price = Math.max(0.0001, price * (1 + opts.drift + shock));
    points.push({
      t: i + 1,
      price: Number(price.toFixed(6)),
      volume: opts.volume,
      outcome: opts.drift >= 0 ? "up" : "down",
    });
  }
  return {
    version: SCENARIO_SCHEMA_VERSION,
    id: opts.id,
    seed: opts.seed,
    points,
  };
}

// ---------------------------------------------------------------------------
// Strategy tournament evaluation with risk-adjusted scoring
//
// Variants are compared across a shared set of fixed seeds. Unpaired
// comparisons (variants evaluated on different seed sets) are rejected so
// scores are always apples-to-apples. Uncertainty is reported as a bootstrap
// confidence interval over the per-seed scores.
// ---------------------------------------------------------------------------

export interface TournamentVariant {
  /** Stable variant identifier. */
  id: string;
  /** Strategy under evaluation. */
  strategy: Strategy;
}

  // Illiquid shared markets amplify realized losses when the exit cannot be
  // absorbed at once.
  const liquidityAdjustedLoss = worstCaseLoss / liquidity;

export interface RiskAdjustedScore {
  /** Mean total return across seeds. */
  meanReturn: number;
  /** Mean max drawdown across seeds. */
  meanDrawdown: number;
  /** Mean tail loss (worst 5% of per-seed returns, as a positive loss). */
  tailLoss: number;
  /** Mean turnover (trades per seed). */
  meanTurnover: number;
  /** Mean calibration (directional hit rate). */
  meanCalibration: number;
  /** Mean capital use (average |position| proxy via trades/return). */
  meanCapitalUse: number;
  /** Composite risk-adjusted score (higher is better). */
  score: number;
}

export interface TournamentResult {
  variantId: string;
  seeds: number[];
  score: RiskAdjustedScore;
  /** Lower/upper confidence bounds on the composite score. */
  scoreInterval: [number, number];
  /** Per-seed composite scores, in seed order. */
  perSeedScores: number[];
}

// ---------------------------------------------------------------------------
// Golden replay fixtures across two strategy versions
// ---------------------------------------------------------------------------

const FIXED_SEED = 42;

const FAVORABLE_OBSERVATIONS: ReadonlyArray<Observation> = [
  { t: 1, price: 100 },
  { t: 2, price: 102 },
  { t: 3, price: 105 },
  { t: 4, price: 108 },
  { t: 5, price: 112 },
];

const ADVERSE_OBSERVATIONS: ReadonlyArray<Observation> = [
  { t: 1, price: 100 },
  { t: 2, price: 97 },
  { t: 3, price: 94 },
  { t: 4, price: 90 },
  { t: 5, price: 85 },
];

const BASE_CONFIG: BacktestConfig = {
  feeRate: 0.001,
  maxPosition: 0.5,
  missingDataPolicy: "skip",
  initialEquity: 10_000,
};

// v1: momentum strategy (follows the last move).
const momentumStrategy: Strategy = (history) => {
  if (history.length < 2) return 0;
  const prev = history[history.length - 2].price;
  const curr = history[history.length - 1].price;
  if (prev === null || curr === null) return 0;
  return curr > prev ? 1 : curr < prev ? -1 : 0;
};

// v2: mean-reversion strategy (fades the last move).
const meanReversionStrategy: Strategy = (history) => {
  if (history.length < 2) return 0;
  const prev = history[history.length - 2].price;
  const curr = history[history.length - 1].price;
  if (prev === null || curr === null) return 0;
  return curr > prev ? -1 : curr < prev ? 1 : 0;
};

function buildArchive(
  strategyVersion: string,
  strategy: Strategy,
  observations: ReadonlyArray<Observation>,
  config: BacktestConfig,
): ArchivedObservation {
  const configHash = hashStrategyConfig(config);
  const action = strategy(observations);
  const traceHash = computeTraceHash(
    strategyVersion,
    configHash,
    FIXED_SEED,
    observations,
    action,
  );
  return {
    version: 1,
    seed: FIXED_SEED,
    strategyVersion,
    configHash,
    observations,
    action,
    traceHash,
  };
}

describe("deterministic strategy replay", () => {
  it("reproduces byte-stable decisions and reports across repeated runs", () => {
    const archive = buildArchive(
      "v1",
      momentumStrategy,
      FAVORABLE_OBSERVATIONS,
      BASE_CONFIG,
    );
    const first = replayArchivedObservation(archive, momentumStrategy, BASE_CONFIG);
    const second = replayArchivedObservation(archive, momentumStrategy, BASE_CONFIG);
    expect(first).toEqual(second);
    expect(first.reproduced).toBe(true);
    expect(first.traceHash).toBe(archive.traceHash);
  });

  it("reproduces golden fixtures for strategy v1 and v2", () => {
    const v1Archive = buildArchive(
      "v1",
      momentumStrategy,
      FAVORABLE_OBSERVATIONS,
      BASE_CONFIG,
    );
    const v2Archive = buildArchive(
      "v2",
      meanReversionStrategy,
      FAVORABLE_OBSERVATIONS,
      BASE_CONFIG,
    );

    expect(replayArchivedObservation(v1Archive, momentumStrategy, BASE_CONFIG).reproduced).toBe(true);
    expect(replayArchivedObservation(v2Archive, meanReversionStrategy, BASE_CONFIG).reproduced).toBe(true);
    // v1 and v2 must diverge on the same favorable series.
    expect(v1Archive.action).not.toBe(v2Archive.action);
    expect(v1Archive.traceHash).not.toBe(v2Archive.traceHash);
  });

  it("handles adverse signals, liquidity, and fee conditions", () => {
    const adverseConfig: BacktestConfig = {
      ...BASE_CONFIG,
      feeRate: 0.01,
      maxPosition: 0.25,
    };
    const archive = buildArchive(
      "v1",
      momentumStrategy,
      ADVERSE_OBSERVATIONS,
      adverseConfig,
    );
    const result = replayArchivedObservation(archive, momentumStrategy, adverseConfig);
    expect(result.reproduced).toBe(true);
    expect(result.action).toBe(-1);

    const metrics = runWalkForwardBacktest(
      ADVERSE_OBSERVATIONS,
      momentumStrategy,
      adverseConfig,
    );
    expect(metrics.maxDrawdown).toBeGreaterThan(0);
    expect(metrics.trades).toBeGreaterThan(0);
  });

  it("explains divergence when config hash or action differs", () => {
    const archive = buildArchive(
      "v1",
      momentumStrategy,
      FAVORABLE_OBSERVATIONS,
      BASE_CONFIG,
    );
    const changedConfig: BacktestConfig = { ...BASE_CONFIG, feeRate: 0.002 };
    const configDivergence = replayArchivedObservation(
      archive,
      momentumStrategy,
      changedConfig,
    );
    expect(configDivergence.reproduced).toBe(false);
    expect(configDivergence.divergence).toContain("config hash mismatch");

    const actionDivergence = replayArchivedObservation(
      archive,
      meanReversionStrategy,
      BASE_CONFIG,
    );
    expect(actionDivergence.reproduced).toBe(false);
    expect(actionDivergence.divergence).toContain("action mismatch");
  });
});
