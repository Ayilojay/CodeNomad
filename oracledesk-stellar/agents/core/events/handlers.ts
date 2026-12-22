/**
 * Example event handlers (#105). Each is idempotent: handling the same event
 * twice re-reads chain state and reaches the same result, because events are
 * delivered at least once. None trusts the event alone; each re-reads the
 * chain before acting.
 */
import type { OracleDeskEvent } from "./decode.js";
import type { EventHandler } from "./dispatch.js";

type Of<K extends OracleDeskEvent["kind"]> = Extract<OracleDeskEvent, { kind: K }>;

export interface MarketSnapshot {
  marketId: bigint;
  open: boolean;
  yesBps: number;
}

/**
 * After a trade of at least `threshold` stroops, re-reads the market and, if
 * it is still open, queues it for the trader to re-evaluate.
 */
export function tradeReevaluate(deps: {
  threshold: bigint;
  readMarket: (marketId: bigint) => Promise<MarketSnapshot | undefined>;
  enqueue: (marketId: bigint) => void;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}): EventHandler {
  return {
    name: "TradeReevaluate",
    kinds: ["Trade"],
    async handle(e) {
      const t = e as Of<"Trade">;
      if (t.collateral < deps.threshold) return;
      const market = await deps.readMarket(t.marketId);
      if (!market?.open) return;
      deps.log?.("EVENT_REEVALUATE", { market: t.marketId, collateral: t.collateral, yesBps: market.yesBps });
      deps.enqueue(t.marketId);
    },
  };
}

/** Unix seconds by which a dispute must be raised, from ledger timestamps. */
export function disputeDeadline(proposedAt: bigint, disputeWindowSecs: bigint): bigint {
  return proposedAt + disputeWindowSecs;
}

export interface ProposalAlert {
  marketId: bigint;
  outcome: string;
  exposure: bigint;
  proposedAt: bigint;
  /** Unix seconds; derived from the proposal's ledger timestamp. */
  disputeDeadline: bigint;
  /** Seconds left at the ledger the event closed in. */
  secondsLeft: bigint;
}

/**
 * Alerts when a resolution is proposed for a market the treasury holds a
 * position in. Proposals can be cancelled without an event, so it checks the
 * resolver's current state first and alerts only while the proposal stands.
 */
export function proposalWatch(deps: {
  exposure: (marketId: bigint) => Promise<bigint>;
  /** The resolver's state tag for the market (e.g. "SignersPending"). */
  proposalState: (marketId: bigint) => Promise<string>;
  disputeWindowSecs: (marketId: bigint) => Promise<bigint>;
  alert: (a: ProposalAlert) => void | Promise<void>;
}): EventHandler {
  return {
    name: "ProposalWatch",
    kinds: ["ResolutionProposed"],
    async handle(e) {
      const p = e as Of<"ResolutionProposed">;
      const exposure = await deps.exposure(p.marketId);
      if (exposure <= 0n) return;
      if ((await deps.proposalState(p.marketId)) !== "SignersPending") return;
      const deadline = disputeDeadline(p.proposedAt, await deps.disputeWindowSecs(p.marketId));
      await deps.alert({
        marketId: p.marketId,
        outcome: p.outcome,
        exposure,
        proposedAt: p.proposedAt,
        disputeDeadline: deadline,
        secondsLeft: deadline - BigInt(p.closedAt),
      });
    },
  };
}

/** Marks a market final once any resolution path reports it. */
export function finalityTracker(deps: { markFinal: (marketId: bigint, via: string) => void | Promise<void> }): EventHandler {
  return {
    name: "FinalityTracker",
    kinds: ["MarketResolved", "ResolutionFinalized", "PriceResolution"],
    async handle(e) {
      await deps.markFinal((e as Of<"MarketResolved" | "ResolutionFinalized" | "PriceResolution">).marketId, e.kind);
    },
  };
}

/**
 * Historical oracle snapshot automation (#309).
 *
 * A price snapshot extends resolution beyond an oracle's bounded history, but
 * it is only valid if it was taken before the relevant record expired. These
 * handlers keep the snapshot trail replayable from emitted events: the
 * committed spec/evidence and the final outcome are reconstructed purely from
 * the event stream, and a rejected transition (a snapshot that was refused by
 * the contract, or a stale/missed feed) never writes partial state.
 */
export type SnapshotStatus = "committed" | "stale" | "missed" | "rejected";

export interface SnapshotSpec {
  marketId: bigint;
  /** Oracle feed the sample was taken from. */
  feed: string;
  /** Ledger close time at which the sample was taken. */
  sampledAt: bigint;
  /** Ledger close time at which the oracle record expires. */
  expiresAt: bigint;
  /** Sampled price in the feed's native units. */
  price: bigint;
  /** Committed evidence hash (e.g. the contract snapshot digest). */
  evidenceHash: string;
}

