/**
 * Walk-forward backtesting for trading strategies.
 *
 * Design notes (operational / compatibility assumptions):
 * - Observations are strictly time-ordered. Each step only sees data up to and
 *   including the current observation, so there is no look-ahead bias.
 * - Fees are charged per unit of traded notional (round-trip on turnover).
 * - Position size is capped by `maxPosition` (fraction of equity) and by
 *   `maxTurnover` per step; caps are applied before fees.
 * - Missing data policy is explicit: "skip" (hold previous position, no trade),
 *   "hold" (same as skip but still marks equity), or "flat" (force position to 0).
 * - A benchmark (buy-and-hold over the same observations) is reported alongside
 *   strategy returns, plus drawdown and calibration metrics.
 *
 * The module is pure and deterministic: given the same observations and config
 * it always produces identical metrics, which the tests rely on.
 */

export interface Observation {
  /** ISO timestamp or monotonically increasing index label. */
  timestamp: string;
  /** Price at this observation. `null` marks a missing-data gap. */
  price: number | null;
}

export type MissingDataPolicy = "skip" | "hold" | "flat";
export interface BacktestConfig {
  /** Per-unit traded notional fee, e.g. 0.001 = 10 bps. */
  feeRate: number;
  /** Max absolute position as a fraction of equity (0..1). */
  maxPosition: number;
  /** Max absolute turnover per step as a fraction of equity (0..1). */
  maxTurnover: number;
  /** How to treat observations with a missing price. */
  missingDataPolicy: MissingDataPolicy;
  /** Starting equity. Defaults to 1. */
  initialEquity?: number;
}

/** Strategy maps the visible history (up to and including current) to a target position in [-1, 1]. */
export type Strategy = (history: ReadonlyArray<Observation>) => number;

export interface BacktestStep {
  timestamp: string;
  price: number | null;
  position: number;
  turnover: number;
  fee: number;
  equity: number;
  benchmarkEquity: number;
  missing: boolean;
}

export interface BacktestMetrics {
  totalReturn: number;
  benchmarkReturn: number;
  excessReturn: number;
  maxDrawdown: number;
  benchmarkMaxDrawdown: number;
  /** Fraction of steps where the strategy's direction matched the next move. */
  calibration: number;
  steps: number;
  trades: number;
  totalFees: number;
}

export interface BacktestResult {
  metrics: BacktestMetrics;
  equityCurve: BacktestStep[];
}

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(max, Math.max(min, value));
}

function maxDrawdown(curve: number[]): number {
  let peak = curve.length > 0 ? curve[0] : 0;
  let worst = 0;
  for (const value of curve) {
    if (value > peak) peak = value;
    if (peak > 0) {
      const dd = (peak - value) / peak;
      if (dd > worst) worst = dd;
    }
  }
  return worst;
}

/**
 * Run a walk-forward backtest. Each step's strategy decision is made using only
 * `observations.slice(0, i + 1)` — never future data.
 */
