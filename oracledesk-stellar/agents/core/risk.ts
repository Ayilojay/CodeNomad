import { createHash } from "crypto";

export interface SignalObservation {
  value: number;
  timestamp: number;
  sourceId: string;
  evidenceHash: string;
}

export interface NormalizedSignal extends SignalObservation {
  ageMs: number;
}

export interface SignalAdapterOptions {
  /** Maximum allowed age of an observation in milliseconds. */
  freshnessWindowMs: number;
  /** Maximum tolerated clock skew into the future in milliseconds. */
  maxClockSkewMs?: number;
  /** Optional clock injection for deterministic tests. */
  now?: () => number;
}

export type SignalRejectionReason =
  | "malformed"
  | "future"
  | "stale"
  | "duplicate";

export class SignalRejectedError extends Error {
  readonly reason: SignalRejectionReason;

  constructor(reason: SignalRejectionReason, message: string) {
    super(message);
    this.name = "SignalRejectedError";
    this.reason = reason;
  }
}

const EVIDENCE_HASH_PATTERN = /^[a-f0-9]{64}$/i;
const REDACTED = "[redacted]";
const CREDENTIAL_PATTERN =
  /((?:api[_-]?key|secret|token|password|authorization|bearer)\s*[:=]\s*)([^\s,;]+)/gi;

/**
 * Redact credential-like substrings from free-form provider text so they never
 * leak into logs or evidence payloads.
 */