export interface SnapshotRecord extends SnapshotSpec {
  status: SnapshotStatus;
  /** Reason recorded for stale/missed/rejected transitions. */
  reason?: string;
  /** Source event identity, for dedupe and replay. */
  sourceEventId: string;
}

export interface SnapshotReadModel {
  /** Latest snapshot per market, keyed by market id. */
  snapshots: Map<bigint, SnapshotRecord>;
  /** Final outcome per market, once a resolution path reports it. */
  outcomes: Map<bigint, { outcome: string; via: string; sourceEventId: string }>;
  /** Operator-action queue: markets whose feed was stale or missed. */
  operatorActions: Array<{ marketId: bigint; status: SnapshotStatus; reason: string; sourceEventId: string }>;
}

export function emptySnapshotReadModel(): SnapshotReadModel {
  return { snapshots: new Map(), outcomes: new Map(), operatorActions: [] };
}

/**
 * Applies a snapshot event to the read model. Idempotent: re-applying the same
 * event (same `sourceEventId`) is a no-op, and a rejected/stale/missed
 * transition never overwrites a previously committed snapshot or outcome.
 */
export function applySnapshotEvent(model: SnapshotReadModel, e: OracleDeskEvent): SnapshotReadModel {
  const anyE = e as unknown as {
    marketId?: bigint;
    feed?: string;
    sampledAt?: bigint;
    expiresAt?: bigint;
    price?: bigint;
    evidenceHash?: string;
    status?: SnapshotStatus;
    reason?: string;
    outcome?: string;
  };
  const id = sourceEventId(e);
  const marketId = anyE.marketId;
  if (marketId === undefined) return model;

  if (e.kind === "MarketResolved" || e.kind === "ResolutionFinalized" || e.kind === "PriceResolution") {
    const existing = model.outcomes.get(marketId);
    if (existing && existing.sourceEventId === id) return model;
    if (existing) return model; // first final outcome wins; later paths are no-ops
    model.outcomes.set(marketId, {
      outcome: anyE.outcome ?? e.kind,
      via: e.kind,
      sourceEventId: id,
    });
    return model;
  }

  if (e.kind !== "PriceSnapshot" && e.kind !== "PriceSnapshotRejected") return model;

  const existing = model.snapshots.get(marketId);
  if (existing && existing.sourceEventId === id) return model;

  const status: SnapshotStatus =
    e.kind === "PriceSnapshotRejected" ? (anyE.status ?? "rejected") : (anyE.status ?? "committed");

  // A rejected/stale/missed transition must not clobber a committed snapshot.
  if (status !== "committed" && existing?.status === "committed") {
    if (status === "stale" || status === "missed") {
      const reason = anyE.reason ?? status;
      if (!model.operatorActions.some((a) => a.sourceEventId === id)) {
        model.operatorActions.push({ marketId, status, reason, sourceEventId: id });
      }
    }
    return model;
  }

  const record: SnapshotRecord = {
    marketId,
    feed: anyE.feed ?? "",
    sampledAt: anyE.sampledAt ?? 0n,
    expiresAt: anyE.expiresAt ?? 0n,
    price: anyE.price ?? 0n,
    evidenceHash: anyE.evidenceHash ?? "",
    status,
    reason: anyE.reason,
    sourceEventId: id,
  };
  model.snapshots.set(marketId, record);

  if (status === "stale" || status === "missed") {
    const reason = anyE.reason ?? status;
    if (!model.operatorActions.some((a) => a.sourceEventId === id)) {
      model.operatorActions.push({ marketId, status, reason, sourceEventId: id });
    }
  }
  return model;
}

/**
 * Event handler that feeds snapshot events into a shared read model. Replaying
 * the same event twice reaches the same state because `applySnapshotEvent` is
 * idempotent on `sourceEventId`.
 */
export function snapshotTracker(deps: {
  model: SnapshotReadModel;
  onOperatorAction?: (a: { marketId: bigint; status: SnapshotStatus; reason: string; sourceEventId: string }) => void | Promise<void>;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}): EventHandler {
  return {
    name: "SnapshotTracker",
    kinds: ["PriceSnapshot", "PriceSnapshotRejected", "MarketResolved", "ResolutionFinalized", "PriceResolution"],
    async handle(e) {
      const before = deps.model.operatorActions.length;
      applySnapshotEvent(deps.model, e);
      if (deps.model.operatorActions.length > before) {
        const action = deps.model.operatorActions[deps.model.operatorActions.length - 1];
        deps.log?.("SNAPSHOT_OPERATOR_ACTION", { ...action });
        await deps.onOperatorAction?.(action);
      }
    },
  };
}

