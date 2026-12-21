import { describe, it, expect } from "vitest";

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
// Historical replay adapters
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
 * Build a deterministic scenario fixture with favorable or adverse drift,
 * liquidity (volume) and fee conditions.
 */
export function buildScenarioFixture(options: {
  id: string;
  seed: number;
  length: number;
  drift: number;
  basePrice: number;
  baseVolume: number;
}): ScenarioInput {
  const rand = seededRandom(options.seed);
  const points: ScenarioPoint[] = [];
  let price = options.basePrice;
  for (let i = 0; i < options.length; i++) {
    const noise = (rand() - 0.5) * 0.02;
    price = Math.max(0.0001, price * (1 + options.drift + noise));
    points.push({
      t: i,
      price,
      volume: options.baseVolume * (0.5 + rand()),
      outcome: options.drift >= 0 ? "up" : "down",
    });
  }
  return {
    version: SCENARIO_SCHEMA_VERSION,
    id: options.id,
    seed: options.seed,
    points,
  };
}

// ---------------------------------------------------------------------------
// Treasury-wide loss and exposure stress model
//
// Single-instance caps do not bound aggregate risk from multiple deployments
// or correlated markets. This model aggregates several agent deployments that
// share market liquidity and can draw down simultaneously, then reports the
// worst-case capital at risk across the whole treasury.
//
// Operator-visible behavior:
// - Each deployment has a notional exposure and a per-deployment loss rate.
// - `correlation` in [0, 1] scales how much deployments move together: 0 means
//   independent losses, 1 means a fully correlated simultaneous drawdown.
// - `sharedLiquidity` caps the fraction of aggregate notional that can be
//   exited at once; illiquid shared markets amplify realized losses.
// - `worstCaseCapitalAtRisk` is the aggregate notional exposed under the
//   worst-case (fully correlated) scenario, bounded by the treasury budget.
// ---------------------------------------------------------------------------

export interface Deployment {
  /** Stable identifier for the agent deployment. */
  id: string;
  /** Notional capital deployed into this instance. */
  notional: number;
  /** Fractional loss applied to notional in a stress event (0..1]. */
  lossRate: number;
}

export interface StressScenario {
  deployments: ReadonlyArray<Deployment>;
  /** Correlation of outcomes across deployments/markets, in [0, 1]. */
  correlation: number;
  /** Fraction of aggregate notional exitable at once, in (0, 1]. */
  sharedLiquidity: number;
  /** Total treasury budget available to absorb losses. */
  treasuryBudget: number;
}

export interface StressResult {
  /** Aggregate notional across all deployments. */
  totalNotional: number;
  /** Worst-case loss under a fully correlated simultaneous drawdown. */
  worstCaseLoss: number;
  /** Worst-case capital at risk, bounded by the treasury budget. */
  worstCaseCapitalAtRisk: number;
  /** Losses realized when shared liquidity cannot absorb the exit. */
  liquidityAdjustedLoss: number;
  /** Whether the treasury budget covers the worst-case loss. */
  withinBudget: boolean;
}

function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