export function redactCredentials(input: string): string {
  return input.replace(CREDENTIAL_PATTERN, (_match, prefix: string) => `${prefix}${REDACTED}`);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function assertWellFormed(observation: unknown): asserts observation is SignalObservation {
  if (typeof observation !== "object" || observation === null) {
    throw new SignalRejectedError("malformed", "observation must be an object");
  }
  const candidate = observation as Record<string, unknown>;
  if (!isFiniteNumber(candidate.value)) {
    throw new SignalRejectedError("malformed", "observation value must be a finite number");
  }
  if (!isFiniteNumber(candidate.timestamp)) {
    throw new SignalRejectedError("malformed", "observation timestamp must be a finite number");
  }
  if (typeof candidate.sourceId !== "string" || candidate.sourceId.trim() === "") {
    throw new SignalRejectedError("malformed", "observation sourceId must be a non-empty string");
  }
  if (
    typeof candidate.evidenceHash !== "string" ||
    !EVIDENCE_HASH_PATTERN.test(candidate.evidenceHash)
  ) {
    throw new SignalRejectedError(
      "malformed",
      "observation evidenceHash must be a 64-character hex digest",
    );
  }
}

/**
 * Normalize a raw provider observation into a canonical signal record, enforcing
 * provenance (sourceId + evidenceHash) and freshness (no future, no stale, no
 * duplicate) guarantees. Throws SignalRejectedError on any violation.
 */
export function normalizeSignal(
  observation: unknown,
  options: SignalAdapterOptions,
  seenEvidenceHashes: Set<string> = new Set(),
): NormalizedSignal {
  assertWellFormed(observation);

  const now = options.now ? options.now() : Date.now();
  const maxClockSkewMs = options.maxClockSkewMs ?? 0;
  const ageMs = now - observation.timestamp;

  if (ageMs < -maxClockSkewMs) {
    throw new SignalRejectedError(
      "future",
      `observation timestamp is ${-ageMs}ms in the future (max skew ${maxClockSkewMs}ms)`,
    );
  }
  if (ageMs > options.freshnessWindowMs) {
    throw new SignalRejectedError(
      "stale",
      `observation is ${ageMs}ms old (freshness window ${options.freshnessWindowMs}ms)`,
    );
  }

  const evidenceHash = observation.evidenceHash.toLowerCase();
  if (seenEvidenceHashes.has(evidenceHash)) {
    throw new SignalRejectedError("duplicate", "observation evidenceHash already processed");
  }
  seenEvidenceHashes.add(evidenceHash);

  return {
    value: observation.value,
    timestamp: observation.timestamp,
    sourceId: observation.sourceId.trim(),
    evidenceHash,
    ageMs,
  };
}

/**
 * Compute a deterministic evidence hash for a provider payload. Useful for
 * adapters that receive raw payloads without a precomputed digest.
 */
export function computeEvidenceHash(payload: unknown): string {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  return createHash("sha256").update(serialized).digest("hex");
}

export interface AgentRiskState {
  now: bigint;
  global: {
    maxTrade: bigint;
    maxMarket: bigint;
    maxDaily: bigint;
    maxNetExposure: bigint;
  };
  agent: AgentRiskPolicy;
  usage: {
    global: AgentUsageWindow;
    agent: AgentUsageWindow;
  };
  /** Treasury's current token balance before a possible yield withdrawal. */
  treasuryBalance: bigint;
  /** Amount currently deployed into yield strategies. */
  yieldDeployed: bigint;
  /** Optional per-market exposure already booked, keyed by market id. */
  marketExposure?: Record<string, bigint>;
}

export interface AgentRiskPolicy {
  maxTrade: bigint;
  maxMarket: bigint;
  maxDaily: bigint;
  maxNetExposure: bigint;
}

export interface AgentUsageWindow {
  day: bigint;
  dailyNotional: bigint;
  netExposure: bigint;
}

/**
 * A single deployment of an agent against a market. Multiple deployments may
 * share the same underlying market liquidity, so aggregate risk must be
 * evaluated across all of them rather than per-instance.
 */
export interface AgentDeployment {
  id: string;
  marketId: string;
  /** Notional currently at risk in this deployment. */
  notional: bigint;
  /** Fraction (0..1) of the deployment exposed to the market's shared liquidity. */
  liquidityShare: number;
}

/**
 * A correlated stress scenario: a set of markets that move together, the
 * drawdown applied to each, and the shared liquidity available to absorb it.
 */
export interface CorrelatedStressScenario {
  id: string;
  /** Markets assumed to be perfectly correlated in this scenario. */
  marketIds: string[];
  /** Fractional drawdown (0..1) applied simultaneously to every market. */
  drawdown: number;
  /** Shared liquidity pool (in token units) backing the correlated markets. */
  sharedLiquidity: bigint;
}

export interface DeploymentStressResult {
  deploymentId: string;
  marketId: string;
  /** Loss booked to this deployment under the scenario. */
  loss: bigint;
  /** Portion of the loss that could not be covered by shared liquidity. */
  uncoveredLoss: bigint;
}

export interface TreasuryStressReport {
  scenarioId: string;
  /** Worst-case capital at risk across all deployments in the scenario. */
  capitalAtRisk: bigint;
  /** Total loss across deployments after shared-liquidity absorption. */
  totalLoss: bigint;
  /** Loss that exceeds shared liquidity and must be borne by the treasury. */
  uncoveredLoss: bigint;
  /** Per-deployment breakdown for operator inspection. */
  deployments: DeploymentStressResult[];
  /**
   * Controls that act on-chain (enforced by contracts) versus off-chain
   * (advisory only). Operators must not rely on off-chain controls for safety.
   */
  onChainControls: string[];
  offChainControls: string[];
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function toBigIntFraction(amount: bigint, fraction: number): bigint {
  // Scale to basis points to keep bigint math deterministic.
  const bps = BigInt(Math.round(clampFraction(fraction) * 10_000));
  return (amount * bps) / 10_000n;
}

/**
 * Evaluate a treasury-wide loss and exposure stress model. Correlated markets
 * draw down simultaneously; losses are first absorbed by the shared liquidity
 * pool, and any remainder is reported as uncovered treasury loss. The report
 * also enumerates which controls act on-chain so operators can reason about
 * enforceable guarantees.
 */
export function evaluateTreasuryStress(
  scenario: CorrelatedStressScenario,
  deployments: AgentDeployment[],
): TreasuryStressReport {
  const drawdown = clampFraction(scenario.drawdown);
  const correlated = new Set(scenario.marketIds);
  const affected = deployments.filter((d) => correlated.has(d.marketId));

  let capitalAtRisk = 0n;
  let totalLoss = 0n;
  const results: DeploymentStressResult[] = [];

  for (const deployment of affected) {
    const loss = toBigIntFraction(deployment.notional, drawdown);
    capitalAtRisk += deployment.notional;
    totalLoss += loss;
    results.push({
      deploymentId: deployment.id,
      marketId: deployment.marketId,
      loss,
      uncoveredLoss: 0n,
    });
  }

  const sharedLiquidity = scenario.sharedLiquidity > 0n ? scenario.sharedLiquidity : 0n;
  const uncoveredLoss = totalLoss > sharedLiquidity ? totalLoss - sharedLiquidity : 0n;

  // Attribute uncovered loss proportionally across deployments (deterministic).
  if (uncoveredLoss > 0n && totalLoss > 0n) {
    let remaining = uncoveredLoss;
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i];
      if (i === results.length - 1) {
        result.uncoveredLoss = remaining;
      } else {
        const share = (result.loss * uncoveredLoss) / totalLoss;
        result.uncoveredLoss = share;
        remaining -= share;
      }
    }
  }

  return {
    scenarioId: scenario.id,
    capitalAtRisk,
    totalLoss,
    uncoveredLoss,
    deployments: results,
    onChainControls: [
      "maxTrade",
      "maxMarket",
      "maxDaily",
      "maxNetExposure",
      "treasuryBalance",
    ],
    offChainControls: ["signalFreshness", "slippageEstimate", "feeEstimate"],
  };
}