/**
 * The retention-gap handler: events were missed, so reload every market's
 * state from the chain instead of trusting incremental updates.
 */
export function resync(deps: { reloadAll: () => Promise<void>; log?: (event: string, fields?: Record<string, unknown>) => void }) {
  return async (reason: string): Promise<void> => {
    deps.log?.("EVENTS_RESYNC", { reason });
    await deps.reloadAll();
  };
}

/**
 * Governance action simulation before timelock scheduling (#340).
 *
 * A timelock delays an action but does not prove the queued call has the
 * intended effect or stays valid at execution time. This helper decodes a
 * proposed governance action (target contract, function, arguments), simulates
 * it against current state, surfaces the affected configuration, and
 * re-simulates before execution — failing if the target or argument hash has
 * changed since scheduling.
 */
export interface GovernanceAction {
  /** Target contract address the action will call. */
  target: string;
  /** Function name to invoke on the target. */
  fn: string;
  /** Decoded arguments passed to the function. */
  args: unknown[];
}

export interface GovernanceSimulation {
  /** Decoded action that was simulated. */
  action: GovernanceAction;
  /** Stable hash of the target + function + arguments. */
  actionHash: string;
  /** Configuration keys/values the action would affect. */
  affectedConfig: Record<string, unknown>;
  /** Whether the simulated call succeeded against current state. */
  ok: boolean;
  /** Optional error message when the simulation failed. */
  error?: string;
}

