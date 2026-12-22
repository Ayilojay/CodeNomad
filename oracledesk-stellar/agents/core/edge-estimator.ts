/**
 * Edge-after-uncertainty estimator for OracleDesk-Stellar.
 *
 * Attaches freshness and confidence metadata to price estimates, then requires
 * a configurable minimum net edge — after deducting uncertainty and fees — before
 * proposing a trade. All functions are pure and synchronous; outputs are
 * deterministic given the same inputs.
 *
 * This module is OBSERVATIONAL by default: it never submits transactions. Callers
 * that want to submit must go through adapter.ts with its explicit live-mode gate.
 *
 * Note on strategy.ts dependency: strategy.ts currently imports `priceAfterBuy`
 * from fpmm.ts, which is not present in the runtime export of that module. To
 * avoid a broken import chain, this module re-declares the minimal subset of the
 * strategy.ts types it needs (MarketState, TraderDecision) and implements
 * decideTradeWithEdge without importing strategy.ts. The shape of these types is
 * kept intentionally compatible so callers can assign values across the boundary.
 */

// ---------------------------------------------------------------------------
// Re-declared strategy types (compatible subset of strategy.ts)
// ---------------------------------------------------------------------------

/**
 * Observable state of a prediction market, as read by the trader agent.
 * Shape-compatible with MarketState in strategy.ts.
 */
export interface MarketState {
  marketId: number;
  question: string;
  /** Current market-implied YES probability in basis points (0..10000). */
  yesBps: number;
  /** Time-weighted average YES price, when available. */
  twapBps?: number;
  closeTime: number;
  reserveYesStroops?: bigint;
  reserveNoStroops?: bigint;
  feeBps?: number;
}

/**
 * A trading decision returned by the agent.
 * Shape-compatible with TraderDecision in strategy.ts.
 */
export interface TraderDecision {
  action: "buy" | "skip";
  reasoning: string;
  outcome?: "Yes" | "No";
  collateralInStroops?: bigint;
}

// ---------------------------------------------------------------------------
// Core types
// ---------------------------------------------------------------------------

/**
 * A price estimate with freshness and confidence metadata.
 */
export interface EstimatedPrice {
  /** Fair-value estimate in basis points (0..10000). */
  fairValueBps: number;
  /**
   * Confidence interval half-width in basis points. The estimate is reliable
   * only within [fairValueBps - uncertaintyBps, fairValueBps + uncertaintyBps].
   */
  uncertaintyBps: number;
  /** Unix timestamp (seconds) when this estimate was computed or last updated. */
  estimatedAt: number;
  /** Source identifier for tracing (e.g. "oracle:XLM/USD", "model:v2"). */
  source: string;
}

/** Freshness validation parameters. */
export interface FreshnessPolicy {
  /** Maximum allowed age of an estimate in seconds. */
  maxAgeSecs: number;
  /** Clock injection for deterministic tests. Defaults to () => Date.now() / 1000. */
  now?: () => number;
}

/**
 * Edge requirement: net edge after deducting uncertainty and fee cost.
 */
export interface EdgePolicy {
  /**
   * Minimum net edge in basis points required to propose a trade.
   * Net edge = |fairValueBps - marketPriceBps| - uncertaintyBps - effectiveFeeBps.
   * Must be > 0 to enforce a real edge requirement.
   */
  minNetEdgeBps: number;
  /**
   * Fraction of the trade size consumed by fees as an effective bps cost.
   * Typically equals the market's feeBps. Used to compute net edge.
   */
  effectiveFeeBps: number;
}

/** The result of an edge estimation. */
export interface EdgeEstimate {
  /** The raw edge (fairValueBps - marketPriceBps), signed. */
  rawEdgeBps: number;
  /** The uncertainty deduction (always non-negative). */
  uncertaintyBps: number;
  /** The fee deduction (always non-negative). */
  feeCostBps: number;
  /** Net edge after deducting uncertainty and fees. May be negative. */
  netEdgeBps: number;
  /** Whether the net edge meets or exceeds the minNetEdgeBps threshold. */
  sufficient: boolean;
  /** Direction of the trade if the edge is sufficient. */
  direction?: "Yes" | "No";
  /** Human-readable trace string for logging and on-chain publishing. */
  trace: string;
}

/** All named risk dimensions for a proposed trade. */
export interface RiskDimensions {
  /** Estimated max adverse move in bps (uncertaintyBps). */
  drawdownBps: number;
  /**
   * Trade size as bps of a 1 USDC (1e7 stroops) reference.
   * Computed as Number(tradeSizeStroops) / 1e7 * 10000 — a simplified
   * relative-size measure, not tied to portfolio total.
   */
  exposureBps: number;
  /** Effective fee cost in bps (effectiveFeeBps). */
  slippageBps: number;
  /**
   * Calibration quality score in [0, 1].
   * Defined as max(0, 1 - uncertaintyBps / 5000): 1 at zero uncertainty,
   * 0 at uncertainty >= 5000 bps.
   */
  calibrationScore: number;
  /** Effective fee cost in bps (same as slippageBps, surfaced separately). */
  executionCostBps: number;
}

