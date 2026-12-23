/**
 * Configurable market rejection with structured reasons for trace publishing.
 *
 * This module is purely functional: no network I/O, no side effects, no async,
 * no submission path. It only classifies candidates as accepted or rejected.
 * Rejected markets NEVER submit — the return type carries no submission path at
 * all, so the guarantee is enforced by the type system rather than by a runtime
 * flag.
 *
 * Filter checks run in a fixed order (blocklist → horizon → liquidity →
 * breaker → resolution mode → metadata URI → category) and fail-fast on the
 * first violated policy rule, keeping rejection reasons unambiguous.
 */

import { redactCredentials } from "./risk.js";

// ─── Candidate shape ─────────────────────────────────────────────────────────

/** A market candidate presented for policy evaluation. */
export interface MarketCandidate {
  marketId: number;
  /** Unix-seconds timestamp of market close. */
  closeTime: number;
  /** Current YES-side pool reserve in collateral stroops. */
  reserveYes: bigint;
  /** Current NO-side pool reserve in collateral stroops. */
  reserveNo: bigint;
  /** Current YES spot price in bps (0..10000). */
  yesBps: number;
  /** Circuit-breaker fee limit in bps (0 = disabled). */
  feeBps: number;
  /** Impact breaker threshold in bps configured for this market (0 = disabled). */
  impactBreakerBps: number;
  /** Resolution mode configured for this market. */
  resolutionMode: "signers" | "price" | "unconfigured";
  /** Raw metadata URI (IPFS CID or empty string). */
  metaUri: string;
  /** Optional decoded metadata fields. */
  metadata?: {
    title?: string;
    description?: string;
    category?: string;
  };
}

// ─── Policy ──────────────────────────────────────────────────────────────────

/** All policy fields are configurable; every field has a documented default. */
export interface MarketFilterPolicy {
  /**
   * Minimum seconds until close for a market to be tradeable.
   * Default 3600 (1 hour).
   */
  minHorizonSecs: number;
  /**
   * Maximum seconds until close (0 = no maximum enforced).
   * Default 0.
   */
  maxHorizonSecs: number;
  /**
   * Minimum total pool liquidity in stroops (reserveYes + reserveNo).
   * Default 0n.
   */
  minLiquidityStroops: bigint;
  /**
   * When non-zero, skip markets whose impactBreakerBps is below this value.
   * A value of 0 (disabled) on the market is treated as "too tight" when this
   * threshold is non-zero, since a disabled breaker provides no on-chain
   * protection. Default 0 (check disabled).
   */
  minImpactBreakerBps: number;
  /** Resolution modes to accept. Default ["signers", "price"]. */
  acceptedResolutionModes: Array<"signers" | "price" | "unconfigured">;
  /** When true, skip markets with an empty metaUri. Default true. */
  requireMetaUri: boolean;
  /** Market IDs (by number) to always reject regardless of other checks. */
  blockedMarketIds?: number[];
  /**
   * Allowlist of metadata categories to accept. An empty array (the default)
   * accepts every category.
   */
  allowedCategories?: string[];
  /**
   * Clock injection for deterministic tests.
   * Returns the current time as unix seconds. Defaults to Math.floor(Date.now()/1000).
   */
  now?: () => number;
}

export const DEFAULT_FILTER_POLICY: MarketFilterPolicy = {
  minHorizonSecs: 3600,
  maxHorizonSecs: 0,
  minLiquidityStroops: 0n,
  minImpactBreakerBps: 0,
  acceptedResolutionModes: ["signers", "price"],
  requireMetaUri: true,
  blockedMarketIds: [],
  allowedCategories: [],
};

// ─── Result types ─────────────────────────────────────────────────────────────

