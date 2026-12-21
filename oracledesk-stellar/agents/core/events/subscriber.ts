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
 * Network/deployment isolation (#386): every checkpoint is scoped to a
 * `(network, contractIds)` identity. A checkpoint written for one network or
 * contract deployment is never reused by another; loading a mismatched
 * checkpoint throws instead of silently resuming from a foreign cursor.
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

/** Identity of the network + contract deployment a checkpoint belongs to. */
export interface CheckpointIdentity {
  network: string;
  contractIds: string[];
}

export interface Checkpoint {
  cursor?: string;
  /** Highest ledger whose events have all been acknowledged. */
  lastLedger?: number;
  /** Recently processed event ids (the dispatcher's LRU), oldest first. */
  processed: string[];
  /** Network/deployment identity this checkpoint was written for. */
  identity?: CheckpointIdentity;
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

/** Stable, order-independent identity for a network + contract deployment. */
export function checkpointIdentityKey(identity: CheckpointIdentity): string {
  const contracts = [...identity.contractIds].sort().join(",");
  return `${identity.network}:${contracts}`;
}

/** Throws when a loaded checkpoint belongs to a different network/deployment. */
export function assertCheckpointIdentity(cp: Checkpoint, expected: CheckpointIdentity): void {
  if (!cp.identity) return;
  if (checkpointIdentityKey(cp.identity) !== checkpointIdentityKey(expected)) {
    throw new Error(
      `checkpoint identity mismatch: expected ${checkpointIdentityKey(expected)}, found ${checkpointIdentityKey(cp.identity)}`,
    );
  }
}

/**
 * One JSON file per (network, contract set) under `dir`, written atomically
 * (temp file + rename) so a crash never leaves a torn checkpoint.
 */
export class FileCheckpointStore implements CheckpointStore {
  readonly path: string;
  readonly identity: CheckpointIdentity;

  constructor(dir: string, key: CheckpointIdentity) {
    mkdirSync(dir, { recursive: true });
    this.identity = { network: key.network, contractIds: [...key.contractIds].sort() };
    const identity = createHash("sha256").update([...key.contractIds].sort().join(",")).digest("hex").slice(0, 16);
    this.path = join(dir, `${key.network}-${identity}.json`);
  }

  async load(): Promise<Checkpoint> {
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as Partial<Checkpoint>;
      const cp: Checkpoint = { cursor: raw.cursor, lastLedger: raw.lastLedger, processed: raw.processed ?? [], identity: raw.identity };
      assertCheckpointIdentity(cp, this.identity);
      return cp;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { processed: [], identity: this.identity };
      throw err;
    }
  }

  async save(cp: Checkpoint): Promise<void> {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...cp, identity: this.identity }, null, 2));
    renameSync(tmp, this.path);
  }
}

export class MemoryCheckpointStore implements CheckpointStore {
  saved: Checkpoint = { processed: [] };
  saves = 0;
  readonly identity?: CheckpointIdentity;

  constructor(identity?: CheckpointIdentity) {
    this.identity = identity;
  }

  async load(): Promise<Checkpoint> {
    const cp = structuredClone(this.saved);
    if (this.identity) assertCheckpointIdentity(cp, this.identity);
    return cp;
  }
  async save(cp: Checkpoint): Promise<void> {
    this.saved = structuredClone(this.identity ? { ...cp, identity: this.identity } : cp);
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
  /** Network + contract deployment this subscriber is scoped to. */
  identity: CheckpointIdentity;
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
 * Stable Soroban event id: `<ledger>-<txIndex>-<opIndex>-<eventIndex>`.
 * This is the dedup key; it is stable across replays and re-fetches.
 */
export function eventKey(e: rpc.Api.EventResponse): string {
  return e.id;
}

/**
 * Drops events whose id is already in `processed`, preserving order. Returns
 * the kept events and the number dropped.
 */
export function dedupeEvents(
  events: OracleDeskEvent[],
  processed: ReadonlySet<string>,
): { kept: OracleDeskEvent[]; dropped: number } {
  const kept: OracleDeskEvent[] = [];
  let dropped = 0;
  for (const ev of events) {
    if (processed.has(ev.id)) {
      dropped++;
      continue;
    }
    kept.push(ev);
  }
  return { kept, dropped };
}

/** Appends `ids` to `processed`, keeping only the newest `PROCESSED_LRU_SIZE`. */
export function mergeProcessed(processed: readonly string[], ids: readonly string[]): string[] {
  const merged = [...processed];
  const seen = new Set(merged);
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  return merged.length > PROCESSED_LRU_SIZE ? merged.slice(merged.length - PROCESSED_LRU_SIZE) : merged;
}