/**
 * Full edge report for a proposed trade, combining estimate metadata,
 * edge calculation, trading decision, and named risk dimensions.
 */
export interface EdgeReport {
  marketId: number;
  estimate: EstimatedPrice;
  marketPriceBps: number;
  edge: EdgeEstimate;
  decision: TraderDecision;
  riskDimensions: RiskDimensions;
}

// ---------------------------------------------------------------------------
// Error classes
// ---------------------------------------------------------------------------

/** Thrown when an estimate's age exceeds the configured freshness window. */
export class StaleEstimateError extends Error {
  readonly ageSecs: number;
  readonly maxAgeSecs: number;

  constructor(ageSecs: number, maxAgeSecs: number) {
    super(`estimate is ${ageSecs}s old (max ${maxAgeSecs}s)`);
    this.name = "StaleEstimateError";
    this.ageSecs = ageSecs;
    this.maxAgeSecs = maxAgeSecs;
  }
}

/** Thrown when an estimate carries an out-of-range probability or negative uncertainty. */
export class InvalidProbabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidProbabilityError";
  }
}

// ---------------------------------------------------------------------------
// Core functions
// ---------------------------------------------------------------------------

/**
 * Validate that an estimate is fresh and structurally well-formed.
 *
 * Throws {@link StaleEstimateError} if the estimate is older than
 * `policy.maxAgeSecs`. Future-dated estimates (clock skew) are treated as
 * fresh (age < 0 is not stale).
 *
 * Throws {@link InvalidProbabilityError} if:
 * - `fairValueBps` is not in [0, 10000]
 * - `uncertaintyBps` is negative
 */
export function validateEstimateFreshness(
  estimate: EstimatedPrice,
  policy: FreshnessPolicy,
): void {
  if (estimate.fairValueBps < 0 || estimate.fairValueBps > 10000) {
    throw new InvalidProbabilityError(
      `fairValueBps must be in [0, 10000], got ${estimate.fairValueBps}`,
    );
  }
  if (estimate.uncertaintyBps < 0) {
    throw new InvalidProbabilityError(
      `uncertaintyBps must be non-negative, got ${estimate.uncertaintyBps}`,
    );
  }

  const now = policy.now ? policy.now() : Date.now() / 1000;
  const ageSecs = now - estimate.estimatedAt;

  // Future-dated estimates (ageSecs < 0) are not stale.
  if (ageSecs > policy.maxAgeSecs) {
    throw new StaleEstimateError(ageSecs, policy.maxAgeSecs);
  }
}

/**
 * Compute the net edge of a price estimate versus the current market price.
 *
 * Does NOT throw — returns a result even when the edge is insufficient.
 * Call {@link validateEstimateFreshness} first if freshness matters.
 *
 * Net edge formula:
 *   rawEdgeBps = estimate.fairValueBps - marketPriceBps
 *   netEdgeBps = |rawEdgeBps| - estimate.uncertaintyBps - edgePolicy.effectiveFeeBps
 *   sufficient  = netEdgeBps >= edgePolicy.minNetEdgeBps
 */
export function computeEdge(
  estimate: EstimatedPrice,
  marketPriceBps: number,
  edgePolicy: EdgePolicy,
): EdgeEstimate {
  const rawEdgeBps = estimate.fairValueBps - marketPriceBps;
  const absRaw = Math.abs(rawEdgeBps);
  const feeCostBps = Math.max(0, edgePolicy.effectiveFeeBps);
  const uncertaintyDeduction = Math.max(0, estimate.uncertaintyBps);
  const netEdgeBps = absRaw - uncertaintyDeduction - feeCostBps;
  const sufficient = netEdgeBps >= edgePolicy.minNetEdgeBps;
  const direction: "Yes" | "No" | undefined = sufficient
    ? rawEdgeBps > 0
      ? "Yes"
      : "No"
    : undefined;

  const trace =
    `source=${estimate.source} fairValue=${estimate.fairValueBps}bps ` +
    `marketPrice=${marketPriceBps}bps rawEdge=${rawEdgeBps}bps ` +
    `uncertainty=${uncertaintyDeduction}bps fee=${feeCostBps}bps ` +
    `netEdge=${netEdgeBps}bps sufficient=${sufficient}`;

  return {
    rawEdgeBps,
    uncertaintyBps: uncertaintyDeduction,
    feeCostBps,
    netEdgeBps,
    sufficient,
    direction,
    trace,
  };
}

