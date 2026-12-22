/**
 * Permissionless settlement monitor: discovers treasury markets whose
 * on-chain status is Resolved or Void, calls `settle_market` for each,
 * and reconciles the resulting balance change in the operator log.
 *
 * # Operator-visible behaviour
 *
 * On every tick the monitor calls `discoverMarkets` (operator-supplied) to
 * obtain a list of market IDs to check, reads each market's status from
 * market-core (`getMarket`), and skips markets that are still Open. For
 * every market whose status is Resolved or Void it calls `settle_market`.
 *
 * The default `discoverMarkets` implementation paginates the treasury's
 * `open_exposure_page` view — available in treasury WASM builds that expose
 * it. For older deployments, operators can supply a custom implementation
 * that falls back to iterating `market_count` / `getMarket` range reads.
 *
 * Log events:
 * - `SETTLER_ELIGIBLE` — a final market was found and a settlement call was
 *   queued.
 * - `SETTLER_SETTLED` — the settlement call landed; `redeemed` and
 *   `lpClaimed` show the collateral returned to the treasury.
 * - `SETTLER_NOOP` — the contract returned `already_settled: true` (another
 *   caller, or a previous tick, already settled it). This is a no-op.
 * - `SETTLER_SKIP_NOT_FINAL` — the contract rejected the call with
 *   `MarketNotFinal`. Treated as a transient mismatch (the resolution state
 *   propagates asynchronously); the market is retried next tick.
 * - `SETTLER_FAILED` — a transient or unknown error; the market is retried
 *   next tick. The runtime's circuit breaker counts repeated failures across
 *   all tasks.
 *
 * # Restart safety
 *
 * `settle_market` is idempotent on-chain: a duplicate delivery returns
 * `already_settled: true` and costs one fee but changes nothing else. The
 * monitor does not keep its own journal for settlements; on restart it re-
 * discovers and re-attempts every unsettled final market, which the contract
 * handles safely.
 *
 * # Partial progress
 *
 * When one market's settlement fails the monitor logs `SETTLER_FAILED` and
 * continues to the next market, so a single stuck market does not block the
 * rest. The runtime's circuit breaker still opens after
 * `maxConsecutiveFailures` failures (across all tasks), so runaway retries
 * are bounded at the process level.
 */
import type { StellarAdapter } from "../../stellar/adapter.js";
import type { Task, TaskContext } from "../runtime.js";

export interface SettlerDeps {
  adapter: Pick<StellarAdapter, "mode" | "getMarket" | "settleMarket">;
  /**
   * Returns all market IDs that should be checked for settlement on this
   * tick. The default implementation paginates `openExposurePage` on
   * `adapter`; override to use `market_count` range reads or any other
   * discovery mechanism.
   */
  discoverMarkets?: () => Promise<bigint[]>;
  /**
   * Maximum markets to settle per tick. Defaults to Infinity (settle all
   * eligible markets found). Set to a small number if you want bounded
   * per-tick fee spend.
   */
  maxPerTick?: number;
}

export interface SettlementSummary {
  settled: number;
  noops: number;
  failed: number;
  totalRedeemed: bigint;
  totalLpClaimed: bigint;
}

/**
 * Default discovery: paginate `openExposurePage` to exhaustion. Requires
 * the adapter to expose `openExposurePage` (present on current treasury
 * builds). Operators targeting older deployments should supply their own
 * `discoverMarkets` callback.
 */
export async function discoverViaExposurePage(
  adapter: Pick<StellarAdapter, "openExposurePage">,
  pageSize = 20,
): Promise<bigint[]> {
  const ids: bigint[] = [];
  let cursor = 0n;
  do {
    const { marketIds, nextCursor } = await adapter.openExposurePage(cursor, pageSize);
    ids.push(...marketIds);
    if (nextCursor === 0n) break;
    cursor = nextCursor;
  } while (true);
  return ids;
}

/**
 * Error strings the contract returns that are safe to treat as expected
 * no-ops: the market is not yet final. Retrying next tick is correct.
 */
