/**
 * Typed, validated agent configuration (#107). Every agent entrypoint calls
 * `loadAgentConfig()` instead of reading `process.env`, so a bad value fails
 * startup with every problem listed at once, before any RPC call is made.
 *
 * Order of checks:
 *   1. environment variables (EnvSchema), strictly parsed;
 *   2. the deployment record (DeploymentsSchema), its network, and the
 *      documented *_CONTRACT_ID overrides;
 *   3. the signing key (live only) against the deployment's agent address;
 *   4. the mainnet interlock;
 *   5. network probes: RPC passphrase and contract instances. Mandatory in
 *      live mode, best effort in dry-run, skipped by --offline (dry-run only)
 *      and by --print-config.
 */
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, Keypair, StrKey, rpc, xdr } from "@stellar/stellar-sdk";
import { z } from "zod";
import { ConfigError, type AgentMode } from "../runtime/config.js";
import type { AgentRole, Deployments } from "../stellar/adapter.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Canonical passphrase and default RPC for each supported network. Mainnet
 * has no default RPC on purpose: pointing an agent at real funds must be an
 * explicit choice. */
export const NETWORKS = {
  testnet: { passphrase: "Test SDF Network ; September 2015", rpcUrl: "https://soroban-testnet.stellar.org" },
  futurenet: { passphrase: "Test SDF Future Network ; October 2022", rpcUrl: "https://rpc-futurenet.stellar.org" },
  local: { passphrase: "Standalone Network ; February 2017", rpcUrl: "http://localhost:8000/soroban/rpc" },
  mainnet: { passphrase: "Public Global Stellar Network ; September 2015", rpcUrl: undefined },
} as const;

export type NetworkName = keyof typeof NETWORKS;
const NETWORK_NAMES = Object.keys(NETWORKS) as [NetworkName, ...NetworkName[]];

/** Exact value AGENT_ALLOW_MAINNET must hold before mainnet is allowed. */
export const MAINNET_OPT_IN = "I_ACCEPT_REAL_FUNDS_";

/** Largest amount a contract i128 can hold. */
export const MAX_STROOPS = (1n << 127n) - 1n;
/** 100 USDC: the smallest seed a new market may be opened with. */
export const MIN_SEED_STROOPS = 1_000_000_000n;
const BPS_MAX = 10_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

/** Documented contract id overrides, applied after the deployment record is validated. */
export const CONTRACT_OVERRIDES = {
  USDC_CONTRACT_ID: "usdc",
  MARKET_CORE_CONTRACT_ID: "market_core",
  RESOLVER_CONTRACT_ID: "resolver",
  TREASURY_CONTRACT_ID: "treasury",
  REASONING_REGISTRY_CONTRACT_ID: "reasoning_registry",
} as const satisfies Record<string, keyof Deployments["contracts"]>;

/** Thrown for any invalid configuration. `issues` holds every problem found. */
export class AgentConfigError extends ConfigError {
  constructor(readonly issues: string[]) {
    super(`invalid agent configuration:\n  - ${issues.join("\n  - ")}`);
  }
}

// ─── Strategy plugin contract (#345) ─────────────────────────────────────────
// A stable, typed contract for maker/trader strategies. Strategies are pure
// functions of (config, market/agent fixture) so repeated runs with fixed
// seeds produce byte-stable decisions and reports. They are observational by
// default: a strategy only proposes an intent, and the existing live-mode gate
// plus quote/slippage checks remain the sole path to submitting transactions.

/** Built-in deterministic strategy identifiers. */
export const STRATEGY_NAMES = ["maker-quote", "trader-momentum", "trader-mean-reversion"] as const;
export type StrategyName = (typeof STRATEGY_NAMES)[number];

/** Explicitly named risk dimensions reported/enforced by every strategy. */
export interface StrategyRiskLimits {
  /** Max peak-to-trough drawdown in bps of starting capital. */
  maxDrawdownBps: number;
  /** Max gross exposure in stroops. */
  maxExposureStroops: bigint;
  /** Max tolerated slippage in bps. */
  maxSlippageBps: number;
  /** Max capital committed per decision in stroops. */
  maxCapitalStroops: bigint;
  /** Max calibration error in bps between predicted and realized edge. */
  maxCalibrationErrorBps: number;
  /** Max execution cost (fees + slippage) in bps of notional. */
  maxExecutionCostBps: number;
}

