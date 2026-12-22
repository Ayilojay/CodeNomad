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

export interface MarketClosureWindow {
  /** Ledger sequence at which the market closes for trading. */
  closeLedger: number;
  /** Optional grace period (in ledgers) after close during which settlement is allowed. */
  settlementGraceLedgers?: number;
}

export type MarketPhase = "open" | "closing" | "closed" | "settled";

export interface MarketClosureState {
  phase: MarketPhase;
  /** True when new trades may be submitted. */
  tradingAllowed: boolean;
  /** True when the market is at or past its close ledger. */
  closed: boolean;
  /** Ledgers remaining until close (0 once closed). */
  ledgersToClose: number;
}

/**
 * Evaluate a market's lifecycle phase against the current ledger. Deterministic
 * so close-time races (same-ledger price movement, delayed events) can be
 * simulated without wall-clock dependence.
 */
export function evaluateMarketClosure(
  window: MarketClosureWindow,
  currentLedger: number,
): MarketClosureState {
  const grace = Math.max(0, window.settlementGraceLedgers ?? 0);
  const ledgersToClose = Math.max(0, window.closeLedger - currentLedger);

  if (currentLedger < window.closeLedger) {
    return {
      phase: ledgersToClose <= 1 ? "closing" : "open",
      tradingAllowed: true,
      closed: false,
      ledgersToClose,
    };
  }

  if (currentLedger < window.closeLedger + grace) {
    return {
      phase: "closed",
      tradingAllowed: false,
      closed: true,
      ledgersToClose: 0,
    };
  }

  return {
    phase: "settled",
    tradingAllowed: false,
    closed: true,
    ledgersToClose: 0,
  };
}

export interface BoundedRetryOptions {
  /** Maximum number of attempts, including the first. */
  maxAttempts: number;
  /** Base delay in milliseconds for exponential backoff. */
  baseDelayMs: number;
  /** Upper bound on any single backoff delay. */
  maxDelayMs?: number;
  /** Optional clock injection for deterministic tests. */
  now?: () => number;
  /** Optional sleep injection for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface BoundedRetryResult<T> {
  ok: boolean;
  value?: T;
  error?: unknown;
  attempts: number;
  /** Total backoff time waited across retries, in milliseconds. */
  waitedMs: number;
}

/**
 * Run an operation with a strictly bounded number of retries and capped
 * exponential backoff. Never retries more than `maxAttempts` times, so a
 * transient RPC outage cannot spin unboundedly.
 */
export async function runWithBoundedRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: BoundedRetryOptions,
): Promise<BoundedRetryResult<T>> {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts));
  const maxDelayMs = options.maxDelayMs ?? options.baseDelayMs * 2 ** (maxAttempts - 1);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? (() => Date.now());

  let waitedMs = 0;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const value = await operation(attempt);
      return { ok: true, value, attempts: attempt, waitedMs };
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts) break;
      const delay = Math.min(maxDelayMs, options.baseDelayMs * 2 ** (attempt - 1));
      const startedAt = now();
      await sleep(delay);
      waitedMs += Math.max(0, now() - startedAt);
    }
  }

  return { ok: false, error: lastError, attempts: maxAttempts, waitedMs };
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
  /**
   * Optional correlation groups used to aggregate exposure across markets that
   * move together. Markets not listed in any group are treated as their own
   * singleton group, and unknown relationships never relax limits.
   */
  correlationGroups?: CorrelationGroup[];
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
 * A configurable correlation group: markets whose outcomes are assumed to be
 * correlated for exposure aggregation purposes.
 */
export interface CorrelationGroup {
  id: string;
  marketIds: string[];
  /**
   * Optional cap on aggregate exposure across the group. When omitted, the
   * group is bounded by the agent's maxNetExposure so unknown correlation can
   * never increase risk limits.
   */
  maxExposure?: bigint;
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
  const perDeployment: DeploymentStressResult[] = [];

  for (const deployment of relevant) {
    const loss = toBigIntFraction(deployment.notional, drawdown);
    capitalAtRisk += deployment.notional;
    totalLoss += loss;
    perDeployment.push({
      deploymentId: deployment.id,
      marketId: deployment.marketId,
      loss,
      uncoveredLoss: 0n,
    });
  }

  let remainingLiquidity = scenario.sharedLiquidity > 0n ? scenario.sharedLiquidity : 0n;
  let uncoveredLoss = 0n;

  for (const result of perDeployment) {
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
    deployments: perDeployment,
    onChainControls: [
      "maxTrade",
      "maxMarket",
      "maxDaily",
      "maxNetExposure",
      "treasuryBalance",
    ],
    offChainControls: ["signalFreshness", "boundedRetry", "marketClosurePhase"],
  };
}