const NOT_FINAL_PATTERNS = [/MarketNotFinal/i, /market_not_final/i, /NotFinal/i, /not final/i];

function isNotFinal(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return NOT_FINAL_PATTERNS.some((p) => p.test(msg));
}

export async function settlerTick(deps: SettlerDeps, ctx: TaskContext): Promise<SettlementSummary> {
  const maxPerTick = deps.maxPerTick ?? Infinity;
  const summary: SettlementSummary = { settled: 0, noops: 0, failed: 0, totalRedeemed: 0n, totalLpClaimed: 0n };

  if (ctx.signal.aborted) return summary;

  const marketIds = await deps.discoverMarkets!();
  let processedThisTick = 0;

  for (const marketId of marketIds) {
    if (ctx.signal.aborted) break;
    if (processedThisTick >= maxPerTick) break;

    // Read the market's current status to filter still-open markets cheaply
    // before spending a fee on a settle_market call that would fail.
    const mkt = await deps.adapter.getMarket(marketId);
    if (!mkt) {
      ctx.log.warn("SETTLER_MARKET_MISSING", { marketId: String(marketId) });
      continue;
    }
    if (mkt.status === "Open") continue;

    ctx.log.info("SETTLER_ELIGIBLE", { marketId: String(marketId), status: mkt.status });

    try {
      const result = await ctx.submit(
        () => deps.adapter.settleMarket(marketId),
        `settle:${marketId}`,
      );

      if (result.dryRun) {
        ctx.log.info("SETTLER_DRY_RUN", { marketId: String(marketId) });
        processedThisTick++;
        continue;
      }

      if (result.value.alreadySettled) {
        ctx.log.info("SETTLER_NOOP", { marketId: String(marketId) });
        summary.noops++;
      } else {
        ctx.log.info("SETTLER_SETTLED", {
          marketId: String(marketId),
          redeemed: String(result.value.redeemed),
          lpClaimed: String(result.value.lpClaimed),
        });
        summary.settled++;
        summary.totalRedeemed += result.value.redeemed;
        summary.totalLpClaimed += result.value.lpClaimed;
      }
      processedThisTick++;
    } catch (err) {
      if (isNotFinal(err)) {
        ctx.log.info("SETTLER_SKIP_NOT_FINAL", { marketId: String(marketId), err });
      } else {
        ctx.log.warn("SETTLER_FAILED", { marketId: String(marketId), err });
        summary.failed++;
        // Continue to the next market rather than stopping entirely.
      }
    }
  }

  if (summary.settled > 0 || summary.noops > 0) {
    ctx.log.info("SETTLER_TICK_SUMMARY", {
      settled: summary.settled,
      noops: summary.noops,
      failed: summary.failed,
      totalRedeemed: String(summary.totalRedeemed),
      totalLpClaimed: String(summary.totalLpClaimed),
    });
  }

  return summary;
}

/**
 * Builds a settler task with batteries included. If `deps.discoverMarkets`
 * is not supplied, it defaults to paginating the adapter's
 * `openExposurePage`. Pass your own `discoverMarkets` to target a
 * deployment whose treasury WASM predates `open_exposure_page`.
 */
export function settlerTask(
  deps: Omit<SettlerDeps, "discoverMarkets"> & {
    discoverMarkets?: () => Promise<bigint[]>;
    adapter: Pick<StellarAdapter, "mode" | "getMarket" | "settleMarket"> &
      Partial<Pick<StellarAdapter, "openExposurePage">>;
    pageSize?: number;
  },
  opts: { intervalMs: number; jitterMs?: number },
): Task {
  const discover =
    deps.discoverMarkets ??
    (() => discoverViaExposurePage(deps.adapter as Parameters<typeof discoverViaExposurePage>[0], deps.pageSize));
  const resolved: SettlerDeps = { ...deps, discoverMarkets: discover };
  return {
    name: "settler",
    mode: deps.adapter.mode,
    ...opts,
    run: (ctx) => settlerTick(resolved, ctx).then(() => undefined),
  };
}

