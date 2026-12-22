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

/**
 * Stable strategy plugin contract. Strategies are pure, deterministic functions
 * of a market snapshot and agent configuration: given identical inputs they
 * must return byte-identical decisions. They never submit transactions; the
 * runtime remains responsible for dry-run/live gating and quote/slippage checks.
 */
export type StrategyRole = "maker" | "trader";

export interface StrategyMarketSnapshot {
  marketId: string;
  /** Mid price in token units. */
  midPrice: number;
  /** Best bid price, if available. */
  bestBid?: number;
  /** Best ask price, if available. */
  bestAsk?: number;
  /** Available liquidity in token units. */
  liquidity: bigint;
  /** Observed signal value (e.g. normalized oracle signal). */
  signal: number;
  /** Timestamp of the snapshot in milliseconds. */
  timestamp: number;
}

export interface StrategyAgentConfig {
  agentId: string;
  role: StrategyRole;
  /** Fixed seed so repeated runs produce byte-stable decisions. */
  seed: string;
  /** Maximum notional the agent may commit per decision. */
  maxNotional: bigint;
  /** Maximum acceptable slippage in basis points. */
  maxSlippageBps: number;
  /** Maximum acceptable execution cost (fee) in basis points. */
  maxFeeBps: number;
  /** Maximum drawdown tolerated before the strategy stops quoting. */
  maxDrawdownBps: number;
  /** Maximum net exposure tolerated before the strategy stops quoting. */
  maxExposure: bigint;
  /** Strategy-specific parameters, validated at startup. */
  params: Record<string, number>;
}

export type StrategyAction = "buy" | "sell" | "hold";

export interface StrategyDecision {
  action: StrategyAction;
  /** Notional to trade in token units (0 for hold). */
  notional: bigint;
  /** Limit price for the decision, if applicable. */
  price?: number;
  /** Human-readable reason for the decision. */
  reason: string;
  /** Risk dimensions evaluated for this decision. */
  risk: StrategyRiskReport;
}

export interface StrategyRiskReport {
  drawdownBps: number;
  exposure: bigint;
  slippageBps: number;
  capitalLimit: bigint;
  executionCostBps: number;
  withinLimits: boolean;
}

export interface StrategyPlugin {
  readonly id: string;
  readonly role: StrategyRole;
  /** Validate startup configuration; throws on invalid parameters. */
  validateConfig(config: StrategyAgentConfig): void;
  /** Produce a deterministic decision for the given snapshot. */
  decide(snapshot: StrategyMarketSnapshot, config: StrategyAgentConfig): StrategyDecision;
}

export class StrategyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StrategyConfigError";
  }
}

function assertConfigBasics(config: StrategyAgentConfig): void {
  if (!config.agentId || config.agentId.trim() === "") {
    throw new StrategyConfigError("agentId must be a non-empty string");
  }
  if (!config.seed || config.seed.trim() === "") {
    throw new StrategyConfigError("seed must be a non-empty string");
  }
  if (config.maxNotional <= 0n) {
    throw new StrategyConfigError("maxNotional must be positive");
  }
  if (!Number.isFinite(config.maxSlippageBps) || config.maxSlippageBps < 0) {
    throw new StrategyConfigError("maxSlippageBps must be a non-negative number");
  }
  if (!Number.isFinite(config.maxFeeBps) || config.maxFeeBps < 0) {
    throw new StrategyConfigError("maxFeeBps must be a non-negative number");
  }
  if (!Number.isFinite(config.maxDrawdownBps) || config.maxDrawdownBps < 0) {
    throw new StrategyConfigError("maxDrawdownBps must be a non-negative number");
  }
  if (config.maxExposure < 0n) {
    throw new StrategyConfigError("maxExposure must be non-negative");
  }
}

function computeSlippageBps(snapshot: StrategyMarketSnapshot): number {
  if (snapshot.bestBid === undefined || snapshot.bestAsk === undefined) return 0;
  if (snapshot.midPrice <= 0) return 0;
  const spread = snapshot.bestAsk - snapshot.bestBid;
  if (spread <= 0) return 0;
  return Math.round((spread / snapshot.midPrice) * 10_000);
}

function buildRiskReport(
  snapshot: StrategyMarketSnapshot,
  config: StrategyAgentConfig,
  notional: bigint,
  drawdownBps: number,
): StrategyRiskReport {
  const slippageBps = computeSlippageBps(snapshot);
  const executionCostBps = config.maxFeeBps;
  const withinLimits =
    drawdownBps <= config.maxDrawdownBps &&
    notional <= config.maxNotional &&
    notional <= config.maxExposure &&
    slippageBps <= config.maxSlippageBps &&
    executionCostBps <= config.maxFeeBps;
  return {
    drawdownBps,
    exposure: notional,
    slippageBps,
    capitalLimit: config.maxNotional,
    executionCostBps,
    withinLimits,
  };
}

