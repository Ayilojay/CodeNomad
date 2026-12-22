/**
 * Chain state types for the OracleDesk agent.
 * All bigint values stay bigint — never convert to number.
 */
import type { MarketState } from "../strategy.js";
import { priceYesBps } from "../fpmm.js";

export type MarketStatus = "open" | "resolved_yes" | "resolved_no" | "void";
export type ResolutionMode = "unrevealed" | "price" | "signers" | "finalized" | "unknown";

/**
 * Lifecycle of the historical oracle snapshot for a price market.
 * - "none": no snapshot required or not yet scheduled.
 * - "pending": snapshot is due and has not been committed yet.
 * - "committed": a snapshot was submitted and accepted on-chain.
 * - "missed": the snapshot deadline passed without a committed snapshot.
 * - "stale": the feed was unavailable or older than the freshness bound at sample time.
 */
export type SnapshotStatus = "none" | "pending" | "committed" | "missed" | "stale";

/** Committed on-chain evidence for a historical oracle snapshot. */
export interface SnapshotEvidence {
  /** Ledger sequence at which the snapshot transaction was included. */
  ledger: number;
  /** Transaction hash of the committed snapshot submission. */
  txHash: string;
  /** Oracle feed timestamp (unix seconds) that was sampled. */
  feedTimestamp: bigint;
  /** Price value recorded in the snapshot (contract units, bigint). */
  price: bigint;
  /** Ledger close time at which the sample was taken. */
  sampledAt: bigint;
}

export interface ChainMarket {
  marketId: bigint;
  creator: string;
  questionHash: string;
  resolutionHash: string;
  metaUri: string;
  category: string;
  closeTime: bigint;
  feeBps: number;
  status: MarketStatus;
  reserveYes: bigint;
  reserveNo: bigint;
  setsMinted: bigint;
  feesAccrued: bigint;
  lpClaimed: boolean;
  resolution: ResolutionMode;
  /** Oracle retention window (seconds) after closeTime before history expires. */
  oracleRetention: bigint;
  /** Latest ledger close time by which a snapshot must be committed. */
  snapshotDeadline: bigint;
  /** Current snapshot lifecycle status for this market. */
  snapshotStatus: SnapshotStatus;
  /** Committed snapshot evidence, if any. */
  snapshotEvidence?: SnapshotEvidence;
}

/** Operator-facing record of a missed or stale feed requiring action. */
export interface SnapshotAlert {
  marketId: bigint;
  kind: "missed" | "stale";
  deadline: bigint;
  observedAt: bigint;
  message: string;
}

export interface PortfolioState {
  treasury: string;
  config: {
    agent: string;
    maxTrade: bigint;
    maxMarket: bigint;
    maxDaily: bigint;
  };
  availableCapital: bigint;
  daily: { dayStart: bigint; amount: bigint };
  positions: Map<bigint, { yes: bigint; no: bigint }>;
}

export interface Snapshot {
  ledgers: { min: number; max: number };
  consistent: boolean;
  ledgerCloseTime: bigint;
  markets: Map<bigint, ChainMarket>;
  portfolio: PortfolioState;
  errors: Array<{ scope: string; marketId?: bigint; message: string }>;
  /** Markets whose snapshot is due before the next ledger close. */
  snapshotDue: bigint[];
  /** Missed or stale feed alerts for operator action. */
  snapshotAlerts: SnapshotAlert[];
}

/** Convert a ChainMarket to the strategy's MarketState. Derives yesBps from reserves. */
export function toMarketState(m: ChainMarket): MarketState {
  const marketId = Number(m.marketId);
  if (!Number.isSafeInteger(marketId)) {
    throw new RangeError(`marketId ${m.marketId} exceeds safe integer range`);
  }
  return {
    marketId,
    question: m.questionHash,
    yesBps: Number(priceYesBps(m.reserveYes, m.reserveNo)),
    closeTime: Number(m.closeTime),
    reserveYesStroops: m.reserveYes,
    reserveNoStroops: m.reserveNo,
    feeBps: m.feeBps,
  };
}