/* -------------------------------------------------------------------------- */
/* Historical oracle snapshot automation                                      */
/* -------------------------------------------------------------------------- */

/**
 * Resolution mode that requires a historical oracle snapshot. Markets in
 * this mode resolve against a price sampled before the oracle's bounded
 * retention window expires; once the record is pruned the market can no
 * longer be resolved from the feed alone.
 */
export const CLOSING_PRICE_RESOLUTION_MODE = "ClosingPrice" as const;

/** A market as observed by the snapshot task. */
export interface SnapshotMarketView {
  marketId: bigint;
  /** Resolution mode string as stored on-chain (e.g. `ClosingPrice`). */
  resolutionMode: string;
  /** Unix seconds at which the market closes. */
  closeTime: number;
  /** Oracle feed identifier the market resolves against. */
  feedId: string;
  /** Unix seconds at which the oracle prunes the record for `closeTime`. */
  oracleRetentionExpiresAt: number;
  /** Round the snapshot must be keyed by (defaults to the close round). */
  round?: bigint;
}

/** A single committed feed sample. */
export interface FeedSample {
  feedId: string;
  /** Unix seconds the sample was committed on-chain. */
  committedAt: number;
  /** Price as a decimal string to avoid precision loss. */
  price: string;
  /** Round the sample belongs to. */
  round: bigint;
}

/** Durable journal record for one (market, round) snapshot attempt. */
export interface SnapshotJournalRecord {
  marketId: string;
  round: string;
  feedId: string;
  /** `pending` — sampled but not yet submitted; `submitted` — contract call landed. */
  state: "pending" | "submitted";
  /** Committed sample captured before expiry, if any. */
  sample?: FeedSample;
  /** Unix seconds the sample was taken. */
  sampledAt?: number;
  /** Unix seconds the contract snapshot was submitted. */
  submittedAt?: number;
  /** Set when the feed was unavailable or stale at sampling time. */
  issue?: "missed" | "stale";
  /** Human-readable detail for operator action. */
  detail?: string;
}

/**
 * Durable, idempotent journal keyed by `marketId:round`. Implementations
 * must be safe to call repeatedly with the same key: `get` returns the
 * persisted record (or undefined), `put` overwrites atomically.
 */
export interface SnapshotJournal {
  get(key: string): Promise<SnapshotJournalRecord | undefined>;
  put(key: string, record: SnapshotJournalRecord): Promise<void>;
  list?(): Promise<SnapshotJournalRecord[]>;
}

/** In-memory journal used by tests and as a default when none is supplied. */
export class MemorySnapshotJournal implements SnapshotJournal {
  private readonly records = new Map<string, SnapshotJournalRecord>();
  async get(key: string): Promise<SnapshotJournalRecord | undefined> {
    const r = this.records.get(key);
    return r ? { ...r } : undefined;
  }
  async put(key: string, record: SnapshotJournalRecord): Promise<void> {
    this.records.set(key, { ...record });
  }
  async list(): Promise<SnapshotJournalRecord[]> {
    return [...this.records.values()].map((r) => ({ ...r }));
  }
}

export interface OracleSnapshotDeps {
  adapter: Pick<StellarAdapter, "mode"> & {
    /** Lists markets that may need a closing-price snapshot. */
    listSnapshotMarkets?: () => Promise<SnapshotMarketView[]>;
    /** Reads the committed feed sample for `(feedId, round)`, if retained. */
    getCommittedFeedSample?: (feedId: string, round: bigint) => Promise<FeedSample | undefined>;
    /** Submits the contract snapshot for `(marketId, round, sample)`. */
    submitOracleSnapshot?: (
      marketId: bigint,
      round: bigint,
      sample: FeedSample,
    ) => Promise<{ alreadySubmitted?: boolean }>;
  };
  /** Durable journal; defaults to an in-memory journal. */
  journal?: SnapshotJournal;
  /** Clock in Unix seconds; defaults to `Date.now() / 1000`. */
  now?: () => number;
  /**
   * Safety margin (seconds) subtracted from `oracleRetentionExpiresAt` so the
   * sample is taken before the record is pruned. Defaults to 60.
   */
  retentionMarginSec?: number;
  /** Maximum markets to process per tick. Defaults to Infinity. */
  maxPerTick?: number;
}

