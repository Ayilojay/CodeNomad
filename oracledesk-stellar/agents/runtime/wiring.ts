/**
 * Builds the real task dependencies, state store, lease and runtime options.
 * Trading and network settings come from the validated AgentConfig
 * (core/config.ts); only runtime knobs (lease, state file, backoff) are still
 * read from the environment. Shared by bin/agentd.ts and the one-shot CLIs so
 * all three behave the same.
 */
import { dirname, join } from "node:path";
import { Server } from "@stellar/stellar-sdk/rpc";
import { SnapshotCache } from "../core/state/state_cache.js";
import { ChainStateReader } from "../core/state/reader.js";
import { existingQuestionHashes, tradableMarkets } from "../core/state/select.js";
import { toMarketState } from "../core/state/types.js";
import type { MarketSignal, SignalSource } from "../core/strategy.js";
import { LocalTraceStore } from "../core/trace.js";
import type { AgentConfig, Tunables } from "../core/config.js";
import type { CapsView, SizingParams } from "../core/sizing.js";
import { StellarAdapter, type Deployments } from "../stellar/adapter.js";
import { assertNever, intEnv, type AgentMode } from "./config.js";
import { FileLease, NoLease, type Lease } from "./lease.js";
import type { RuntimeOptions } from "./runtime.js";
import { FileStateStore, MemoryStateStore, type StateStore } from "./state.js";
import type { MakerDeps } from "./tasks/maker.js";
import type { SettlerDeps } from "./tasks/settler.js";
import type { SnapshotDeps } from "./tasks/snapshot.js";
import { fixtureCandidates, type TraderCandidate, type TraderDeps } from "./tasks/trader.js";

/** Placeholder signal source until a real one is wired in (see docs/wave-issues).
 * Deterministic so dry-runs are reproducible. */
export const demoSignalSource: SignalSource = {
  name: "demo-fixture",
  async poll(): Promise<MarketSignal[]> {
    return [
      {
        summary: "Fixture signal for dry-run demonstration",
        proposedQuestion: "Will the OracleDesk Stellar port pass its testnet demo?",
        fairValueBps: 7500,
        source: "demo-fixture",
        observedAt: Math.floor(Date.now() / 1000),
      },
    ];
  },
};

/** The adapter for a validated config. Only live mode is handed the secret. */
export function buildAdapter(cfg: AgentConfig): StellarAdapter {
  const common = {
    networkPassphrase: cfg.networkPassphrase,
    rpcUrl: cfg.rpcUrl,
    agentAddress: cfg.agentAddress,
    deployments: cfg.deployments,
  };
  switch (cfg.mode) {
    case "live":
      return new StellarAdapter({ ...common, mode: "live", agentSecret: cfg.agentSecret });
    case "dry-run":
      return new StellarAdapter({ ...common, mode: "dry-run" });
    default:
      return assertNever(cfg.mode, "mode");
  }
}

function stateReader(rpcUrl: string, deployments: Deployments) {
  return new ChainStateReader({
    marketContractId: deployments.contracts.market_core,
    portfolioContractId: deployments.contracts.treasury,
    server: new Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") }),
  });
}