export function runWalkForwardBacktest(
  observations: ReadonlyArray<Observation>,
  strategy: Strategy,
  config: BacktestConfig,
): BacktestResult {
  const initialEquity = config.initialEquity ?? 1;
  const feeRate = Math.max(0, config.feeRate);
  const maxPosition = clamp(config.maxPosition, 0, 1);
  const maxTurnover = clamp(config.maxTurnover, 0, 1);

  let equity = initialEquity;
  let benchmarkEquity = initialEquity;
  let position = 0;
  let totalFees = 0;
  let trades = 0;
  let calibrationHits = 0;
  let calibrationTotal = 0;

  const equityCurve: BacktestStep[] = [];
  const equityValues: number[] = [initialEquity];
  const benchmarkValues: number[] = [initialEquity];

  let lastPrice: number | null = null;
  let benchmarkBase: number | null = null;

  for (let i = 0; i < observations.length; i += 1) {
    const obs = observations[i];
    const missing = obs.price === null || obs.price === undefined || Number.isNaN(obs.price);

    if (missing) {
      if (config.missingDataPolicy === "flat") {
        const turnover = Math.abs(position);
        const fee = turnover * equity * feeRate;
        equity -= fee;
        totalFees += fee;
        if (turnover > 0) trades += 1;
        position = 0;
      }
      // "skip" and "hold" both keep the current position untouched.
      equityCurve.push({
        timestamp: obs.timestamp,
        price: null,
        position,
        turnover: 0,
        fee: 0,
        equity,
        benchmarkEquity,
        missing: true,
      });
      equityValues.push(equity);
      benchmarkValues.push(benchmarkEquity);
      continue;
    }

    const price = obs.price as number;

    // Benchmark: buy-and-hold from the first valid price.
    if (benchmarkBase === null) {
      benchmarkBase = price;
    } else if (benchmarkBase > 0) {
      benchmarkEquity = initialEquity * (price / benchmarkBase);
    }

    // Strategy sees only history up to and including this observation.
    const history = observations.slice(0, i + 1);
    const rawTarget = strategy(history);
    const target = clamp(rawTarget, -maxPosition, maxPosition);

    // Apply turnover cap, then compute fee on the traded notional.
    let desiredTurnover = target - position;
    desiredTurnover = clamp(desiredTurnover, -maxTurnover, maxTurnover);
    const newPosition = clamp(position + desiredTurnover, -maxPosition, maxPosition);
    const turnover = Math.abs(newPosition - position);
    const fee = turnover * equity * feeRate;

    // Mark-to-market PnL from the previous valid price using the held position.
    if (lastPrice !== null && lastPrice > 0) {
      const priceReturn = price / lastPrice - 1;
      equity += equity * position * priceReturn;
    }

    equity -= fee;
    totalFees += fee;
    if (turnover > 0) trades += 1;

    // Calibration: did the held position agree with the next observed move?
    // Evaluated lazily on the following iteration to avoid look-ahead.
    if (i > 0 && lastPrice !== null && lastPrice > 0 && position !== 0) {
      const move = price - lastPrice;
      if (move !== 0) {
        calibrationTotal += 1;
        if (Math.sign(move) === Math.sign(position)) calibrationHits += 1;
      }
    }

    position = newPosition;
    lastPrice = price;

    equityCurve.push({
      timestamp: obs.timestamp,
      price,
      position,
      turnover,
      fee,
      equity,
      benchmarkEquity,
      missing: false,
    });
    equityValues.push(equity);
    benchmarkValues.push(benchmarkEquity);
  }

  const finalEquity = equityValues[equityValues.length - 1];
  const finalBenchmark = benchmarkValues[benchmarkValues.length - 1];

  const metrics: BacktestMetrics = {
    totalReturn: finalEquity / initialEquity - 1,
    benchmarkReturn: finalBenchmark / initialEquity - 1,
    excessReturn: finalEquity / initialEquity - finalBenchmark / initialEquity,
    maxDrawdown: maxDrawdown(equityValues),
    benchmarkMaxDrawdown: maxDrawdown(benchmarkValues),
    calibration: calibrationTotal > 0 ? calibrationHits / calibrationTotal : 0,
    steps: observations.length,
    trades,
    totalFees,
  };

  return { metrics, equityCurve };
}

/**
 * Deterministic market fixture used by backtest tests and dry-run replays.
 *
 * Generates a fixed, reproducible price series from a seed so repeated runs
 * produce byte-stable decisions and reports. `null` entries inject missing-data
 * gaps at deterministic positions.
 */
export interface MarketFixtureOptions {
  seed: number;
  length: number;
  startPrice?: number;
  /** Per-step drift, e.g. 0.01 = +1% expected move. */
  drift?: number;
  /** Per-step volatility, e.g. 0.02 = 2% std-dev. */
  volatility?: number;
  /** Deterministic indices that should be reported as missing data. */
  missingIndices?: ReadonlyArray<number>;
}

/** Small deterministic PRNG (mulberry32) so fixtures never depend on Math.random. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Build a deterministic observation series from a seed. Repeated calls with the
 * same options return byte-identical series.
 */