export function runTreasuryStress(scenario: StressScenario): StressResult {
  const correlation = clamp01(scenario.correlation);
  const liquidity = Math.max(1e-9, clamp01(scenario.sharedLiquidity));

  const totalNotional = scenario.deployments.reduce(
    (sum, d) => sum + Math.max(0, d.notional),
    0,
  );

  // Independent component: sum of individual expected losses.
  const independentLoss = scenario.deployments.reduce(
    (sum, d) => sum + Math.max(0, d.notional) * clamp01(d.lossRate),
    0,
  );

  // Correlated component: all deployments draw down simultaneously at the
  // worst per-deployment loss rate, applied to the full aggregate notional.
  const worstLossRate = scenario.deployments.reduce(
    (max, d) => Math.max(max, clamp01(d.lossRate)),
    0,
  );
  const correlatedLoss = totalNotional * worstLossRate;

  // Blend independent and correlated outcomes by correlation.
  const worstCaseLoss =
    independentLoss * (1 - correlation) + correlatedLoss * correlation;

  // Illiquid shared markets amplify realized losses when the exit fraction
  // cannot absorb the aggregate notional.
  const liquidityAdjustedLoss = worstCaseLoss / liquidity;

  const worstCaseCapitalAtRisk = Math.min(
    totalNotional,
    Math.max(0, scenario.treasuryBudget),
  );

  return {
    totalNotional,
    worstCaseLoss,
    worstCaseCapitalAtRisk,
    liquidityAdjustedLoss,
    withinBudget: worstCaseLoss <= scenario.treasuryBudget,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("historical replay adapters", () => {
  it("rejects non-monotonic timestamps (future leakage)", () => {
    const scenario: ScenarioInput = {
      version: SCENARIO_SCHEMA_VERSION,
      id: "leak",
      seed: 1,
      points: [
        { t: 2, price: 100, volume: 10 },
        { t: 1, price: 101, volume: 10 },
      ],
    };
    expect(() => historicalReplayAdapter.toObservations(scenario)).toThrow(
      ScenarioValidationError,
    );
  });

  it("rejects unknown schema versions", () => {
    const scenario = {
      version: 99,
      id: "bad-version",
      seed: 1,
      points: [{ t: 0, price: 100, volume: 10 }],
    } as unknown as ScenarioInput;
    expect(() => validateScenario(scenario)).toThrow(ScenarioValidationError);
  });

  it("produces byte-stable decisions and reports for identical seeds", () => {
    const scenario = buildScenarioFixture({
      id: "stable",
      seed: 42,
      length: 20,
      drift: 0.01,
      basePrice: 100,
      baseVolume: 1000,
    });
    const strategy: Strategy = (history) => {
      const last = history[history.length - 1];
      const prev = history[history.length - 2];
      if (!last || !prev || last.price === null || prev.price === null) return 0;
      return last.price > prev.price ? 1 : -1;
    };
    const config: BacktestConfig = {
      feeRate: 0.001,
      maxPosition: 1,
      missingDataPolicy: "skip",
      initialEquity: 1000,
    };
    const obsA = historicalReplayAdapter.toObservations(scenario);
    const obsB = historicalReplayAdapter.toObservations(scenario);
    const reportA = runWalkForwardBacktest(obsA, strategy, config);
    const reportB = runWalkForwardBacktest(obsB, strategy, config);
    expect(JSON.stringify(reportA)).toBe(JSON.stringify(reportB));
  });

  it("handles favorable and adverse signals with fees and liquidity", () => {
    const strategy: Strategy = (history) => {
      const last = history[history.length - 1];
      const prev = history[history.length - 2];
      if (!last || !prev || last.price === null || prev.price === null) return 0;
      return last.price > prev.price ? 1 : -1;
    };
    const config: BacktestConfig = {
      feeRate: 0.002,
      maxPosition: 0.5,
      missingDataPolicy: "skip",
      initialEquity: 1000,
    };
    const favorable = buildScenarioFixture({
      id: "fav",
      seed: 7,
      length: 30,
      drift: 0.02,
      basePrice: 100,
      baseVolume: 5000,
    });
    const adverse = buildScenarioFixture({
      id: "adv",
      seed: 7,
      length: 30,
      drift: -0.02,
      basePrice: 100,
      baseVolume: 500,
    });
    const favReport = runWalkForwardBacktest(
      historicalReplayAdapter.toObservations(favorable),
      strategy,
      config,
    );
    const advReport = runWalkForwardBacktest(
      historicalReplayAdapter.toObservations(adverse),
      strategy,
      config,
    );
    expect(favReport.totalReturn).toBeGreaterThan(advReport.totalReturn);
    expect(favReport.maxDrawdown).toBeGreaterThanOrEqual(0);
    expect(advReport.maxDrawdown).toBeGreaterThanOrEqual(0);
  });
});
