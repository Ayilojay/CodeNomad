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
 * Deterministic strategy replay from archived observations.
 *
 * An archive captures the exact inputs (observations), the strategy config, and
 * the strategy version that produced a decision. Replaying the archive with the
 * same strategy version must reproduce the recorded action and trace hash
 * byte-for-byte; if it does not, the replay explains the divergence.
 */
export interface StrategyArchive {
  /** Version identifier of the strategy that produced the recorded action. */
  strategyVersion: string;
  /** Versioned inputs: the observations visible to the strategy. */
  observations: ReadonlyArray<Observation>;
  /** Strategy config used for the run. */
  config: BacktestConfig;
  /** Recorded action (target position) produced by the strategy. */
  action: number;
  /** Hash of the recorded trace (see `hashTrace`). */
  traceHash: string;
}

export interface ReplayResult {
  /** Whether the replayed action and trace hash match the archive. */
  matches: boolean;
  /** Action produced by replaying the archive. */
  action: number;
  /** Trace hash produced by replaying the archive. */
  traceHash: string;
  /** Human-readable explanation when `matches` is false. */
  divergence?: string;
}

/**
 * Stable, dependency-free hash of a trace string (FNV-1a 32-bit, hex).
 * Deterministic across runs and platforms so golden fixtures stay byte-stable.
 */
export function hashTrace(trace: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < trace.length; i += 1) {
    hash ^= trace.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Build a canonical trace string for a backtest result. Fixed field order and
 * fixed numeric formatting keep the trace byte-stable across runs.
 */
export function buildTrace(result: BacktestResult): string {
  const steps = result.equityCurve
    .map((step) =>
      [
        step.timestamp,
        step.price === null ? "null" : step.price.toFixed(8),
        step.position.toFixed(8),
        step.turnover.toFixed(8),
        step.fee.toFixed(8),
        step.equity.toFixed(8),
        step.benchmarkEquity.toFixed(8),
        step.missing ? "1" : "0",
      ].join(","),
    )
    .join(";");
  const m = result.metrics;
  const metrics = [
    m.totalReturn.toFixed(8),
    m.benchmarkReturn.toFixed(8),
    m.excessReturn.toFixed(8),
    m.maxDrawdown.toFixed(8),
    m.benchmarkMaxDrawdown.toFixed(8),
    m.calibration.toFixed(8),
    String(m.steps),
    String(m.trades),
    m.totalFees.toFixed(8),
  ].join(",");
  return `steps=${steps}|metrics=${metrics}`;
}

/**
 * Replay an archived observation set through a strategy and compare the result
 * against the recorded action and trace hash. Pure and deterministic: the same
 * archive and strategy always yield the same replay result.
 */
export function replayArchive(
  archive: StrategyArchive,
  strategy: Strategy,
): ReplayResult {
  const result = runWalkForwardBacktest(archive.observations, strategy, archive.config);
  const lastStep = result.equityCurve[result.equityCurve.length - 1];
  const action = lastStep ? lastStep.position : 0;
  const traceHash = hashTrace(buildTrace(result));

  const actionMatches = action === archive.action;
  const hashMatches = traceHash === archive.traceHash;

  if (actionMatches && hashMatches) {
    return { matches: true, action, traceHash };
  }

  const reasons: string[] = [];
  if (!actionMatches) {
    reasons.push(`action diverged: expected ${archive.action}, got ${action}`);
  }
  if (!hashMatches) {
    reasons.push(`trace hash diverged: expected ${archive.traceHash}, got ${traceHash}`);
  }
  return {
    matches: false,
    action,
    traceHash,
    divergence: `strategy version ${archive.strategyVersion}: ${reasons.join("; ")}`,
  };
}

/**
 * Treasury-wide loss and exposure stress model.
 *
 * Single-instance caps do not bound aggregate risk when several agent
 * deployments trade correlated markets that share liquidity. This model runs a
 * set of deployments through a scenario in which:
 * - markets are correlated (a shared `correlation` factor drives a common shock
 *   on top of each market's idiosyncratic shock),
 * - liquidity is shared across deployments (aggregate notional is bounded by a
 *   single `sharedLiquidity` pool, so simultaneous exits compete for depth),
 * - multiple deployments draw down at the same time (a `simultaneousDrawdown`
 *   shock is applied to every deployment in the same step).
 *
 * It reports the worst-case capital at risk across the scenario and which
 * controls act

/* … truncated 4724 chars — edit only what you need near the top … */

// ---------------------------------------------------------------------------
// Tournament evaluation — required by metrics.test.ts
//
// Variants are compared across a shared set of fixed seeds. Each `SeedRunResult`
// captures the per-seed metrics produced by a full backtest run. `runTournament`
// aggregates them into a risk-adjusted score and a bootstrap confidence interval.
// ---------------------------------------------------------------------------

/** Per-seed metrics for one strategy variant. */
export interface SeedRunResult {
  seed:        number;
  pnl:         number;
  maxDrawdown: number;
  tailLoss:    number;
  turnover:    number;
  calibration: number;
  capitalUse:  number;
}

/** One variant submitted to the tournament. */
export interface StrategyVariant {
  id:   string;
  runs: SeedRunResult[];
}

export interface TournamentScore {
  variantId:        string;
  meanPnl:          number;
  meanDrawdown:     number;
  tailLoss:         number;
  meanCalibration:  number;
  score:            number;
  scoreInterval:    [number, number];
}

export interface TournamentResult {
  scores:  TournamentScore[];
  /** Variant id of the highest-scoring variant. */
  winner?: string;
}

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function tailLoss(pnls: number[], p = 0.05): number {
  if (pnls.length === 0) return 0;
  const sorted = [...pnls].sort((a, b) => a - b);
  const cut = Math.max(1, Math.floor(sorted.length * p));
  const tail = sorted.slice(0, cut);
  return -mean(tail);
}

function bootstrapInterval(scores: number[], iters = 200, seed = 1): [number, number] {
  if (scores.length === 0) return [0, 0];
  let state = (seed >>> 0) || 1;
  const rand = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 0x100000000; };
  const bootstrapped: number[] = [];
  for (let i = 0; i < iters; i++) {
    let s = 0;
    for (let j = 0; j < scores.length; j++) s += scores[Math.floor(rand() * scores.length)];
    bootstrapped.push(s / scores.length);
  }
  bootstrapped.sort((a, b) => a - b);
  return [bootstrapped[Math.floor(iters * 0.025)], bootstrapped[Math.floor(iters * 0.975)]];
}

