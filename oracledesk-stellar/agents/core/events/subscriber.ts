/**
 * Polls Soroban RPC `getEvents` and hands decoded OracleDesk events to a
 * batch handler (#105). This is a trigger system, not an indexer: it keeps
 * only a cursor, the last ledger it covered and recently processed ids.
 *
 * - The checkpoint `{cursor, lastLedger}` is written only after the batch
 *   handler resolves (acknowledges). A crash before that redelivers the batch.
 * - With no checkpoint it starts at `startLedger`, or at the latest ledger
 *   when no start ledger is configured.
 * - Backfill is bounded by `maxBackfillPages` per poll and resumes from the
 *   acknowledged cursor on the next poll.
 * - If RPC retention has moved past `lastLedger`, it calls `onResync` and
 *   alerts, but does not advance the checkpoint over the missing range.
 * - Idle polls still advance the checkpoint, so a quiet period never looks
 *   like a retention gap.
 * - Events from failed contract calls are dropped; filters are checked
 *   against the RPC's limits up front.
 *
 * Event-driven wakeups (#73): `start()` runs a periodic reconciliation poll
 * (the fallback) and, when `subscribe` is provided, also wakes the loop as
 * soon as the RPC pushes a new ledger. Wakeups only shorten the latency of a
 * poll; they never replace it, so a dropped subscription degrades to plain
 * polling. Duplicate deliveries are tolerated because the persisted cursor
 * and the dispatcher's processed-id LRU deduplicate by ledger/event identity.
 *
 * Replayable indexer (#383): raw events are persisted keyed by
 * (network, ledger, transaction, event identity) so ingestion is idempotent
 * across duplicate delivery and process restart, and deterministic across
 * ordered replay and bounded backfill. Ledger gaps, malformed/unknown event
 * versions and checkpoint inconsistencies are detected and surfaced without
 * silently advancing the cursor.
 *
 * Schema migrations and checkpoint-safe backfill (#384): checkpoints carry a
 * schema version and are migrated forward on load; event batches are
 * committed together with the checkpoint atomically so an interruption can
 * never leave the cursor ahead of (or behind) the persisted events. Ledger
 * gaps, malformed/unknown event versions and checkpoint inconsistencies are
 * surfaced as typed errors without silently advancing the cursor.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { rpc } from "@stellar/stellar-sdk";
import type { EventDecoder, OracleDeskEvent } from "./decode.js";

/** Soroban RPC getEvents limits. */
export const RPC_LIMITS = { filters: 5, contractIds: 5, topicFilters: 5, topicSegments: 4, pageLimit: 10_000 } as const;

/** Maximum number of recently processed event ids retained for dedup. */
export const PROCESSED_LRU_SIZE = 1_000;

/** Event schema version this indexer understands. */
export const SUPPORTED_EVENT_VERSION = 1;

/** Checkpoint schema version this indexer writes and understands. */
export const CHECKPOINT_SCHEMA_VERSION = 2;

export interface Checkpoint {
  cursor?: string;
  /** Highest ledger whose events have all been acknowledged. */
  lastLedger?: number;
  /** Recently processed event ids (the dispatcher's LRU), oldest first. */
  processed: string[];
  /** Network identity the checkpoint belongs to (isolation guard). */
  network?: string;
  /** Contract set identity the checkpoint belongs to (isolation guard). */
  contractSet?: string;
  /** Schema version of the checkpoint payload. */
  version?: number;
  /** Ledger ranges already committed, used to detect gaps on resume. */
  committedRanges?: Array<{ from: number; to: number }>;
}

export interface CheckpointStore {
  load(): Promise<Checkpoint>;
  save(cp: Checkpoint): Promise<void>;
}

/** The two RPC calls the subscriber needs; `rpc.Server` satisfies it. */
export interface EventsRpc {
  getEvents: rpc.Server["getEvents"];
  getLatestLedger(): Promise<{ sequence: number }>;
}

/** Raised when a checkpoint cannot be migrated or is internally inconsistent. */
export class CheckpointError extends Error {}

/** Raised when a ledger range is missing between the checkpoint and the RPC tip. */
export class LedgerGapError extends Error {
  constructor(readonly from: number, readonly to: number) {
    super(`ledger gap detected: missing ledgers ${from}..${to}`);
  }
}

/** Raised when an event carries an unknown or malformed schema version. */
export class EventVersionError extends Error {
  constructor(readonly version: unknown, readonly eventId?: string) {
    super(`unsupported or malformed event version: ${String(version)}${eventId ? ` (event ${eventId})` : ""}`);
  }
}

/**
 * Migrates a raw checkpoint payload forward to the current schema version.
 * Unknown future versions are rejected rather than silently downgraded.
 */
export function migrateCheckpoint(raw: Partial<Checkpoint>): Checkpoint {
  const version = raw.version ?? 1;
  if (version > CHECKPOINT_SCHEMA_VERSION) {
    throw new CheckpointError(`checkpoint schema version ${version} is newer than supported ${CHECKPOINT_SCHEMA_VERSION}`);
  }
  const migrated: Checkpoint = {
    cursor: raw.cursor,
    lastLedger: raw.lastLedger,
    processed: raw.processed ?? [],
    network: raw.network,
    contractSet: raw.contractSet,
    version: CHECKPOINT_SCHEMA_VERSION,
    committedRanges: raw.committedRanges ?? [],
  };
  if (migrated.lastLedger !== undefined && migrated.committedRanges!.length === 0) {
    // v1 checkpoints only tracked a single high-water mark; seed the range.
    migrated.committedRanges = [{ from: migrated.lastLedger, to: migrated.lastLedger }];
  }
  return migrated;
}