export type PositionConstraint =
  | "exposure_cap"
  | "market_cap"
  | "daily_cap"
  | "trade_cap"
  | "available_capital"
  | "onchain_limit"
  | "slippage"
  | "fees"
  | "signal";

export interface MarketSizingInput {
  marketId: string;
  /** Desired notional before portfolio-level constraints are applied. */
  desiredNotional: bigint;
  /** Estimated slippage in basis points for this market. */
  slippageBps: number;
  /** Estimated fee in basis points for this market. */
  feeBps: number;
  /** Optional on-chain per-market limit (e.g. contract-enforced cap). */
  onchainLimit?: bigint;
  /** Optional signal strength in [-1, 1]; 0 or negative yields no position. */
  signalStrength?: number;
}

export interface PortfolioSizingRequest {
  state: AgentRiskState;
  markets: MarketSizingInput[];
  /** Maximum fraction (0..1) of available capital deployable per run. */
  maxCapitalFraction?: number;
  /** Maximum tolerated slippage in basis points; positions above are skipped. */
  maxSlippageBps?: number;
  /** Maximum tolerated fee in basis points; positions above are skipped. */
  maxFeeBps?: number;
}

export interface SizedPosition {
  marketId: string;
  notional: bigint;
  /** Factors that constrained this position, in deterministic order. */
  constrainedBy: PositionConstraint[];
  /** Net edge after slippage and fees, in basis points. */
  netEdgeBps: number;
}

export interface PortfolioSizingResult {
  positions: SizedPosition[];
  /** Total notional proposed across all markets. */
  totalNotional: bigint;
  /** Remaining available capital after sizing. */
  remainingCapital: bigint;
  /** Remaining net exposure headroom after sizing. */
  remainingExposure: bigint;
}

function minBigInt(values: bigint[]): bigint {
  let result = values[0];
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] < result) result = values[i];
  }
  return result;
}

/**
 * Size proposed positions across all open markets against total portfolio
 * exposure, available capital, and on-chain limits. Each position records the
 * factors that constrained it so operators can audit why a size was chosen.
 * This function is purely observational: it never submits transactions.
 */
