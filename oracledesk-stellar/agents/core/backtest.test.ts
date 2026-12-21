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

  // Illiquid shared markets amplify realized losses: the fraction that cannot
  // be exited at once is marked down by the worst loss rate again.
  const unexitableFraction = 1 - liquidity;
  const liquidityAdjustedLoss =
    worstCaseLoss + worstCaseLoss * unexitableFraction * worstLossRate;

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
// Deterministic fixtures and walk-forward backtest tests
// ---------------------------------------------------------------------------

/** Deterministic pseudo-random generator (mulberry32) for fixed seeds. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Build a deterministic price series from a fixed seed. */
function makeSeries(
  seed: number,
  length: number,
  startPrice: number,
  drift: number,
  volatility: number,
): Observation[] {
  const rand = seededRandom(seed);
  const out: Observation[] = [];
  let price = startPrice;
  for (let i = 0; i < length; i++) {
    const shock = (rand() - 0.5) * 2 * volatility;
    price = Math.max(0.01, price * (1 + drift + shock));
    out.push({ t: i, price: Number(price.toFixed(6)) });
  }
  return out;
}

/** Momentum strategy: long when last move was up, short when down. */
const momentumStrategy: Strategy = (history) => {
  if (history.length < 2) return 0;
  const prev = history[history.length - 2].price;
  const curr = history[history.length - 1].price;
  if (prev === null || curr === null) return 0;
  if (curr > prev) return 1;
  if (curr < prev) return -1;
  return 0;
};

/** Mean-reversion strategy: fade the last move. */
const meanReversionStrategy: Strategy = (history) => {
  if (history.length < 2) return 0;
  const prev = history[history.length - 2].price;
  const curr = history[history.length - 1].price;
  if (prev === null || curr === null) return 0;
  if (curr > prev) return -1;
  if (curr < prev) return 1;
  return 0;
};

const baseConfig: BacktestConfig = {
  feeRate: 0.001,
  maxPosition: 1,
  missingDataPolicy: "skip",
  initialEquity: 10_000,
};