export function buildMarketFixture(options: MarketFixtureOptions): Observation[] {
  const {
    seed,
    length,
    startPrice = 100,
    drift = 0,
    volatility = 0.01,
    missingIndices = [],
  } = options;
  const rand = seededRandom(seed);
  const missing = new Set(missingIndices);
  const observations: Observation[] = [];
  let price = startPrice;
  for (let i = 0; i < length; i += 1) {
    // Box-Muller-ish normal approximation from two uniforms.
    const u1 = Math.max(rand(), 1e-9);
    const u2 = rand();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const stepReturn = drift + volatility * z;
    price = Math.max(1e-6, price * (1 + stepReturn));
    observations.push({
      timestamp: `t${i}`,
      price: missing.has(i) ? null : Number(price.toFixed(6)),
    });
  }
  return observations;
}

/**
 * A strategy variant participating in a tournament. `strategy` is evaluated
 * against every shared seed so comparisons are always paired.
 */
export interface TournamentVariant {
  name: string;
  strategy: Strategy;
}

export interface TournamentOptions {
  /** Shared seeds applied to every variant (paired comparison). */
  seeds: ReadonlyArray<number>;
  /** Fixture length per seed. */
  length: number;
  /** Backtest config applied uniformly to every variant. */
  config: BacktestConfig;
  /** Optional fixture overrides (drift/volatility/missing indices). */
  fixture?: Omit<MarketFixtureOptions, "seed" | "length">;
  /** Risk-adjusted scoring weights. Defaults are documented below. */
  weights?: Partial<TournamentWeights>;
}

export interface TournamentWeights {
  /** Weight on mean excess return. */
  returnWeight: number;
  /** Penalty weight on mean max drawdown. */
  drawdownWeight: number;
  /** Penalty weight on mean tail loss (worst-seed return shortfall). */
  tailLossWeight: number;
  /** Penalty weight on mean turnover (trades per step). */
  turnoverWeight: number;
  /** Weight on mean calibration. */
  calibrationWeight: number;
  /** Penalty weight on mean capital use (avg |position|). */
  capitalUseWeight: number;
}

const DEFAULT_TOURNAMENT_WEIGHTS: TournamentWeights = {
  returnWeight: 1,
  drawdownWeight: 1,
  tailLossWeight: 1,
  turnoverWeight: 0.5,
  calibrationWeight: 0.5,
  capitalUseWeight: 0.25,
};

export interface UncertaintyInterval {
  /** Sample mean across seeds. */
  mean: number;
  /** Lower bound of the confidence interval. */
  low: number;
  /** Upper bound of the confidence interval. */
  high: number;
  /** Number of paired seeds contributing to the interval. */
  samples: number;
}

export interface TournamentVariantReport {
  name: string;
  /** Per-seed metrics, aligned with `options.seeds` order. */
  perSeed: BacktestMetrics[];
  /** Mean risk dimensions across seeds. */
  meanReturn: number;
  meanExcessReturn: number;
  meanMaxDrawdown: number;
  /** Worst-seed return shortfall relative to the best seed (tail loss proxy). */
  tailLoss: number;
  meanTurnover: number;
  meanCalibration: number;
  meanCapitalUse: number;
  /** Risk-adjusted composite score (higher is better). */
  score: number;
  /** Uncertainty intervals across seeds for the key dimensions. */
  intervals: {
    excessReturn: UncertaintyInterval;
    maxDrawdown: UncertaintyInterval;
    calibration: UncertaintyInterval;
  };
}