/** Validates that a checkpoint's cursor and ledger ranges are consistent. */
export function assertCheckpointConsistent(cp: Checkpoint): void {
  if (cp.lastLedger !== undefined && cp.lastLedger < 0) {
    throw new CheckpointError(`checkpoint lastLedger must be non-negative, got ${cp.lastLedger}`);
  }
  for (const range of cp.committedRanges ?? []) {
    if (range.from > range.to) {
      throw new CheckpointError(`checkpoint range ${range.from}..${range.to} is inverted`);
    }
    if (cp.lastLedger !== undefined && range.to > cp.lastLedger) {
      throw new CheckpointError(`checkpoint range ${range.from}..${range.to} exceeds lastLedger ${cp.lastLedger}`);
    }
  }
}

/**
 * One JSON file per (network, contract set) under `dir`, written atomically
 * (temp file + rename) so a crash never leaves a torn checkpoint.
 */
export class FileCheckpointStore implements CheckpointStore {
  readonly path: string;
  readonly network: string;
  readonly contractSet: string;

  constructor(dir: string, key: { network: string; contractIds: string[] }) {
    mkdirSync(dir, { recursive: true });
    this.network = key.network;
    this.contractSet = [...key.contractIds].sort().join(",");
    const identity = createHash("sha256").update(this.contractSet).digest("hex").slice(0, 16);
    this.path = join(dir, `${key.network}-${identity}.json`);
  }

  async load(): Promise<Checkpoint> {
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as Partial<Checkpoint>;
      const migrated = migrateCheckpoint(raw);
      assertCheckpointConsistent(migrated);
      return migrated;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { processed: [], version: CHECKPOINT_SCHEMA_VERSION, committedRanges: [] };
      throw err;
    }
  }

  async save(cp: Checkpoint): Promise<void> {
    assertCheckpointConsistent(cp);
    const tmp = `${this.path}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify(
        { ...cp, network: this.network, contractSet: this.contractSet, version: CHECKPOINT_SCHEMA_VERSION },
        null,
        2,
      ),
    );
    renameSync(tmp, this.path);
  }
}

export class MemoryCheckpointStore implements CheckpointStore {
  saved: Checkpoint = { processed: [], version: CHECKPOINT_SCHEMA_VERSION, committedRanges: [] };
  saves = 0;
  async load(): Promise<Checkpoint> {
    const migrated = migrateCheckpoint(structuredClone(this.saved));
    assertCheckpointConsistent(migrated);
    return migrated;
  }
  async save(cp: Checkpoint): Promise<void> {
    assertCheckpointConsistent(cp);
    this.saved = structuredClone({ ...cp, version: CHECKPOINT_SCHEMA_VERSION });
    this.saves++;
  }
}

/**
 * A push source of new-ledger notifications. `onLedger` fires whenever the
 * RPC reports a new ledger; the returned function tears the subscription
 * down. Implementations must tolerate reconnects internally or simply stop
 * firing — the periodic poll remains the source of truth either way.
 */
export type LedgerSubscription = (onLedger: (ledger: number) => void) => () => void;

export interface SubscriberOptions {
  rpc: EventsRpc;
  decoder: EventDecoder;
  checkpoints: CheckpointStore;
  /** Defaults to one contract filter over every contract the decoder knows. */
  filters?: rpc.Api.EventFilter[];
  pageLimit?: number;
  /** Inclusive first ledger to read when there is no saved checkpoint. */
  startLedger?: number;
  /** Maximum RPC pages to fetch in one poll; defaults to 10. */
  maxBackfillPages?: number;
  pollIntervalMs?: number;
  /** Handles one page of events; resolving acknowledges it. */
  onBatch: (events: OracleDeskEvent[]) => Promise<void>;
  /** Called after a retention gap, before restarting at the tip. */
  onResync: (reason: string) => Promise<void>;
  /** The dispatcher's processed ids, persisted with each checkpoint. */
  processedIds?: () => string[];
  /** Optional event-driven wakeup source; polling still runs as fallback. */
  subscribe?: LedgerSubscription;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

export class RpcFilterError extends Error {}

/** Throws if `filters` exceed what Soroban RPC accepts. */
export function checkFilters(filters: rpc.Api.EventFilter[]): void {
  if (filters.length === 0) throw new RpcFilterError("at least one event filter is required");
  if (filters.length > RPC_LIMITS.filters) throw new RpcFilterError(`at most ${RPC_LIMITS.filters} filters per request, got ${filters.length}`);
  for (const [i, f] of filters.entries()) {
    if ((f.contractIds?.length ?? 0) > RPC_LIMITS.contractIds) {
      throw new RpcFilterError(`filter ${i}: at most ${RPC_LIMITS.contractIds} contract ids, got ${f.contractIds!.length}`);
    }
    if ((f.topics?.length ?? 0) > RPC_LIMITS.topicFilters) {
      throw new RpcFilterError(`filter ${i}: at most ${RPC_LIMITS.topicFilters} topic filters, got ${f.topics!.length}`);
    }
    for (const t of f.topics ?? []) {
      if (t.length === 0 || t.length > RPC_LIMITS.topicSegments) {
        throw new RpcFilterError(`filter ${i}: a topic filter needs 1-${RPC_LIMITS.topicSegments} segments, got ${t.length}`);
      }
    }
  }
}

/** True when an RPC error means the requested ledger or cursor is outside retention. */
export function isRetentionError(err: unknown): boolean {
  const message = typeof err === "object" && err && "message" in err ? String((err as { message: unknown }).message) : String(err);
  return /oldest ledger|out of (?:the )?(?:retention|range)|ledger range|before the oldest|cursor .*(?:too old|not found|invalid)/i.test(message);
}

/**
 * Stable Soroban event id: `<l

/* … truncated 6184 chars — edit only what you need near the top … */