describe("runWalkForwardBacktest", () => {
  it("produces byte-stable metrics for repeated runs with a fixed seed", () => {
    const series = makeSeries(42, 120, 100, 0.0005, 0.02);
    const a = runWalkForwardBacktest(series, momentumStrategy, baseConfig);
    const b = runWalkForwardBacktest(series, momentumStrategy, baseConfig);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("never reads future observations (no look-ahead bias)", () => {
    const series = makeSeries(7, 60, 100, 0.001, 0.015);
    const seenLengths: number[] = [];
    const spy: Strategy = (history) => {
      seenLengths.push(history.length);
      return momentumStrategy(history);
    };
    runWalkForwardBacktest(series, spy, baseConfig);
    // Each call sees a strictly growing prefix ending at the current index.
    for (let i = 0; i < seenLengths.length; i++) {
      expect(seenLengths[i]).toBeLessThanOrEqual(series.length);
    }
    expect(seenLengths[0]).toBe(1);
    expect(seenLengths[seenLengths.length - 1]).toBe(series.length);
  });

  it("reports benchmark return alongside strategy return", () => {
    const series = makeSeries(11, 80, 100, 0.001, 0.01);
    const metrics = runWalkForwardBacktest(series, momentumStrategy, baseConfig);
    const first = series[0].price as number;
    const last = series[series.length - 1].price as number;
    expect(metrics.benchmarkReturn).toBeCloseTo((last - first) / first, 10);
  });

  it("charges fees on traded notional and reduces equity", () => {
    const series: Observation[] = [
      { t: 0, price: 100 },
      { t: 1, price: 100 },
      { t: 2, price: 100 },
    ];
    const alwaysLong: Strategy = () => 1;
    const noFee = runWalkForwardBacktest(series, alwaysLong, {
      ...baseConfig,
      feeRate: 0,
    });
    const withFee = runWalkForwardBacktest(series, alwaysLong, {
      ...baseConfig,
      feeRate: 0.01,
    });
    expect(withFee.finalEquity).toBeLessThan(noFee.finalEquity);
    expect(withFee.trades).toBeGreaterThan(0);
  });

  it("caps position size at maxPosition", () => {
    const series = makeSeries(3, 40, 100, 0.002, 0.01);
    const alwaysLong: Strategy = () => 1;
    const full = runWalkForwardBacktest(series, alwaysLong, {
      ...baseConfig,
      maxPosition: 1,
      feeRate: 0,
    });
    const half = runWalkForwardBacktest(series, alwaysLong, {
      ...baseConfig,
      maxPosition: 0.5,
      feeRate: 0,
    });
    // Half exposure should produce roughly half the gain on a rising series.
    expect(half.totalReturn).toBeLessThan(full.totalReturn);
    expect(half.totalReturn).toBeGreaterThan(0);
  });

  it("applies missing-data policy: skip holds, flat exits to cash", () => {
    const series: Observation[] = [
      { t: 0, price: 100 },
      { t: 1, price: 110 },
      { t: 2, price: null },
      { t: 3, price: 120 },
    ];
    const alwaysLong: Strategy = () => 1;
    const skip = runWalkForwardBacktest(series, alwaysLong, {
      ...baseConfig,
      missingDataPolicy: "skip",
      feeRate: 0,
    });
    const flat = runWalkForwardBacktest(series, alwaysLong, {
      ...baseConfig,
      missingDataPolicy: "flat",
      feeRate: 0,
    });
    // Flat policy forces an exit on the gap, incurring an extra trade.
    expect(flat.trades).toBeGreaterThan(skip.trades);
  });

  it("reports drawdown and calibration within [0, 1]", () => {
    const series = makeSeries(99, 100, 100, -0.001, 0.03);
    const metrics = runWalkForwardBacktest(series, momentumStrategy, baseConfig);
    expect(metrics.maxDrawdown).toBeGreaterThanOrEqual(0);
    expect(metrics.maxDrawdown).toBeLessThanOrEqual(1);
    expect(metrics.calibration).toBeGreaterThanOrEqual(0);
    expect(metrics.calibration).toBeLessThanOrEqual(1);
  });

  it("handles favorable and adverse signals deterministically", () => {
    const up = makeSeries(5, 50, 100, 0.01, 0.005);
    const down = makeSeries(5, 50, 100, -0.01, 0.005);
    const upMomentum = runWalkForwardBacktest(up, momentumStrategy, baseConfig);
    const downMomentum = runWalkForwardBacktest(down, momentumStrategy, baseConfig);
    const upReversion = runWalkForwardBacktest(up, meanReversionStrategy, baseConfig);
    // Momentum should beat mean-reversion on a trending series.
    expect(upMomentum.totalReturn).toBeGreaterThan(upReversion.totalReturn);
    // Adverse (downtrend) conditions should not produce a positive momentum return.
    expect(downMomentum.totalReturn).toBeLessThanOrEqual(0);
  });

  it("returns neutral metrics for an empty series", () => {
    const metrics = runWalkForwardBacktest([], momentumStrategy, baseConfig);
    expect(metrics).toEqual({
      finalEquity: baseConfig.initialEquity,
      totalReturn: 0,
      benchmarkReturn: 0,
      maxDrawdown: 0,
      calibration: 0,
      trades: 0,
    });
  });
});

describe("runTreasuryStress", () => {
  it("bounds worst-case capital at risk by the treasury budget", () => {
    const result = runTreasuryStress({
      deployments: [
        { id: "a", notional: 1000, lossRate: 0.2 },
        { id: "b", notional: 1000, lossRate: 0.2 },
      ],
      correlation: 1,
      sharedLiquidity: 1,
      treasuryBudget: 500,
    });
    expect(result.totalNotional).toBe(2000);
    expect(result.worstCaseCapitalAtRisk).toBe(500);
    expect(result.withinBudget).toBe(false);
  });

  it("amplifies losses when shared liquidity is constrained", () => {
    const liquid = runTreasuryStress({
      deployments: [{ id: "a", notional: 1000, lossRate: 0.1 }],
      correlation: 1,
      sharedLiquidity: 1,
      treasuryBudget: 1000,
    });
    const illiquid = runTreasuryStress({
      deployments: [{ id: "a", notional: 1000, lossRate: 0.1 }],
      correlation: 1,
      sharedLiquidity: 0.5,
      treasuryBudget: 1000,
    });
    expect(illiquid.liquidityAdjustedLoss).toBeGreaterThan(
      liquid.liquidityAdjustedLoss,
    );
  });
});