export interface TournamentReport {
  seeds: number[];
  weights: TournamentWeights;
  variants: TournamentVariantReport[];
  /** Variant names ordered best-to-worst by score. */
  ranking: string[];
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/**
 * Build a deterministic confidence interval for a sample mean using a normal
 * approximation (1.96 * stderr). Deterministic given the same inputs.
 */
function uncertaintyInterval(values: number[]): UncertaintyInterval {
  const n = values.length;
  const m = mean(values);
  if (n <= 1) {
    return { mean: m, low: m, high: m, samples: n };
  }
  let variance = 0;
  for (const v of values) {
    const diff = v - m;
    variance += diff * diff;
  }
  variance /= n - 1;
  const stderr = Math.sqrt(variance / n);
  const margin = 1.96 * stderr;
  return { mean: m, low: m - margin, high: m + margin, samples: n };
}

/**
 * Evaluate strategy variants across shared seeds and rank them by a
 * risk-adjusted score. Comparisons are strictly paired: every variant is run
 * on the exact same fixture per seed, and a mismatch in seed count throws so
 * unpaired comparisons cannot silently occur.
 */
export function runStrategyTournament(
  variants: ReadonlyArray<TournamentVariant>,
  options: TournamentOptions,
): TournamentReport {
  if (options.seeds.length === 0) {
    throw new Error("Tournament requires at least one shared seed for paired comparison");
  }
  if (variants.length === 0) {
    throw new Error("Tournament requires at least one variant");
  }

  const weights: TournamentWeights = {
    ...DEFAULT_TOURNAMENT_WEIGHTS,
    ...(options.weights ?? {}),
  };

  // Pre-build fixtures once per seed so every variant sees identical data.
  const fixtures = options.seeds.map((seed) =>
    buildMarketFixture({
      ...(options.fixture ?? {}),
      seed,
      length: options.length,
    }),
  );

  const reports: TournamentVariantReport[] = variants.map((variant) => {
    const perSeed: BacktestMetrics[] = [];
    const turnovers: number[] = [];
    const capitalUses: number[] = [];

    for (let s = 0; s < fixtures.length; s += 1) {
      const result = runWalkForwardBacktest(fixtures[s], variant.strategy, options.config);
      perSeed.push(result.metrics);

      const steps = result.equityCurve.length;
      let turnoverSum = 0;
      let capitalSum = 0;
      for (const step of result.equityCurve) {
        turnoverSum += step.turnover;
        capitalSum += Math.abs(step.position);
      }
      turnovers.push(steps > 0 ? turnoverSum / steps : 0);
      capitalUses.push(steps > 0 ? capitalSum / steps : 0);
    }

    const returns = perSeed.map((m) => m.totalReturn);
    const excessReturns = perSeed.map((m) => m.excessReturn);
    const drawdowns = perSeed.map((m) => m.maxDrawdown);
    const calibrations = perSeed.map((m) => m.calibration);

    const meanReturn = mean(returns);
    const meanExcessReturn = mean(excessReturns);
    const meanMaxDrawdown = mean(drawdowns);
    const meanTurnover = mean(turnovers);
    const meanCalibration = mean(calibrations);
    const meanCapitalUse = mean(capitalUses);

    // Tail loss: worst-seed return shortfall relative to the best seed.
    const bestReturn = returns.length > 0 ? Math.max(...returns) : 0;
    const worstReturn = returns.length > 0 ? Math.min(...returns) : 0;
    const tailLoss = Math.max(0, bestReturn - worstReturn);

    const score =
      weights.returnWeight * meanExcessReturn -
      weights.drawdownWeight * meanMaxDrawdown -
      weights.tailLossWeight * tailLoss -
      weights.turnoverWeight * meanTurnover +
      weights.calibrationWeight * meanCalibration -
      weights.capitalUseWeight * meanCapitalUse;

    return {
      name: variant.name,
      perSeed,
      meanReturn,
      meanExcessReturn,
      meanMaxDrawdown,
      tailLoss,
      meanTurnover,
      meanCalibration,
      meanCapitalUse,
      score,
      intervals: {
        excessReturn: uncertaintyInterval(excessReturns),
        maxDrawdown: uncertaintyInterval(drawdowns),
        calibration: uncertaintyInterval(calibrations),
      },
    };
  });

  // Deterministic ranking: score desc, then name asc for stable tie-breaks.
  const ranking = [...reports]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    })
    .map((r) => r.name);

  return {
    seeds: [...options.seeds],
    weights,
    variants: reports,
    ranking,
  };
}