/**
 * Compare strategy variants across shared seeds with risk-adjusted scoring.
 *
 * All variants must supply results for the same seed set; mismatched seeds
 * cause the missing variant to score 0 for that seed. The composite score is:
 *   score = meanPnl − meanDrawdown × 2 − tailLoss × 1.5
 * Higher is better.
 */
export function runTournament(variants: StrategyVariant[]): TournamentResult {
  if (variants.length === 0) return { scores: [] };

  // Validate all variants share the same seed set.
  const seedSets = variants.map((v) => new Set(v.runs.map((r) => r.seed)));
  const reference = seedSets[0];
  for (const s of seedSets) {
    for (const seed of reference) {
      if (!s.has(seed)) {
        throw new Error(
          `Unpaired comparison: variant has missing seed ${seed}. All variants must share the same seed set.`,
        );
      }
    }
  }

  const scores: TournamentScore[] = variants.map((v) => {
    const pnls         = v.runs.map((r) => r.pnl);
    const drawdowns    = v.runs.map((r) => r.maxDrawdown);
    const calibrations = v.runs.map((r) => r.calibration);

    const meanPnl_        = mean(pnls);
    const meanDrawdown_   = mean(drawdowns);
    const tail_           = tailLoss(pnls);
    const meanCalibration = mean(calibrations);

    const perSeed = v.runs.map((r) => r.pnl - r.maxDrawdown * 2 - r.tailLoss * 1.5);
    const score   = mean(perSeed);
    const interval = bootstrapInterval(perSeed);

    return {
      variantId:       v.id,
      meanPnl:         meanPnl_,
      meanDrawdown:    meanDrawdown_,
      tailLoss:        tail_,
      meanCalibration,
      score,
      scoreInterval:   interval,
    };
  });

  scores.sort((a, b) => b.score - a.score);
  return { scores, winner: scores[0]?.variantId };
}