/** Chain-state market source: tradable markets the treasury can afford. */
export function chainCandidates(
  t: Tunables,
  deployments: Deployments,
  adapter: TraderDeps["adapter"],
): () => Promise<TraderCandidate[]> {
  const reader = stateReader(t.rpcUrl, deployments);
  const cache = new SnapshotCache();
  return async () => {
    const snapshot = await cache.get(() => reader.readSnapshot([]));
    const risk = await adapter.riskCaps?.();
    const canSize = risk !== undefined && adapter.marketExposure !== undefined && adapter.treasuryPosition !== undefined;
    const dailyHeadroom = risk?.dailyHeadroom ?? (risk ? risk.maxDaily - risk.dailyUsed : 0n);
    if (canSize && (snapshot.portfolio.availableCapital <= 0n || dailyHeadroom <= 0n)) return [];
    const markets = tradableMarkets(snapshot);
    return Promise.all(markets.map(async (m) => {
      const market = toMarketState(m);
      let holdings;
      let caps: CapsView | undefined;
      if (canSize && risk !== undefined) {
        const [position, exposure] = await Promise.all([
          adapter.treasuryPosition!(m.marketId),
          adapter.marketExposure!(m.marketId),
        ]);
        holdings = position;
        const available = snapshot.portfolio.availableCapital < dailyHeadroom
          ? snapshot.portfolio.availableCapital
          : dailyHeadroom;
        caps = {
          maxTrade: risk.maxTrade < t.trading.tradeSizeStroops ? risk.maxTrade : t.trading.tradeSizeStroops,
          maxMarket: risk.maxMarket,
          marketExposure: exposure,
          maxDaily: risk.maxDaily,
          dailyUsed: risk.dailyUsed,
          dailyHeadroom,
          availableCapital: available,
        };
      }
      return {
        market,
        // No external oracle yet: FAIR_VALUE_BPS or the market's own price (strategy.ts decides edge).
        fairValueBps: t.trading.fairValueBps ?? market.yesBps,
        creator: m.creator,
        questionHash: m.questionHash,
        ledger: snapshot.ledgers.max,
        holdings,
        caps,
        setsMinted: m.setsMinted,
      };
    }));
  };
}

export function makerDeps(t: Tunables, adapter: StellarAdapter, deployments: Deployments): MakerDeps {
  const reader = stateReader(t.rpcUrl, deployments);
  return {
    adapter,
    traceStore: new LocalTraceStore(t.traceStoreDir),
    signals: demoSignalSource,
    knownQuestionHashes: async () => existingQuestionHashes(await reader.readSnapshot([])),
    confidenceThresholdBps: t.maker.confidenceThresholdBps,
    defaultSeedStroops: t.maker.defaultSeedStroops,
    closeInSecs: t.maker.closeInSecs,
  };
}

/**
 * Trader deps. With deployments, markets come from chain state; without
 * (tests, an adapter not bound to a deployment) from the demo fixture.
 */
export function traderDeps(
  t: Tunables,
  adapter: TraderDeps["adapter"],
  deployments: Deployments | undefined,
  nowSecs: () => number,
  dueDiligence?: TraderDeps["dueDiligence"],
): TraderDeps {
  return {
    adapter,
    traceStore: new LocalTraceStore(t.traceStoreDir),
    candidates: deployments ? chainCandidates(t, deployments, adapter) : () => fixtureCandidates(nowSecs()),
    treasury: deployments?.contracts.treasury,
    minEdgeBps: t.trading.minEdgeBps,
    tradeSizeStroops: t.trading.tradeSizeStroops,
    slippageBps: BigInt(t.trading.slippageBps),
    sizingParams: {
      kellyFractionNumerator: t.trading.kellyFraction.numerator,
      kellyFractionDenominator: t.trading.kellyFraction.denominator,
      bufferBps: BigInt(t.trading.sizingBufferBps),
      slippageBps: BigInt(t.trading.slippageBps),
      minTradeStroops: t.trading.minTradeStroops,
    } satisfies SizingParams,
    uncertaintyBps: BigInt(t.trading.fairUncertaintyBps),
    deadlineSecs: t.trading.deadlineSecs,
    nowSecs,
    dueDiligence,
  };
}

/**
 * Historical oracle snapshot deps. Shares the runtime's submission mutex,
 * lease and state store with the settler so a snapshot submission and a
 * settlement can never race on the same market.
 */