/** Deterministic market/agent fixture consumed by strategies. */
export interface StrategyMarketFixture {
  marketId: string;
  /** Mid price in stroops per share. */
  midPriceStroops: bigint;
  /** Best bid/ask liquidity available in stroops. */
  liquidityStroops: bigint;
  /** Fee in bps applied to notional. */
  feeBps: number;
  /** Signal in bps: positive favors YES, negative favors NO. */
  signalBps: number;
  /** Agent's current exposure in stroops. */
  exposureStroops: bigint;
  /** Agent's current drawdown in bps. */
  drawdownBps: number;
  /** Agent's available capital in stroops. */
  capitalStroops: bigint;
}

/** A single proposed action. Never submits a transaction on its own. */
export interface StrategyDecision {
  strategy: StrategyName;
  marketId: string;
  side: "buy" | "sell" | "hold";
  sizeStroops: bigint;
  limitPriceStroops: bigint;
  /** Estimated execution cost in bps of notional. */
  executionCostBps: number;
  /** Risk dimensions evaluated for this decision. */
  risk: StrategyRiskLimits;
  /** True when a risk limit blocked the action. */
  blocked: boolean;
  /** Deterministic, human-readable reason. */
  reason: string;
}

/** Stable plugin contract implemented by every built-in strategy. */
export interface StrategyPlugin {
  readonly name: StrategyName;
  readonly role: AgentRole;
  /** Validate strategy-specific parameters at startup. */
  validate(params: StrategyParams): string[];
  /** Pure, deterministic decision for a fixture. */
  decide(params: StrategyParams, fixture: StrategyMarketFixture): StrategyDecision;
}

/** Validated strategy parameters (all optional; defaults are deterministic). */
export interface StrategyParams {
  seed: number;
  minEdgeBps: number;
  confidenceThresholdBps: number;
  slippageBps: number;
  risk: StrategyRiskLimits;
}

/** Default risk limits derived from validated env config. */
export function defaultStrategyRisk(env: {
  SLIPPAGE_BPS?: number;
  MIN_TRADE_STROOPS?: bigint;
  TRADE_SIZE_STROOPS?: bigint;
}): StrategyRiskLimits {
  return {
    maxDrawdownBps: 2_000,
    maxExposureStroops: env.TRADE_SIZE_STROOPS ?? 100_000_000n,
    maxSlippageBps: env.SLIPPAGE_BPS ?? 50,
    maxCapitalStroops: env.TRADE_SIZE_STROOPS ?? 100_000_000n,
    maxCalibrationErrorBps: 500,
    maxExecutionCostBps: 200,
  };
}

/** Deterministic PRNG (mulberry32) seeded by a fixed integer. */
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

/** Shared risk gate: returns a blocked decision when any limit is breached. */
function applyRiskGate(
  base: Omit<StrategyDecision, "blocked" | "reason">,
  fixture: StrategyMarketFixture,
  risk: StrategyRiskLimits,
): StrategyDecision {
  const breaches: string[] = [];
  if (fixture.drawdownBps > risk.maxDrawdownBps) breaches.push("drawdown");
  if (fixture.exposureStroops + base.sizeStroops > risk.maxExposureStroops) breaches.push("exposure");
  if (base.sizeStroops > risk.maxCapitalStroops) breaches.push("capital");
  if (base.executionCostBps > risk.maxExecutionCostBps) breaches.push("execution-cost");
  if (risk.maxSlippageBps > 10_000) breaches.push("slippage");
  if (breaches.length > 0) {
    return { ...base, side: "hold", sizeStroops: 0n, blocked: true, reason: `blocked: ${breaches.join(",")}` };
  }
  return { ...base, blocked: false, reason: base.reason };
}