export interface GovernanceSimulatorDeps {
  /** Simulate the decoded action against current chain state. */
  simulate: (action: GovernanceAction) => Promise<{ ok: boolean; affectedConfig?: Record<string, unknown>; error?: string }>;
  /** Read the currently scheduled action for a proposal, if any. */
  readScheduled?: (proposalId: string) => Promise<GovernanceAction | undefined>;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

/** Deterministic hash of a governance action's target, function and arguments. */
export function governanceActionHash(action: GovernanceAction): string {
  const canonical = JSON.stringify({
    target: action.target,
    fn: action.fn,
    args: action.args,
  });
  // FNV-1a 64-bit style hash over the canonical JSON; deterministic and
  // dependency-free so it can be compared across scheduling and execution.
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= BigInt(canonical.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Simulates a governance action before timelock scheduling and returns the
 * decoded action, its hash and the affected configuration. Throws if the
 * simulation fails so an invalid action is never scheduled.
 */
export async function simulateBeforeSchedule(
  action: GovernanceAction,
  deps: GovernanceSimulatorDeps,
): Promise<GovernanceSimulation> {
  const actionHash = governanceActionHash(action);
  const result = await deps.simulate(action);
  const simulation: GovernanceSimulation = {
    action,
    actionHash,
    affectedConfig: result.affectedConfig ?? {},
    ok: result.ok,
    error: result.error,
  };
  deps.log?.("GOVERNANCE_SIMULATE", {
    target: action.target,
    fn: action.fn,
    actionHash,
    ok: result.ok,
    affectedConfig: simulation.affectedConfig,
  });
  if (!result.ok) {
    throw new Error(`Governance action simulation failed: ${result.error ?? "unknown error"}`);
  }
  return simulation;
}

/**
 * Re-simulates a governance action immediately before execution. Fails if the
 * target or argument hash has changed since the action was scheduled, or if
 * the re-simulation no longer succeeds against current state.
 */
export async function resimulateBeforeExecution(
  proposalId: string,
  scheduled: GovernanceSimulation,
  deps: GovernanceSimulatorDeps,
): Promise<GovernanceSimulation> {
  const current = deps.readScheduled ? await deps.readScheduled(proposalId) : scheduled.action;
  if (!current) {
    throw new Error(`Governance action for proposal ${proposalId} is no longer scheduled`);
  }
  const currentHash = governanceActionHash(current);
  if (currentHash !== scheduled.actionHash) {
    deps.log?.("GOVERNANCE_HASH_MISMATCH", {
      proposalId,
      expected: scheduled.actionHash,
      actual: currentHash,
    });
    throw new Error(
      `Governance action hash changed for proposal ${proposalId}: expected ${scheduled.actionHash}, got ${currentHash}`,
    );
  }
  const result = await deps.simulate(current);
  const simulation: GovernanceSimulation = {
    action: current,
    actionHash: currentHash,
    affectedConfig: result.affectedConfig ?? {},
    ok: result.ok,
    error: result.error,
  };
  deps.log?.("GOVERNANCE_RESIMULATE", {
    proposalId,
    target: current.target,
    fn: current.fn,
    actionHash: currentHash,
    ok: result.ok,
    affectedConfig: simulation.affectedConfig,
  });
  if (!result.ok) {
    throw new Error(`Governance action re-simulation failed: ${result.error ?? "unknown error"}`);
  }
  return simulation;
}

/**
 * Rebuildable read models (#97).
 *
 * Market lifecycle, trades and treasury activity views are derived purely from
 * canonical events. Every derived record carries the `sourceEventId` of the
 * event that produced it, so applying the same event twice is a no-op and a
 * full rebuild (replaying every event from scratch) yields exactly the same
 * records as incremental updates. Nothing here trusts an event in isolation to
 * fabricate a success state: records are only emitted for events that carry the
 * fields the view needs, and unknown kinds are ignored.
 */
export interface MarketLifecycleRecord {
  marketId: bigint;
  /** Latest lifecycle stage observed for the market. */
  stage: "open" | "resolution_proposed" | "resolved" | "finalized";
  outcome?: string;
  /** Ledger close time of the event that set this stage. */
  updatedAt: bigint;
  sourceEventId: string;
}

export interface TradeRecord {
  marketId: bigint;
  trader: string;
  side: string;
  collateral: bigint;
  /** Ledger close time of the trade. */
  at: bigint;
  sourceEventId: string;
}

export interface TreasuryActivityRecord {
  marketId: bigint;
  /** Activity kind, e.g. "trade", "resolution_proposed", "resolved". */
  activity: string;
  amount: bigint;
  at: bigint;
  sourceEventId: string;
}

/**
 * Capital-flow accounting records (#36).
 *
 * A stable, auditable trail linking deposits, withdrawals, trading, fees,
 * Blend allocation and realized PnL to the current capital views. Each record
 * carries a unique `operationId` (derived from the source event) and the
 * ledger timestamp at which the flow was observed, so an off-chain reconciler
 * can replay the trail and prove the indexed total matches contract balances.
 */
export type CapitalFlowKind =
  | "deposit"
  | "withdrawal"
  | "trade"
  | "fee"
  | "blend_allocation"
  | "realized_pnl";

export interface CapitalFlowRecord {
  /** Unique, stable operation identifier for this flow. */
  operationId: string;
  kind: CapitalFlowKind;
  /** Signed amount in stroops: positive increases capital, negative decreases. */
  amount: bigint;
  /** Ledger close time (Unix seconds) at which the flow was observed. */
  ledgerTimestamp: bigint;
  /** Source event identity, for dedupe and replay. */
  sourceEventId: string;
}

export interface ReadModels {
  lifecycle: Map<bigint, MarketLifecycleRecord>;
  trades: TradeRecord[];
  treasury: TreasuryActivityRecord[];
  /** Capital-flow accounting trail (#36). */
  capitalFlows: CapitalFlowRecord[];
  /** Historical oracle snapshot trail (#309). */
  snapshots: SnapshotReadModel;
}

export function emptyReadModels(): ReadModels {
  return { lifecycle: new Map(), trades: [], treasury: [], capitalFlows: [], snapshots: emptySnapshotReadModel() };
}

/** Stable identity for an event, used to dedupe incremental updates. */
export function sourceEventId(e: OracleDeskEvent): string {
  const anyE = e as unknown as { txHash?: string; eventIndex?: number; ledger?: number };
  if (anyE.txHash !== undefined && anyE.eventIndex !== undefined) {
    return `${anyE.txHash}:${anyE.eventIndex}`;
  }
  return `${e.kind}:${String(anyE.ledger ?? "")}:${JSON.stringify(e)}`;
}

/**
 * Maps a canonical event to a capital-flow record, or undefined when the event
 * does not represent a capital flow. Amounts are signed stroops.
 */
export function capitalFlowFor(e: OracleDeskEvent): CapitalFlowRecord | undefined {
  const id = sourceEventId(e);
  const anyE = e as unknown as { closedAt?: bigint; amount?: bigint; collateral?: bigint; fee?: bigint };
  const at = anyE.closedAt ?? 0n;
  const make = (kind: CapitalFlowKind, amount: bigint): CapitalFlowRecord => ({
    operationId: id,
    kind,
    amount,
    ledgerTimestamp: at,
    sourceEventId: id,
  });
  switch (e.kind) {
    case "Deposit":
      return make("deposit", anyE.amount ?? 0n);
    case "Withdrawal":
      return make("withdrawal", -(anyE.amount ?? 0n));
    case "Trade":
      return make("trade", -(anyE.collateral ?? 0n));
    case "FeeCharged":
      return make("fee", -(anyE.fee ?? anyE.amount ?? 0n));
    case "BlendAllocation":
      return 

/* … truncated 3911 chars — edit only what you need near the top … */