export function sizePortfolioPositions(
  request: PortfolioSizingRequest,
): PortfolioSizingResult {
  const { state, markets } = request;
  const maxCapitalFraction = clampFraction(request.maxCapitalFraction ?? 1);
  const maxSlippageBps = request.maxSlippageBps ?? Number.POSITIVE_INFINITY;
  const maxFeeBps = request.maxFeeBps ?? Number.POSITIVE_INFINITY;

  const availableCapital =
    state.treasuryBalance > state.yieldDeployed
      ? state.treasuryBalance - state.yieldDeployed
      : 0n;
  const capitalBudget = toBigIntFraction(availableCapital, maxCapitalFraction);

  const globalExposureHeadroom =
    state.global.maxNetExposure > state.usage.global.netExposure
      ? state.global.maxNetExposure - state.usage.global.netExposure
      : 0n;
  const agentExposureHeadroom =
    state.agent.maxNetExposure > state.usage.agent.netExposure
      ? state.agent.maxNetExposure - state.usage.agent.netExposure
      : 0n;
  const globalDailyHeadroom =
    state.global.maxDaily > state.usage.global.dailyNotional
      ? state.global.maxDaily - state.usage.global.dailyNotional
      : 0n;
  const agentDailyHeadroom =
    state.agent.maxDaily > state.usage.agent.dailyNotional
      ? state.agent.maxDaily - state.usage.agent.dailyNotional
      : 0n;

  let remainingCapital = capitalBudget;
  let remainingExposure = minBigInt([globalExposureHeadroom, agentExposureHeadroom]);
  let remainingDaily = minBigInt([globalDailyHeadroom, agentDailyHeadroom]);

  const positions: SizedPosition[] = [];
  let totalNotional = 0n;

  // Deterministic ordering by marketId so repeated runs are byte-stable.
  const ordered = [...markets].sort((a, b) =>
    a.marketId < b.marketId ? -1 : a.marketId > b.marketId ? 1 : 0,
  );

  for (const market of ordered) {
    const constrainedBy: PositionConstraint[] = [];

    if (market.signalStrength !== undefined && market.signalStrength <= 0) {
      constrainedBy.push("signal");
      positions.push({
        marketId: market.marketId,
        notional: 0n,
        constrainedBy,
        netEdgeBps: 0,
      });
      continue;
    }

    const netEdgeBps = -market.slippageBps - market.feeBps;
    if (market.slippageBps > maxSlippageBps) {
      constrainedBy.push("slippage");
    }
    if (market.feeBps > maxFeeBps) {
      constrainedBy.push("fees");
    }
    if (constrainedBy.length > 0) {
      positions.push({
        marketId: market.marketId,
        notional: 0n,
        constrainedBy,
        netEdgeBps,
      });
      continue;
    }

    const existingMarketExposure = state.marketExposure?.[market.marketId] ?? 0n;
    const marketHeadroom =
      state.agent.maxMarket > existingMarketExposure
        ? state.agent.maxMarket - existingMarketExposure
        : 0n;

    const candidates: bigint[] = [
      market.desiredNotional,
      state.global.maxTrade,
      state.agent.maxTrade,
      marketHeadroom,
      remainingCapital,
      remainingExposure,
      remainingDaily,
    ];
    if (market.onchainLimit !== undefined) {
      candidates.push(market.onchainLimit);
    }

    const sized = minBigInt(candidates);

    if (sized < market.desiredNotional) {
      if (state.global.maxTrade < market.desiredNotional || state.agent.maxTrade < market.desiredNotional) {
        constrainedBy.push("trade_cap");
      }
      if (marketHeadroom < market.desiredNotional) {
        constrainedBy.push("market_cap");
      }
      if (remainingCapital < market.desiredNotional) {
        constrainedBy.push("available_capital");
      }
      if (remainingExposure < market.desiredNotional) {
        constrainedBy.push("exposure_cap");
      }
      if (remainingDaily < market.desiredNotional) {
        constrainedBy.push("daily_cap");
      }
      if (market.onchainLimit !== undefined && market.onchainLimit < market.desiredNotional) {
        constrainedBy.push("onchain_limit");
      }
    }

    const notional = sized > 0n ? sized : 0n;
    remainingCapital -= notional;
    remainingExposure -= notional;
    remainingDaily -= notional;
    totalNotional += notional;

    positions.push({
      marketId: market.marketId,
      notional,
      constrainedBy,
      netEdgeBps,
    });
  }

  return {
    positions,
    totalNotional,
    remainingCapital,
    remainingExposure,
  };
}