/** Built-in deterministic maker strategy: quotes around mid when edge clears. */
const makerQuoteStrategy: StrategyPlugin = {
  name: "maker-quote",
  role: "maker",
  validate(params) {
    const issues: string[] = [];
    if (!Number.isSafeInteger(params.seed) || params.seed < 0) issues.push("seed must be a non-negative integer");
    if (params.slippageBps < 0 || params.slippageBps > BPS_MAX) issues.push("slippageBps out of range");
    return issues;
  },
  decide(params, fixture) {
    const rand = seededRandom(params.seed);
    const jitter = Math.floor(rand() * 3);
    const edge = Math.abs(fixture.signalBps);
    const size = fixture.capitalStroops < params.risk.maxCapitalStroops ? fixture.capitalStroops : params.risk.maxCapitalStroops;
    const executionCostBps = fixture.feeBps + params.slippageBps;
    const side: StrategyDecision["side"] = edge >= params.minEdgeBps && fixture.liquidityStroops >= size ? (fixture.signalBps > 0 ? "buy" : "sell") : "hold";
    const limitPriceStroops = fixture.midPriceStroops + BigInt(jitter);
    const base = {
      strategy: "maker-quote" as const,
      marketId: fixture.marketId,
      side,
      sizeStroops: side === "hold" ? 0n : size,
      limitPriceStroops,
      executionCostBps,
      risk: params.risk,
    };
    return applyRiskGate({ ...base, reason: side === "hold" ? "edge-or-liquidity-insufficient" : `quote-${side}` }, fixture, params.risk);
  },
};

/** Built-in deterministic trader strategy: momentum on positive signal. */
const traderMomentumStrategy: StrategyPlugin = {
  name: "trader-momentum",
  role: "trader",
  validate(params) {
    const issues: string[] = [];
    if (!Number.isSafeInteger(params.seed) || params.seed < 0) issues.push("seed must be a non-negative integer");
    if (params.confidenceThresholdBps < 0 || params.confidenceThresholdBps > BPS_MAX) issues.push("confidenceThresholdBps out of range");
    return issues;
  },
  decide(params, fixture) {
    const rand = seededRandom(params.seed);
    const jitter = Math.floor(rand() * 2);
    const edge = fixture.signalBps;
    const size = fixture.capitalStroops < params.risk.maxCapitalStroops ? fixture.capitalStroops : params.risk.maxCapitalStroops;
    const executionCostBps = fixture.feeBps + params.slippageBps;
    const side: StrategyDecision["side"] = edge >= params.confidenceThresholdBps && fixture.liquidityStroops >= size ? "buy" : "hold";
    const limitPriceStroops = fixture.midPriceStroops + BigInt(jitter);
    const base = {
      strategy: "trader-momentum" as const,
      marketId: fixture.marketId,
      side,
      sizeStroops: side === "hold" ? 0n : size,
      limitPriceStroops,
      executionCostBps,
      risk: params.risk,
    };
    return applyRiskGate({ ...base, reason: side === "hold" ? "confidence-below-threshold" : "momentum-buy" }, fixture, params.risk);
  },
};

/** Built-in deterministic trader strategy: mean reversion on negative signal. */
const traderMeanReversionStrategy: StrategyPlugin = {
  name: "trader-mean-reversion",
  role: "trader",
  validate(params) {
    const issues: string[] = [];
    if (!Number.isSafeInteger(params.seed) || params.seed < 0) issues.push("seed must be a non-negative integer");
    if (params.minEdgeBps < 0 || params.minEdgeBps > BPS_MAX) issues.push("minEdgeBps out of range");
    return issues;
  },
  decide(params, fixture) {
    const rand = seededRandom(params.seed);
    const jitter = Math.floor(rand() * 2);
    const edge = -fixture.signalBps;
    const size = fixture.capitalStroops < params.risk.maxCapitalStroops ? fixture.capitalStroops : params.risk.maxCapitalStroops;
    const executionCostBps = fixture.feeBps + params.slippageBps;
    const side: StrategyDecision["side"] = edge >= params.minEdgeBps && fixture.liquidityStroops >= size ? "sell" : "hold";
    const limitPriceStroops = fixture.midPriceStroops + BigInt(jitter);
    const base = {
      strategy: "trader-mean-reversion" as const,
      marketId: fixture.marketId,
      side,
      sizeStroops: side === "hold" ? 0n : size,
      limitPriceStroops,
      executionCostBps,
      risk: params.risk,
    };
    return applyRiskGate({ ...base, reason: side === "hold" ? "edge-below-threshold" : "mean-reversion-sell" }, fixture, params.risk);
  },
};

