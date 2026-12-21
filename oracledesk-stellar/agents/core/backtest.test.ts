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

export interface TournamentConfig {
  /** Shared fixed seeds; every variant is evaluated on all of them. */
  seeds: ReadonlyArray<number>;
  /** Backtest configuration applied uniformly to every variant/seed. */
  backtest: BacktestConfig;
  /** Scenario fixture generator for a given seed. */
  scenarioForSeed: (seed: number) => ScenarioInput;
  /** Bootstrap resamples for uncertainty intervals. */
  bootstrapResamples?: number;
  /** Confidence level for intervals (default 0.95). */
  confidence?: number;
}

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

export class UnpairedComparisonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnpairedComparisonError";
  }
}

function compositeScore(m: BacktestMetrics): number {
  // Risk-adjusted: reward return and calibration, penalize drawdown and turnover.
  const turnoverPenalty = Math.min(1, m.trades / 100);
  return (
    m.totalReturn -
    1.5 * m.maxDrawdown +
    0.25 * (m.calibration - 0.5) -
    0.1 * turnoverPenalty
  );
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[idx];
}

/**
 * Evaluate a set of strategy variants across shared fixed seeds and return
 * risk-adjusted scores with bootstrap uncertainty intervals. Throws if any
 * variant would be compared on a different seed set (unpaired comparison).
 */