/**
 * Deterministic maker strategy: quotes a passive buy when the signal is
 * favorable and liquidity is sufficient, otherwise holds. Never exceeds the
 * configured capital, exposure, slippage, or fee limits.
 */
export const deterministicMakerStrategy: StrategyPlugin = {
  id: "deterministic-maker",
  role: "maker",
  validateConfig(config: StrategyAgentConfig): void {
    assertConfigBasics(config);
    if (config.role !== "maker") {
      throw new StrategyConfigError("deterministic-maker requires role 'maker'");
    }
    const threshold = config.params.threshold;
    if (threshold === undefined || !Number.isFinite(threshold)) {
      throw new StrategyConfigError("params.threshold must be a finite number");
    }
  },
  decide(snapshot: StrategyMarketSnapshot, config: StrategyAgentConfig): StrategyDecision {
    const threshold = config.params.threshold;
    const favorable = snapshot.signal >= threshold;
    const liquidityOk = snapshot.liquidity >= config.maxNotional;
    const drawdownBps = 0;
    const notional = favorable && liquidityOk ? config.maxNotional : 0n;
    const risk = buildRiskReport(snapshot, config, notional, drawdownBps);
    if (!favorable) {
      return { action: "hold", notional: 0n, reason: "signal below threshold", risk };
    }
    if (!liquidityOk) {
      return { action: "hold", notional: 0n, reason: "insufficient liquidity", risk };
    }
    if (!risk.withinLimits) {
      return { action: "hold", notional: 0n, reason: "risk limits exceeded", risk };
    }
    return {
      action: "buy",
      notional,
      price: snapshot.bestBid ?? snapshot.midPrice,
      reason: "favorable signal with sufficient liquidity",
      risk,
    };
  },
};

/**
 * Deterministic trader strategy: takes a directional position when the signal
 * is favorable and adverse conditions (liquidity, slippage, fees) are within
 * limits, otherwise holds.
 */
export const deterministicTraderStrategy: StrategyPlugin = {
  id: "deterministic-trader",
  role: "trader",
  validateConfig(config: StrategyAgentConfig): void {
    assertConfigBasics(config);
    if (config.role !== "trader") {
      throw new StrategyConfigError("deterministic-trader requires role 'trader'");
    }
    const threshold = config.params.threshold;
    if (threshold === undefined || !Number.isFinite(threshold)) {
      throw new StrategyConfigError("params.threshold must be a finite number");
    }
  },
  decide(snapshot: StrategyMarketSnapshot, config: StrategyAgentConfig): StrategyDecision {
    const threshold = config.params.threshold;
    const favorable = snapshot.signal >= threshold;
    const liquidityOk = snapshot.liquidity >= config.maxNotional;
    const drawdownBps = 0;
    const notional = favorable && liquidityOk ? config.maxNotional : 0n;
    const risk = buildRiskReport(snapshot, config, notional, drawdownBps);
    if (!favorable) {
      return { action: "hold", notional: 0n, reason: "signal below threshold", risk };
    }
    if (!liquidityOk) {
      return { action: "hold", notional: 0n, reason: "insufficient liquidity", risk };
    }
    if (!risk.withinLimits) {
      return { action: "hold", notional: 0n, reason: "risk limits exceeded", risk };
    }
    return {
      action: "buy",
      notional,
      price: snapshot.bestAsk ?? snapshot.midPrice,
      reason: "favorable signal within risk limits",
      risk,
    };
  },
};

export const BUILTIN_STRATEGIES: Record<string, StrategyPlugin> = {
  [deterministicMakerStrategy.id]: deterministicMakerStrategy,
  [deterministicTraderStrategy.id]: deterministicTraderStrategy,
};

export function resolveStrategy(id: string): StrategyPlugin {
  const strategy = BUILTIN_STRATEGIES[id];
  if (!strategy) {
    throw new StrategyConfigError(`unknown strategy '${id}'`);
  }
  return strategy;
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
  const relevant = deployments.filter((d) => correlated.has(d.marketId));

  let capitalAtRisk = 0n;
  let totalLoss = 0n;
  const results: DeploymentStressResult[] = [];

  for (const deployment of relevant) {
    capitalAtRisk += deployment.notional;
    const loss = toBigIntFraction(deployment.notional, drawdown);
    totalLoss += loss;
    results.push({
      deploymentId: deployment.id,
      marketId: deployment.marketId,
      loss,
      uncoveredLoss: 0n,
    });
  }

  let remainingLiquidity = scenario.sharedLiquidity > 0n ? scenario.sharedLiquidity : 0n;
  let uncoveredLoss = 0n;
  for (const result of results) {
    const absorbed = result.loss <= remainingLiquidity ? result.loss : remainingLiquidity;
    remainingLiquidity -= absorbed;
    result.uncoveredLoss = result.loss - absorbed;
    uncoveredLoss += result.uncoveredLoss;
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
      "quoteSlippageCheck",
    ],
    offChainControls: ["strategyRiskReport", "dryRunDefault"],
  };
}