/** Registry of built-in deterministic strategies keyed by name. */
export const STRATEGY_REGISTRY: Record<StrategyName, StrategyPlugin> = {
  "maker-quote": makerQuoteStrategy,
  "trader-momentum": traderMomentumStrategy,
  "trader-mean-reversion": traderMeanReversionStrategy,
};

/** Resolve a strategy by name, throwing AgentConfigError on unknown names. */
export function resolveStrategy(name: string): StrategyPlugin {
  if (!(STRATEGY_NAMES as readonly string[]).includes(name)) {
    throw new AgentConfigError([`STRATEGY must be one of ${STRATEGY_NAMES.join(", ")}, got ${JSON.stringify(name)}`]);
  }
  return STRATEGY_REGISTRY[name as StrategyName];
}

// ─── Field parsers ───────────────────────────────────────────────────────────
// Unset (undefined) takes the default. A set value, including "", must parse.

const DECIMAL = /^(0|[1-9][0-9]*)$/;

function intField(fallback: number | undefined, min: number, max: number) {
  return z.string().optional().transform((raw, ctx): number | undefined => {
    if (raw === undefined) return fallback;
    const n = DECIMAL.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      ctx.addIssue({ code: "custom", message: `must be an integer from ${min} to ${max}, got ${JSON.stringify(raw)}` });
      return z.NEVER;
    }
    return n;
  });
}

const bpsField = (fallback?: number) => intField(fallback, 0, BPS_MAX);

function stroopsField(fallback: bigint, min = 1n) {
  return z.string().optional().transform((raw, ctx): bigint => {
    if (raw === undefined) return fallback;
    if (!DECIMAL.test(raw)) {
      ctx.addIssue({ code: "custom", message: `must be a whole number of stroops, got ${JSON.stringify(raw)}` });
      return z.NEVER;
    }
    const n = BigInt(raw);
    if (n < min || n > MAX_STROOPS) {
      ctx.addIssue({ code: "custom", message: `must be from ${min} to ${MAX_STROOPS} stroops, got ${raw}` });
      return z.NEVER;
    }
    return n;
  });
}

function fractionField() {
  return z.string().optional().transform((raw, ctx): { numerator: bigint; denominator: bigint } => {
    if (raw === undefined) return { numerator: 1n, denominator: 4n };
    if (!/^(?:0|1)(?:\.\d{1,6})?$/.test(raw)) {
      ctx.addIssue({ code: "custom", message: `must be a decimal fraction greater than 0 and at most 1, got ${JSON.stringify(raw)}` });
      return z.NEVER;
    }
    const [whole, fractional = ""] = raw.split(".");
    const denominator = 10n ** BigInt(fractional.length);
    const numerator = BigInt(whole) * denominator + BigInt(fractional || "0");
    if (numerator <= 0n || numerator > denominator) {
      ctx.addIssue({ code: "custom", message: `must be greater than 0 and at most 1, got ${JSON.stringify(raw)}` });
      return z.NEVER;
    }
    return { numerator, denominator };
  });
}

/** Secrets and contract ids may be left blank (the .env.example template ships
 * them empty); blank means unset. Anything else must be a valid StrKey. */
const blankToUndefined = (v: unknown) => (v === "" ? undefined : v);
const secretField = z.preprocess(
  blankToUndefined,
  z.string().refine((v) => StrKey.isValidEd25519SecretSeed(v), "must be an S... secret key").optional(),
);
const contractIdField = z.preprocess(
  blankToUndefined,
  z.string().refine((v) => StrKey.isValidContract(v), "must be a C... contract id").optional(),
);
const nonEmptyPath = z.string().min(1, "must not be empty").optional();