export type FilterReason =
  /** Market closes too soon (horizon below minHorizonSecs). */
  | "horizon_too_short"
  /** Market closes too far out (horizon above maxHorizonSecs, when maxHorizonSecs > 0). */
  | "horizon_too_long"
  /** Combined pool reserves are below minLiquidityStroops. */
  | "insufficient_liquidity"
  /** impactBreakerBps is below minImpactBreakerBps (or 0 when threshold > 0). */
  | "breaker_too_tight"
  /** resolutionMode is not in acceptedResolutionModes. */
  | "resolution_mode_rejected"
  /** metaUri is empty and requireMetaUri is true. */
  | "missing_metadata"
  /** metadata.category is not in allowedCategories (when allowedCategories is non-empty). */
  | "category_not_allowed"
  /** marketId appears in blockedMarketIds. */
  | "market_blocked";

export interface FilterAccepted {
  accepted: true;
  marketId: number;
  /** Human-readable explanation for trace/log publishing. */
  trace: string;
}

export interface FilterRejected {
  accepted: false;
  marketId: number;
  reason: FilterReason;
  /** Human-readable explanation for trace/log publishing. */
  trace: string;
}

export type FilterResult = FilterAccepted | FilterRejected;

// ─── Internal helpers ─────────────────────────────────────────────────────────

function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

function safeRedactUri(uri: string): string {
  // redactCredentials strips credential-like patterns; for a URI that itself
  // IS a credential we want it gone too, so we apply the same guard.
  return redactCredentials(uri);
}

function reject(
  marketId: number,
  reason: FilterReason,
  detail: string,
): FilterRejected {
  return {
    accepted: false,
    marketId,
    reason,
    trace: `market ${marketId} REJECT [${reason}]: ${detail}`,
  };
}

function accept(marketId: number, detail: string): FilterAccepted {
  return {
    accepted: true,
    marketId,
    trace: `market ${marketId} ACCEPT: ${detail}`,
  };
}

// ─── Core filter ─────────────────────────────────────────────────────────────

/**
 * Evaluate a single market candidate against a policy, returning the first
 * rejection reason or an acceptance record. All checks are synchronous; the
 * result carries no submission path.
 *
 * Check order: blocklist → horizon (min then max) → liquidity → breaker →
 * resolution mode → metadata URI → category.
 */
export function filterMarket(
  candidate: MarketCandidate,
  policy: MarketFilterPolicy,
): FilterResult {
  const { marketId } = candidate;
  const currentSecs = policy.now ? policy.now() : nowSecs();

  // 1. Blocklist — evaluated before all other checks.
  if (policy.blockedMarketIds && policy.blockedMarketIds.includes(marketId)) {
    return reject(marketId, "market_blocked", `market ${marketId} is in the blocked-market-ids list`);
  }

  // 2a. Minimum horizon.
  const horizonSecs = candidate.closeTime - currentSecs;
  if (horizonSecs < policy.minHorizonSecs) {
    return reject(
      marketId,
      "horizon_too_short",
      `market closes in ${horizonSecs}s, minimum horizon is ${policy.minHorizonSecs}s`,
    );
  }

  // 2b. Maximum horizon (only enforced when maxHorizonSecs > 0).
  if (policy.maxHorizonSecs > 0 && horizonSecs > policy.maxHorizonSecs) {
    return reject(
      marketId,
      "horizon_too_long",
      `market closes in ${horizonSecs}s, maximum horizon is ${policy.maxHorizonSecs}s`,
    );
  }

  // 3. Minimum liquidity.
  const totalLiquidity = candidate.reserveYes + candidate.reserveNo;
  if (totalLiquidity < policy.minLiquidityStroops) {
    return reject(
      marketId,
      "insufficient_liquidity",
      `pool liquidity ${totalLiquidity} stroops is below minimum ${policy.minLiquidityStroops} stroops`,
    );
  }

  // 4. Impact breaker threshold.
  // A breaker value of 0 means "disabled on-chain", which provides no protection.
  // When the policy sets a minimum threshold, a 0 breaker is too tight.
  if (policy.minImpactBreakerBps > 0) {
    if (candidate.impactBreakerBps === 0 || candidate.impactBreakerBps < policy.minImpactBreakerBps) {
      return reject(
        marketId,
        "breaker_too_tight",
        `market impactBreakerBps ${candidate.impactBreakerBps} is below required minimum ${policy.minImpactBreakerBps}bps (0 = disabled, treated as too tight)`,
      );
    }
  }

  // 5. Resolution mode.
  if (!policy.acceptedResolutionModes.includes(candidate.resolutionMode)) {
    return reject(
      marketId,
      "resolution_mode_rejected",
      `resolution mode "${candidate.resolutionMode}" is not in accepted modes [${policy.acceptedResolutionModes.join(", ")}]`,
    );
  }

  // 6. Metadata URI presence.
  if (policy.requireMetaUri && candidate.metaUri.trim() === "") {
    return reject(marketId, "missing_metadata", `market ${marketId} has no metadata URI and requireMetaUri is true`);
  }

  // 7. Category allowlist (empty list = accept all categories).
  if (policy.allowedCategories && policy.allowedCategories.length > 0) {
    const category = candidate.metadata?.category ?? "";
    if (!policy.allowedCategories.includes(category)) {
      return reject(
        marketId,
        "category_not_allowed",
        `market category "${category}" is not in allowed categories [${policy.allowedCategories.join(", ")}]`,
      );
    }
  }

  const safeUri = safeRedactUri(candidate.metaUri);
  return accept(
    marketId,
    `horizon ${horizonSecs}s, liquidity ${totalLiquidity} stroops, mode "${candidate.resolutionMode}", metaUri "${safeUri}"`,
  );
}

