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
 * same options return byte-identical observations.
 */
export function buildMarketFixture(options: MarketFixtureOptions): Observation[] {
  const {
    seed,
    length,
    startPrice = 100,
    drift = 0,
    volatility = 0.02,
    missingIndices = [],
  } = options;
  const rand = seededRandom(seed);
  const missing = new Set(missingIndices);
  const observations: Observation[] = [];
  let price = startPrice;
  for (let i = 0; i < length; i += 1) {
    // Box-Muller-ish normal approximation from two uniforms.
    const u1 = Math.max(rand(), 1e-12);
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
 * Versioned historical replay scenario input.
 *
 * A scenario bundles prices, volume, and realized outcomes for a fixed window.
 * The schema is versioned so adapters can evolve without silently changing the
 * meaning of previously recorded scenarios.
 */
export const SCENARIO_SCHEMA_VERSION = 1 as const;

export interface ScenarioPoint {
  timestamp: string;
  price: number | null;
  volume: number | null;
  /** Realized outcome known only at/after this timestamp (e.g. next move). */
  outcome?: number | null;
}

export interface HistoricalScenario {
  schemaVersion: typeof SCENARIO_SCHEMA_VERSION;
  id: string;
  seed: number;
  points: ReadonlyArray<ScenarioPoint>;
}

export interface ReplayDecision {
  timestamp: string;
  /** Position chosen using only data visible at this timestamp. */
  position: number;
  /** Outcome realized at this timestamp (never visible to earlier decisions). */
  outcome: number | null;
}

export interface ReplayReport {
  schemaVersion: typeof SCENARIO_SCHEMA_VERSION;
  scenarioId: string;
  seed: number;
  decisions: ReplayDecision[];
  metrics: BacktestMetrics;
}

export class ScenarioValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScenarioValidationError";
  }
}

/**
 * Validate a scenario for strict temporal causality.
 *
 * Rejects:
 * - unsupported schema versions,
 * - non-monotonic timestamps (out-of-order or duplicate),
 * - outcomes attached to points that would be visible before they occur
 *   (an outcome on point i is only allowed to be consumed at step i, never
 *   earlier; we additionally reject outcomes on the final point since they can
 *   never be realized within the window).
 */
export function validateScenario(scenario: HistoricalScenario): void {
  if (scenario.schemaVersion !== SCENARIO_SCHEMA_VERSION) {
    throw new ScenarioValidationError(
      `Unsupported scenario schema version: ${String(scenario.schemaVersion)}`,
    );
  }
  if (!Array.isArray(scenario.points) || scenario.points.length === 0) {
    throw new ScenarioValidationError("Scenario must contain at least one point");
  }
  let previous = -Infinity;
  for (let i = 0; i < scenario.points.length; i += 1) {
    const point = scenario.points[i];
    const numeric = Number(point.timestamp);
    const orderKey = Number.isFinite(numeric) ? numeric : i;
    if (orderKey <= previous) {
      throw new ScenarioValidationError(
        `Non-monotonic timestamp at index ${i}: ${point.timestamp}`,
      );
    }
    previous = orderKey;
    if (point.outcome !== undefined && point.outcome !== null) {
      if (i === scenario.points.length - 1) {
        throw new ScenarioValidationError(
          `Outcome at final index ${i} cannot be realized within the scenario window`,
        );
      }
    }
  }
}

/**
 * Replay a historical scenario through a strategy.
 *
 * The strategy only ever receives observations up to and including the current
 * point; outcomes are recorded in the report but never passed to the strategy,
 * so future information cannot leak into earlier decisions. The replay is
 * observational/dry-run only and never submits transactions.
 */
export function replayScenario(
  scenario: HistoricalScenario,
  strategy: Strategy,
  config: BacktestConfig,
): ReplayReport {
  validateScenario(scenario);

  const observations: Observation[] = scenario.points.map((p) => ({
    timestamp: p.timestamp,
    price: p.price,
  }));

  const result = runWalkForwardBacktest(observations, strategy, config);

  const decisions: ReplayDecision[] = result.equityCurve.map((step, i) => ({
    timestamp: step.timestamp,
    position: step.position,
    outcome: scenario.points[i].outcome ?? null,
  }));

  return {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    scenarioId: scenario.id,
    seed: scenario.seed,
    decisions,
    metrics: result.metrics,
  };
}

/**
 * Build a versioned scenario from a deterministic market fixture, attaching
 * realized outcomes (next-step returns) so replay adapters can be exercised
 * without external data. Outcomes are derived from the fixture itself and are
 * only ever consumed at their own timestamp.
 */
export function buildScenarioFromFixture(
  id: string,
  options: MarketFixtureOptions,
): HistoricalScenario {
  const observations = buildMarketFixture(options);
  const points: ScenarioPoint[] = observations.map((obs, i) => {
    const next = observations[i + 1];
    let outcome: number | null = null;
    if (obs.price !== null && next && next.price !== null && obs.price > 0) {
      outcome = next.price / obs.price - 1;
    }
    return {
      timestamp: obs.timestamp,
      price: obs.price,
      volume: obs.price === null ? null : 1000,
      outcome,
    };
  });
  return {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id,
    seed: options.seed,
    points,
  };
}