export interface OracleSnapshotSummary {
  sampled: number;
  submitted: number;
  duplicates: number;
  missed: number;
  stale: number;
  failed: number;
}

function journalKey(marketId: bigint, round: bigint): string {
  return `${marketId.toString()}:${round.toString()}`;
}

/**
 * Computes the deadline (Unix seconds) by which a snapshot must be taken for
 * a market: the oracle retention expiry minus the configured safety margin.
 */
export function snapshotDeadline(
  market: SnapshotMarketView,
  retentionMarginSec = 60,
): number {
  return market.oracleRetentionExpiresAt - retentionMarginSec;
}

function isStale(sample: FeedSample, market: SnapshotMarketView, nowSec: number): boolean {
  // A sample is stale if it was committed after the market closed or if it
  // is older than the retention window relative to the close time.
  if (sample.committedAt > market.closeTime) return true;
  if (nowSec > market.oracleRetentionExpiresAt) return true;
  return false;
}

export async function oracleSnapshotTick(
  deps: OracleSnapshotDeps,
  ctx: TaskContext,
): Promise<OracleSnapshotSummary> {
  const summary: OracleSnapshotSummary = {
    sampled: 0,
    submitted: 0,
    duplicates: 0,
    missed: 0,
    stale: 0,
    failed: 0,
  };
  if (ctx.signal.aborted) return summary;

  const journal = deps.journal ?? new MemorySnapshotJournal();
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const margin = deps.retentionMarginSec ?? 60;
  const maxPerTick = deps.maxPerTick ?? Infinity;

  const markets = (await deps.adapter.listSnapshotMarkets?.()) ?? [];
  let processed = 0;

  for (const market of markets) {
    if (ctx.signal.aborted) break;
    if (processed >= maxPerTick) break;

    // Only closing-price markets need a historical snapshot.
    if (market.resolutionMode !== CLOSING_PRICE_RESOLUTION_MODE) continue;

    const round = market.round ?? BigInt(market.closeTime);
    const key = journalKey(market.marketId, round);
    const existing = await journal.get(key);

    // Already submitted: duplicate submission is a no-op.
    if (existing?.state === "submitted") {
      ctx.log.info("SNAPSHOT_DUPLICATE", {
        marketId: market.marketId.toString(),
        round: round.toString(),
      });
      summary.duplicates++;
      continue;
    }

    const nowSec = now();
    const deadline = snapshotDeadline(market, margin);

    // If the retention window has already expired and we have no sample,
    // record a missed feed for operator action.
    if (nowSec > deadline && !existing?.sample) {
      const record: SnapshotJournalRecord = {
        marketId: market.marketId.toString(),
        round: round.toString(),
        feedId: market.feedId,
        state: "pending",
        issue: "missed",
        detail: `retention expired at ${market.oracleRetentionExpiresAt} (deadline ${deadline})`,
      };
      await journal.put(key, record);
      ctx.log.warn("SNAPSHOT_MISSED", {
        marketId: market.marketId.toString(),
        round: round.toString(),
        feedId: market.feedId,
        deadline,
      });
      summary.missed++;
      processed++;
      continue;
    }

    // Sample the committed feed before expiry. Reuse a previously captured
    // sample on restart so an RPC interruption does not force a re-sample.
    let sample = existing?.sample;
    if (!sample) {
      try {
        sample = await deps.adapter.getCommittedFeedSample?.(market.feedId, round);
      } catch (err) {
        ctx.log.warn("SNAPSHOT_SAMPLE_FAILED", {
          marketId: market.marketId.toString(),
          round: round.toString(),
          err,
        });
        summary.failed++;
        processed++;
        continue;
      }
    }

    if (!sample) {
      const record: SnapshotJournalRecord = {
        marketId: market.marketId.toString(),
        round: round.toString(),
        feedId: market.feedId,
        state: "pending",
        issue: "missed",
        detail: "no committed feed sample available before retention expiry",
      };
      await journal.put(key, record);
      ctx.log.warn("SNAPSHOT_MISSED", {
        marketId: market.marketId.toString(),
        round: round.toString(),
        feedId: market.feedId,
        deadline,
      });
      summary.missed++;
      processed++;
      continue;
    }

    if (isStale(sample, market, nowSec)) {
      const record: SnapshotJournalRecord = {
        marketId: market.marketId.toString(),
        round: round.toString(),
        feedId: market.feedId,
        state: "pending",
        sample,
        sampledAt: nowSec,
        issue: "stale",
        detail: `sample committedAt=${sample.committedAt} closeTime=${market.closeTime}`,
      };
      await journal.put(key, record);
      ctx.log.warn("SNAPSHOT_STALE", {
        marketId: market.marketId.toString(),
        round: round.toString(),
        feedId: market.feedId,
        committedAt: sample.committedAt,
      });
      summary.stale++;
      processed++;
      continue;
    }

    // Persist the pending record before the contract call so an RPC
    // interruption resumes from the captured sample on restart.
    const pending: SnapshotJournalRecord = {
      marketId: market.marketId.toString(),
      round: round.toString(),
      feedId: market.feedId,
      state: "pending",
      sample,
      sampledAt: existing?.sampledAt ?? nowSec,
    };
    await journal.put(key, pending);
    summary.sampled++;

    try {
      const result = await ctx.submit(
        () => deps.adapter.submitOracleSnapshot!(market.marketId, round, sample!),
        `snapshot:${key}`,
      );

      if (result.dryRun) {
        ctx.log.info("SNAPSHOT_DRY_RUN", {
          marketId: market.marketId.toString(),
          round: round.toString(),
        });
        processed++;
        continue;
      }

      if (result.value.alreadySubmitted) {
        ctx.log.info("SNAPSHOT_DUPLICATE", {
          marketId: market.marketId.toString(),
          round: round.toString(),
        });
        summary.duplicates++;
      } else {
        ctx.log.info("SNAPSHOT_SUBMITTED", {
          marketId: market.marketId.toString(),
          round: round.toString(),
          price: sample.price,
        });
        summary.submitted++;
      }

      await journal.put(key, {
        ...pending,
        state: "submitted",
        submittedAt: now(),
      });
      processed++;
    } catch (err) {
      // Leave the pending record in place so the next tick (or a restart)
      // retries the submission with the already-captured sample.
      ctx.log.warn("SNAPSHOT_SUBMIT_FAILED", {
        marketId: market.marketId.toString(),
        round: round.toString(),
        err,
      });
      summary.failed++;
      processed++;
    }
  }

  if (
    summary.sampled > 0 ||
    summary.submitted > 0 ||
    summary.missed > 0 ||
    summary.stale > 0
  ) {
    ctx.log.info("SNAPSHOT_TICK_SUMMARY", {
      sampled: summary.sampled,
      submitted: summary.submitted,
      duplicates: summary.duplicates,
      missed: summary.missed,
      stale: summary.stale,
      failed: summary.failed,
    });
  }

  return summary;
}

/**
 * Builds a restartable historical oracle snapshot task. The task scans
 * closing-price markets, samples the committed feed before retention
 * expires, persists snapshots and missed/stale records in a durable
 * journal keyed by market and round, and resumes from the journal after an
 * RPC interruption.
 */
export function oracleSnapshotTask(
  deps: OracleSnapshotDeps,
  opts: { intervalMs: number; jitterMs?: number },
): Task {
  return {
    name: "oracle-snapshot",
    mode: deps.adapter.mode,
    ...opts,
    run: (ctx) => oracleSnapshotTick(deps, ctx).then(() => undefined),
  };
}