// ─── Batch filter ─────────────────────────────────────────────────────────────

/**
 * Apply `filterMarket` to every candidate in `candidates`, splitting results
 * into separate accepted and rejected arrays. Each candidate is evaluated
 * independently; no shared state is mutated.
 */
export function filterMarkets(
  candidates: MarketCandidate[],
  policy: MarketFilterPolicy,
): { accepted: FilterAccepted[]; rejected: FilterRejected[] } {
  const accepted: FilterAccepted[] = [];
  const rejected: FilterRejected[] = [];
  for (const candidate of candidates) {
    const result = filterMarket(candidate, policy);
    if (result.accepted) {
      accepted.push(result);
    } else {
      rejected.push(result);
    }
  }
  return { accepted, rejected };
}

// ─── Safety assertion ─────────────────────────────────────────────────────────

/**
 * Runtime guard against implementation bugs that could place an `accepted:true`
 * record into a rejected array. The type system prevents this under correct
 * usage; this assertion defends against unsafe casts or future refactors.
 *
 * This function never throws in correct operation. If it does throw, there is
 * a bug in the caller or in this module.
 */
export function assertNoSubmit(rejected: FilterRejected[]): void {
  for (const item of rejected) {
    if ((item as FilterResult).accepted === true) {
      throw new Error(
        `assertNoSubmit: corrupted result — marketId ${(item as FilterResult).marketId} has accepted:true in the rejected array`,
      );
    }
  }
}

// ─── Trace formatting ─────────────────────────────────────────────────────────

/**
 * Produce a multi-line human-readable trace summarising a mixed set of filter
 * results. Suitable for operator logs and for passing to the reasoning-registry
 * trace publisher.
 *
 * Each line is prefixed with ACCEPT or REJECT followed by the marketId and the
 * structured reason (for rejections) or the acceptance summary. The trace is
 * deterministic given the same inputs.
 */
export function traceFilterResults(results: FilterResult[]): string {
  if (results.length === 0) return "(no markets evaluated)";
  const lines: string[] = [];
  for (const result of results) {
    if (result.accepted) {
      lines.push(`ACCEPT market=${result.marketId} | ${result.trace}`);
    } else {
      lines.push(`REJECT market=${result.marketId} reason=${result.reason} | ${result.trace}`);
    }
  }
  return lines.join("\n");
}