/** Strategy selection and parameters validated at startup (#345). */
const strategyNameField = z
  .enum(STRATEGY_NAMES, { error: (i) => `must be one of ${STRATEGY_NAMES.join(", ")}, got ${JSON.stringify(i.input)}` })
  .optional();
const strategySeedField = intField(undefined, 0, 4_294_967_295);

export const EnvSchema = z.object({
  AGENT_MODE: z.enum(["dry-run", "live"], { error: (i) => `must be "dry-run" or "live", got ${JSON.stringify(i.input)}` }).default("dry-run"),
  STELLAR_NETWORK: z.enum(NETWORK_NAMES, { error: (i) => `must be one of ${NETWORK_NAMES.join(", ")}, got ${JSON.stringify(i.input)}` }).default("testnet"),
  STELLAR_NETWORK_PASSPHRASE: z.string().min(1, "must not be empty").optional(),
  STELLAR_RPC_URL: z.url({ protocol: /^https?$/, error: "must be an http(s) URL" }).optional(),
  AGENT_SECRET_KEY: secretField,
  MAKER_SECRET_KEY: secretField,
  TRADER_SECRET_KEY: secretField,
  DEPLOYMENTS_FILE: nonEmptyPath,
  DEPLOYMENTS_PATH: nonEmptyPath,
  TRACE_STORE_DIR: nonEmptyPath,
  STRATEGY: strategyNameField,
  STRATEGY_SEED: strategySeedField,
  MIN_EDGE_BPS: bpsField(500),
  CONFIDENCE_THRESHOLD_BPS: bpsField(1000),
  SLIPPAGE_BPS: bpsField(50),
  KELLY_FRACTION: fractionField(),
  SIZING_BUFFER_BPS: bpsField(25),
  MIN_TRADE_STROOPS: stroopsField(1_000_000n, 1n),
  FAIR_UNCERTAINTY_BPS: bpsField(500),
  FAIR_VALUE_BPS: bpsField(undefined),
  TRADE_SIZE_STROOPS: stroopsField(100_000_000n),
  DEFAULT_SEED_STROOPS: stroopsField(1_500_000_000n, MIN_SEED_STROOPS),
  DEADLINE_SECS: intField(60, 1, 86_400),
  MARKET_CLOSE_IN_SECS: intField(3600, 1, 365 * 86_400),
  AGENT_STARTUP_PROBE_TIMEOUT_MS: intField(DEFAULT_PROBE_TIMEOUT_MS, 1, 600_000),
  AGENT_ALLOW_MAINNET: z.string().optional(),
  EVENTS_STATE_DIR: nonEmptyPath,
  EVENTS_TRADE_THRESHOLD: stroopsField(500_000_000n),
  EVENTS_POLL_INTERVAL_MS: intField(10_000, 100, 3_600_000),
  EVENTS_PAGE_LIMIT: intField(100, 1, 10_000),
  EVENTS_START_LEDGER: intField(undefined, 1, 4_294_967_295),
  EVENTS_BACKFILL_MAX_PAGES: intField(10, 1, 1_000),
  EVENTS_CONCURRENCY: intField(4, 1, 64),
  EVENTS_MAX_ATTEMPTS: intField(5, 1, 100),
  EVENTS_DISPUTE_WINDOW_SECS: intField(600, 0, 30 * 86_400),
  ARB_ENABLED: z.enum(["0", "1", "false", "true"], { error: (i) => `must be 0, 1, false or true, got ${JSON.stringify(i.input)}` }).default("0"),
  ARB_RELATIONS_FILE: nonEmptyPath,
  ARB_JOURNAL_FILE: nonEmptyPath,
  ARB_MAX_NOTIONAL: stroopsField(1_000_000_000n),
  ARB_MIN_PROFIT_STROOPS: stroopsField(1_000_000n, 0n),
  ARB_MIN_PROFIT_BPS: bpsField(50),
  ARB_MAX_UNHEDGED_STROOPS:

/* … truncated 17656 chars — edit only what you need near the top … */