/**
 * Primary entry point: validate freshness, then compute edge.
 *
 * Throws {@link StaleEstimateError} if the estimate is too old.
 * Throws {@link InvalidProbabilityError} if the estimate is malformed.
 */
export function estimateEdge(
  estimate: EstimatedPrice,
  marketPriceBps: number,
  freshnessPolicy: FreshnessPolicy,
  edgePolicy: EdgePolicy,
): EdgeEstimate {
  validateEstimateFreshness(estimate, freshnessPolicy);
  return computeEdge(estimate, marketPriceBps, edgePolicy);
}

// ---------------------------------------------------------------------------
// Decision integration
// ---------------------------------------------------------------------------

/**
 * Decide whether to trade by combining freshness, confidence, and edge checks.
 *
 * This is the ONLY path to a "buy" decision: stale or insufficient edge always
 * produces either a thrown error or a "skip" decision.
 *
 * - Throws {@link StaleEstimateError} if the estimate is too old. Callers
 *   must catch this and treat it as a skip; it is surfaced as a throw so the
 *   staleness is never silently swallowed.
 * - Returns `{ action: "skip" }` if the net edge is below the threshold.
 * - Returns `{ action: "buy" }` only when the edge is sufficient.
 *
 * Trade direction is determined by the sign of `rawEdgeBps`:
 *   rawEdgeBps > 0 → YES is underpriced → buy Yes
 *   rawEdgeBps < 0 → YES is overpriced  → buy No
 *
 * When `tradeSizeStroops` is 0, the result is always a skip.
 *
 * OBSERVATIONAL by default: this function never submits transactions. Callers
 * that submit must go through adapter.ts with its explicit live-mode gate.
 */
export function decideTradeWithEdge(
  market: MarketState,
  estimate: EstimatedPrice,
  freshnessPolicy: FreshnessPolicy,
  edgePolicy: EdgePolicy,
  tradeSizeStroops: bigint,
): TraderDecision {
  // validateEstimateFreshness throws on stale — intentional, not caught here.
  const edge = estimateEdge(estimate, market.yesBps, freshnessPolicy, edgePolicy);

  if (!edge.sufficient) {
    return {
      action: "skip",
      reasoning: `edge insufficient for market ${market.marketId}: ${edge.trace}`,
    };
  }

  if (tradeSizeStroops <= 0n) {
    return {
      action: "skip",
      reasoning: `tradeSizeStroops is 0 for market ${market.marketId} — no size to trade`,
    };
  }

  return {
    action: "buy",
    reasoning:
      `market ${market.marketId} has sufficient edge: ${edge.trace}; ` +
      `buying ${edge.direction} with ${tradeSizeStroops} stroops`,
    outcome: edge.direction,
    collateralInStroops: tradeSizeStroops,
  };
}

// ---------------------------------------------------------------------------
// Risk reporting
// ---------------------------------------------------------------------------

/**
 * Build a full edge report for a proposed trade.
 *
 * @throws {@link StaleEstimateError} if the estimate is too old.
 * @throws {@link InvalidProbabilityError} if the estimate is malformed.
 *
 * Risk dimensions:
 * - `drawdownBps`      — uncertaintyBps (max adverse move estimate)
 * - `exposureBps`      — trade size relative to 1 USDC (10^7 stroops), in bps
 * - `slippageBps`      — effectiveFeeBps
 * - `calibrationScore` — 1 − uncertaintyBps/5000, clamped to [0, 1]
 * - `executionCostBps` — effectiveFeeBps
 */
export function buildEdgeReport(
  marketId: number,
  estimate: EstimatedPrice,
  marketPriceBps: number,
  freshnessPolicy: FreshnessPolicy,
  edgePolicy: EdgePolicy,
  tradeSizeStroops: bigint,
): EdgeReport {
  const edge = estimateEdge(estimate, marketPriceBps, freshnessPolicy, edgePolicy);

  const market: MarketState = {
    marketId,
    question: "",
    yesBps: marketPriceBps,
    closeTime: 0,
  };

  const decision = decideTradeWithEdge(
    market,
    estimate,
    freshnessPolicy,
    edgePolicy,
    tradeSizeStroops,
  );

  const drawdownBps = Math.max(0, estimate.uncertaintyBps);
  // exposureBps: trade size as a fraction of 1 USDC (1e7 stroops), expressed in bps.
  const exposureBps = Number(tradeSizeStroops) / 1e7 * 10000;
  const slippageBps = Math.max(0, edgePolicy.effectiveFeeBps);
  const calibrationScore = Math.max(0, 1 - estimate.uncertaintyBps / 5000);
  const executionCostBps = slippageBps;

  return {
    marketId,
    estimate,
    marketPriceBps,
    edge,
    decision,
    riskDimensions: {
      drawdownBps,
      exposureBps,
      slippageBps,
      calibrationScore,
      executionCostBps,
    },
  };
}
