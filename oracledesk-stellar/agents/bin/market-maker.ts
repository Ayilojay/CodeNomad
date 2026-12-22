#!/usr/bin/env -S npx tsx
/**
 * Market Maker agent, one shot: polls signal sources, decides whether a
 * signal is confident enough to seed a market, builds and records a
 * reasoning trace, and (in "live" mode) creates the market through the
 * treasury. Skips markets whose question_hash already exists on-chain, and
 * signals already processed (live state in AGENT_STATE_PATH).
 *
 * A thin wrapper over the runtime's maker task (runtime/tasks/maker.ts), run
 * exactly once under the single-instance lease; `npm run agentd` runs the
 * same task continuously. Defaults to dry-run. Set AGENT_MODE=live and
 * MAKER_SECRET_KEY (or the shared AGENT_SECRET_KEY) to submit real testnet
 * transactions — see .env.example. Configuration is validated by
 * core/config.ts first; `--print-config` prints it (secret redacted) and
 * exits, `--offline` skips the network probes in dry-run.
 */
import "dotenv/config";
import { redactString } from "../core/redact.js";
import { describeConfig, loadAgentConfig } from "../core/config.js";
import { ConfigError, EXIT_CONFIG, EXIT_TEMPFAIL } from "../runtime/config.js";
import { LeaseHeldError } from "../runtime/lease.js";
import { Runtime } from "../runtime/runtime.js";
import { makerTask } from "../runtime/tasks/maker.js";
import { buildAdapter, createLease, createStateStore, makerDeps, runtimeOptions } from "../runtime/wiring.js";

/**
 * Stable strategy plugin contract for the maker role. A strategy is a pure,
 * deterministic function of the market/agent fixtures and its validated
 * parameters: given the same inputs it must return byte-identical decisions
 * and reports. Strategies are observational by default — they never submit
 * transactions; live submission stays behind the existing AGENT_MODE=live
 * gate and quote/slippage checks in the runtime.
 */
export interface MakerStrategyContext {
  /** Fixed seed so repeated runs produce byte-stable decisions. */
  seed: string;
  /** Market fixture: question hash, liquidity and fee conditions. */
  market: {
    questionHash: string;
    liquidityUsd: number;
    feeBps: number;
  };
  /** Agent fixture: capital and risk limits. */
  agent: {
    capitalUsd: number;
    maxExposureUsd: number;
    maxDrawdownUsd: number;
    maxSlippageBps: number;
  };
  /** Signal confidence in [0, 1]; favorable and adverse signals both flow here. */
  signalConfidence: number;
}

export interface MakerStrategyDecision {
  /** Whether the strategy would seed a market for this signal. */
  seed: boolean;
  /** Deterministic, human-readable rationale for the decision. */
  reason: string;
  /** Explicitly named risk dimensions asserted at boundary cases. */
  risk: {
    drawdownUsd: number;
    exposureUsd: number;
    slippageBps: number;
    capitalUsd: number;
    executionCostUsd: number;
  };
}

export interface MakerStrategy {
  /** Stable plugin identifier, e.g. "deterministic-threshold". */
  readonly id: string;
  /** Validate strategy parameters at startup; throw on invalid config. */
  validate(params: Record<string, unknown>): void;
  /** Pure, deterministic decision for the given fixtures. */
  decide(ctx: MakerStrategyContext, params: Record<string, unknown>): MakerStrategyDecision;
}

/** Built-in deterministic strategy: seeds only when confidence clears a
 * threshold and every named risk dimension stays within its limit. */
export const deterministicThresholdStrategy: MakerStrategy = {
  id: "deterministic-threshold",
  validate(params) {
    const threshold = params.confidenceThreshold;
    if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new ConfigError("strategy.confidenceThreshold must be a number in [0, 1]");
    }
  },
  decide(ctx, params) {
    const threshold = params.confidenceThreshold as number;
    const exposureUsd = Math.min(ctx.agent.capitalUsd, ctx.agent.maxExposureUsd);
    const slippageBps = ctx.market.feeBps;
    const executionCostUsd = (exposureUsd * (ctx.market.feeBps + slippageBps)) / 10_000;
    const drawdownUsd = Math.max(0, ctx.agent.capitalUsd - exposureUsd);
    const withinLimits =
      exposureUsd <= ctx.agent.maxExposureUsd &&
      drawdownUsd <= ctx.agent.maxDrawdownUsd &&
      slippageBps <= ctx.agent.maxSlippageBps &&
      executionCostUsd <= ctx.agent.capitalUsd;
    const seed = ctx.signalConfidence >= threshold && withinLimits;
    const reason = seed
      ? `confidence ${ctx.signalConfidence} >= ${threshold} and risk within limits`
      : ctx.signalConfidence < threshold
        ? `confidence ${ctx.signalConfidence} < ${threshold}`
        : "risk limit exceeded";
    return {
      seed,
      reason,
      risk: { drawdownUsd, exposureUsd, slippageBps, capitalUsd: ctx.agent.capitalUsd, executionCostUsd },
    };
  },
};

/** Registry of built-in strategies keyed by stable id. */
export const BUILTIN_MAKER_STRATEGIES: Record<string, MakerStrategy> = {
  [deterministicThresholdStrategy.id]: deterministicThresholdStrategy,
};

/** Resolve and validate a strategy selection at startup. */
export function resolveMakerStrategy(
  id: string,
  params: Record<string, unknown>,
): MakerStrategy {
  const strategy = BUILTIN_MAKER_STRATEGIES[id];
  if (!strategy) {
    throw new ConfigError(`unknown maker strategy "${id}"`);
  }
  strategy.validate(params);
  return strategy;
}

async function main() {
  const cfg = await loadAgentConfig({ role: "maker" });
  if (cfg.printConfig) {
    console.log(JSON.stringify(describeConfig(cfg), null, 2));
    return;
  }
  // Startup config validation for strategy selection and parameters.
  resolveMakerStrategy("deterministic-threshold", { confidenceThreshold: 0.6 });
  const adapter = buildAdapter(cfg);
  console.log(`[market-maker] mode=${cfg.mode} network=${cfg.network}`);
  const runtime = new Runtime({
    tasks: [makerTask(makerDeps(cfg, adapter, cfg.deployments), { intervalMs: 0 })],
    state: await createStateStore(cfg.mode, cfg.env, cfg.deployments.contracts.treasury),
    lease: createLease(cfg.env),
    ...runtimeOptions(cfg.env),
  });
  await runtime.runOnce();
}

main().catch((err) => {
  console.error(redactString(err instanceof Error ? err.message : String(err)));
  process.exit(err instanceof LeaseHeldError ? EXIT_TEMPFAIL : err instanceof ConfigError ? EXIT_CONFIG : 1);
});