export function snapshotDeps(
  t: Tunables,
  adapter: StellarAdapter,
  deployments: Deployments,
  nowSecs: () => number,
): SnapshotDeps {
  const reader = stateReader(t.rpcUrl, deployments);
  return {
    adapter,
    traceStore: new LocalTraceStore(t.traceStoreDir),
    markets: async () => {
      const snapshot = await reader.readSnapshot([]);
      return snapshot.markets.map(toMarketState);
    },
    nowSecs,
    // Sample before the oracle's bounded history expires; leave a safety margin
    // so a retry after an RPC interruption still lands inside retention.
    leadSecs: t.snapshot.leadSecs,
    staleAfterSecs: t.snapshot.staleAfterSecs,
    maxAttempts: t.snapshot.maxAttempts,
    retryBackoffMs: t.snapshot.retryBackoffMs,
  };
}

/**
 * Settler deps. The submission mutex is injected by the runtime so the settler
 * and the snapshot task serialize their contract submissions.
 */
export function settlerDeps(
  t: Tunables,
  adapter: StellarAdapter,
  deployments: Deployments,
  nowSecs: () => number,
): SettlerDeps {
  const reader = stateReader(t.rpcUrl, deployments);
  return {
    adapter,
    traceStore: new LocalTraceStore(t.traceStoreDir),
    markets: async () => {
      const snapshot = await reader.readSnapshot([]);
      return snapshot.markets.map(toMarketState);
    },
    nowSecs,
    settlementGraceSecs: t.settler.graceSecs,
  };
}

export function statePath(env: NodeJS.ProcessEnv): string {
  return env.AGENT_STATE_PATH || "./.agent-state/state.json";
}

/**
 * Live: the JSON file at AGENT_STATE_PATH, scoped by treasury contract id.
 * Dry-run: in memory, so a rehearsal never claims real work as processed.
 */
export async function createStateStore(mode: AgentMode, env: NodeJS.ProcessEnv, scope: string): Promise<StateStore> {
  if (mode !== "live") return new MemoryStateStore();
  return new FileStateStore(statePath(env), { scope, debounceMs: intEnv(env, "STATE_FLUSH_DEBOUNCE_MS", 250) }).load();
}

/** `AGENT_LEASE=none` disables the lease (only when exclusivity is guaranteed elsewhere). */
export function createLease(env: NodeJS.ProcessEnv): Lease {
  if (env.AGENT_LEASE === "none") return new NoLease();
  return new FileLease(env.AGENT_LEASE_PATH || join(dirname(statePath(env)), "agent.lock"), {
    ttlMs: intEnv(env, "LEASE_TTL_MS", 60_000, 1),
    heartbeatMs: intEnv(env, "LEASE_HEARTBEAT_MS", 10_000, 1),
  });
}

export function runtimeOptions(env: NodeJS.ProcessEnv): Omit<RuntimeOptions, "tasks" | "state" | "lease"> {
  return {
    shutdownGraceMs: intEnv(env, "SHUTDOWN_GRACE_MS", 30_000),
    maxConsecutiveFailures: intEnv(env, "MAX_CONSECUTIVE_FAILURES", 8, 1),
    failureWindowMs: intEnv(env, "FAILURE_WINDOW_MS", 10 * 60_000, 1),
    maxFailuresInWindow: intEnv(env, "MAX_FAILURES_IN_WINDOW", 20, 1),
    backoffBaseMs: intEnv(env, "BACKOFF_BASE_MS", 1_000, 1),
    backoffMaxMs: intEnv(env, "BACKOFF_MAX_MS", 5 * 60_000, 1),
  };
}

/**
 * Builds the full task list for the runtime. The snapshot and settler tasks
 * share the same submission mutex, lease and state store so their contract
 * submissions are serialized and their processed-work claims never diverge.
 */
export function buildTasks(
  t: Tunables,
  adapter: StellarAdapter,
  deployments: Deployments,
  nowSecs: () => number,
  submissionMutex: RuntimeOptions["submissionMutex"],
): RuntimeOptions["tasks"] {
  return [
    {
      name: "snapshot",
      deps: snapshotDeps(t, adapter, deployments, nowSecs),
      mutex: submissionMutex,
    },
    {
      name: "settler",
      deps: settlerDeps(t, adapter, deployments, nowSecs),
      mutex: submissionMutex,
    },
  ];
}
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>