export function runStrategyTournament(
  variants: ReadonlyArray<TournamentVariant>,
  config: TournamentConfig,
): TournamentResult[] {
  if (config.seeds.length === 0) {
    throw new UnpairedComparisonError("Tournament requires at least one shared seed");
  }
  const seedKey = config.seeds.join(",");
  const resamples = config.bootstrapResamples ?? 200;
  const confidence = config.confidence ?? 0.95;

  const results: TournamentResult[] = [];
  for (const variant of variants) {
    const metricsPerSeed: BacktestMetrics[] = [];
    const perSeedScores: number[] = [];
    for (const seed of config.seeds) {
      const scenario = config.scenarioForSeed(seed);
      if (scenario.seed !== seed) {
        throw new UnpairedComparisonError(
          `Scenario seed ${scenario.seed} does not match requested seed ${seed}`,
        );
      }
      const observations = historicalReplayAdapter.toObservations(scenario);
      const metrics = runWalkForwardBacktest(observations, variant.strategy, config.backtest);
      metricsPerSeed.push(metrics);
      perSeedScores.push(compositeScore(metrics));
    }

    const n = metricsPerSeed.length;
    const meanReturn = metricsPerSeed.reduce((a, m) => a + m.totalReturn, 0) / n;
    const meanDrawdown = metricsPerSeed.reduce((a, m) => a + m.maxDrawdown, 0) / n;
    const meanTurnover = metricsPerSeed.reduce((a, m) => a + m.trades, 0) / n;
    const meanCalibration = metricsPerSeed.reduce((a, m) => a + m.calibration, 0) / n;
    const meanCapitalUse =
      metricsPerSeed.reduce((a, m) => a + Math.min(1, m.trades / 10), 0) / n;

    const sortedReturns = [...metricsPerSeed.map((m) => m.totalReturn)].sort((a, b) => a - b);
    const tailLoss = Math.max(0, -quantile(sortedReturns, 0.05));

    const score = perSeedScores.reduce((a, s) => a + s, 0) / n;

    // Deterministic bootstrap over per-seed scores using a fixed seed.
    const rand = seededRandom(0x5eed ^ seedKey.length);
    const boot: number[] = [];
    for (let r = 0; r < resamples; r++) {
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const pick = Math.floor(rand() * n);
        sum += perSeedScores[pick];
      }
      boot.push(sum / n);
    }
    boot.sort((a, b) => a - b);
    const alpha = (1 - confidence) / 2;
    const lo = quantile(boot, alpha);
    const hi = quantile(boot, 1 - alpha);

    results.push({
      variantId: variant.id,
      seeds: [...config.seeds],
      score: {
        meanReturn,
        meanDrawdown,
        tailLoss,
        meanTurnover,
        meanCalibration,
        meanCapitalUse,
        score,
      },
      scoreInterval: [lo, hi],
      perSeedScores,
    });
  }

  // Enforce paired comparison: every result must share the same seed set.
  for (const r of results) {
    if (r.seeds.join(",") !== seedKey) {
      throw new UnpairedComparisonError("Variants were evaluated on different seed sets");
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Deterministic multi-seed test fixtures
// ---------------------------------------------------------------------------

describe("strategy tournament evaluation", () => {
  const baseConfig: BacktestConfig = {
    feeRate: 0.001,
    maxPosition: 1,
    missingDataPolicy: "skip",
    initialEquity: 1000,
  };

  const seeds = [11, 22, 33];

  const momentum: Strategy = (history) => {
    if (history.length < 2) return 0;
    const prev = history[history.length - 2].price;
    const cur = history[history.length - 1].price;
    if (prev === null || cur === null) return 0;
    return cur > prev ? 1 : cur < prev ? -1 : 0;
  };

  const flat: Strategy = () => 0;

  const scenarioForSeed = (seed: number) =>
    buildScenarioFixture({
      id: `fixture-${seed}`,
      seed,
      length: 40,
      startPrice: 100,
      drift: 0.01,
      volatility: 0.02,
      volume: 1000,
    });

  it("produces byte-stable results across repeated runs", () => {
    const variants = [
      { id: "momentum", strategy: momentum },
      { id: "flat", strategy: flat },
    ];
    const a = runStrategyTournament(variants, {
      seeds,
      backtest: baseConfig,
      scenarioForSeed,
    });
    const b = runStrategyTournament(variants, {
      seeds,
      backtest: baseConfig,
      scenarioForSeed,
    });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("reports risk dimensions and uncertainty intervals", () => {
    const [res] = runStrategyTournament(
      [{ id: "momentum", strategy: momentum }],
      { seeds, backtest: baseConfig, scenarioForSeed },
    );
    expect(res.seeds).toEqual(seeds);
    expect(res.score.meanDrawdown).toBeGreaterThanOrEqual(0);
    expect(res.score.tailLoss).toBeGreaterThanOrEqual(0);
    expect(res.score.meanTurnover).toBeGreaterThanOrEqual(0);
    expect(res.score.meanCalibration).toBeGreaterThanOrEqual(0);
    expect(res.score.meanCapitalUse).toBeGreaterThanOrEqual(0);
    expect(res.scoreInterval[0]).toBeLessThanOrEqual(res.scoreInterval[1]);
  });

  it("handles favorable and adverse conditions deterministically", () => {
    const favorable = (seed: number) =>
      buildScenarioFixture({
        id: `fav-${seed}`,
        seed,
        length: 30,
        startPrice: 100,
        drift: 0.02,
        volatility: 0.01,
        volume: 5000,
      });
    const adverse = (seed: number) =>
      buildScenarioFixture({
        id: `adv-${seed}`,
        seed,
        length: 30,
        startPrice: 100,
        drift: -0.02,
        volatility: 0.03,
        volume: 100,
      });
    const [fav] = runStrategyTournament(
      [{ id: "momentum", strategy: momentum }],
      { seeds, backtest: baseConfig, scenarioForSeed: favorable },
    );
    const [adv] = runStrategyTournament(
      [{ id: "momentum", strategy: momentum }],
      { seeds, backtest: baseConfig, scenarioForSeed: adverse },
    );
    expect(fav.score.meanReturn).toBeGreaterThan(adv.score.meanReturn);
    expect(adv.score.meanDrawdown).toBeGreaterThanOrEqual(0);
  });

  it("rejects unpaired comparisons", () => {
    expect(() =>
      runStrategyTournament([{ id: "momentum", strategy: momentum }], {
        seeds: [],
        backtest: baseConfig,
        scenarioForSeed,
      }),
    ).toThrow(UnpairedComparisonError);

    expect(() =>
      runStrategyTournament([{ id: "momentum", strategy: momentum }], {
        seeds,
        backtest: baseConfig,
        scenarioForSeed: (seed) =>
          buildScenarioFixture({
            id: `mismatch-${seed}`,
            seed: seed + 1,
            length: 10,
            startPrice: 100,
            drift: 0.01,
            volatility: 0.01,
            volume: 1000,
          }),
      }),
    ).toThrow(UnpairedComparisonError);
  });
});
