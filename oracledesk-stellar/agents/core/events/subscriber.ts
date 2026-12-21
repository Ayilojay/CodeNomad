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
      return {
        cursor: raw.cursor,
        lastLedger: raw.lastLedger,
        processed: raw.processed ?? [],
        network: raw.network,
        contractSet: raw.contractSet,
        version: raw.version,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { processed: [] };
      throw err;
    }
  }

  async save(cp: Checkpoint): Promise<void> {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...cp, network: this.network, contractSet: this.contractSet, version: SUPPORTED_EVENT_VERSION }, null, 2));
    renameSync(tmp, this.path);
  }
}

export class MemoryCheckpointStore implements CheckpointStore {
  saved: Checkpoint = { processed: [] };
  saves = 0;
  async load(): Promise<Checkpoint> {
    return structuredClone(this.saved);
  }
  async save(cp: Checkpoint): Promise<void> {
    this.saved = structuredClone(cp);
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
 * Stable Soroban event id: `<ledger>-<txIndex>-<opIndex>-<eventIndex>`.
 * This is the dedup key; it is stable across replays and re-fetches.
 */
export function eventKey(e: rpc.Api.EventResponse): string {
  return e.id;
}

/**
 * Canonical raw-event identity: network + ledger + transaction + event id.
 * Used as the idempotent upsert key for persisted raw events.
 */
export function rawEventKey(network: string, e: rpc.Api.EventResponse): string {
  return `${network}:${e.ledger}:${e.txHash}:${eventKey(e)}`;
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

/**
 * Detects a ledger gap between the last acknowledged ledger and the next
 * ledger to be ingested. Returns the missing range, or null when contiguous.
 */
export function detectLedgerGap(lastLedger: number | undefined, nextLedger: number): { from: number; to: number } | null {
  if (lastLedger === undefined) return null;
  if (nextLedger <= lastLedger + 1) return null;
  return { from: lastLedger + 1, to: nextLedger - 1 };
}

/**
 * Validates a checkpoint against the expected network/contract-set identity
 * and schema version. Returns a reason string when inconsistent, else null.
 */
export function checkCheckpointConsistency(
  cp: Checkpoint,
  expected: { network?: string; contractSet?: string },
): string | null {
  if (cp.version !== undefined && cp.version !== SUPPORTED_EVENT_VERSION) {
    return `unsupported checkpoint version ${cp.version} (expected ${SUPPORTED_EVENT_VERSION})`;
  }
  if (expected.network !== undefined && cp.network !== undefined && cp.network !== expected.network) {
    return `checkpoint network ${cp.network} does not match ${expected.network}`;
  }
  if (expected.contractSet !== undefined && cp.contractSet !== undefined && cp.contractSet !== expected.contractSet) {
    return `checkpoint contract set does not match configured contracts`;
  }
  return null;
}

/**
 * Validates an event's schema version. Returns a reason string when the
 * version is missing, malformed or unknown, else null.
 */
export function checkEventVersion(e: rpc.Api.EventResponse): string | null {
  const version = (e as { version?: unknown }).version;
  if (version === undefined) return null;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
    return `malformed event version ${String(version)} for event ${e.id}`;
  }
  if (version !== SUPPORTED_EVENT_VERSION) {
    return `unknown event version ${version} for event ${e.id} (supported ${SUPPORTED_EVENT_VERSION})`;
  }
  return null;
}

/**
 * Idempotent raw-event store keyed by (network, ledger, transaction, event
 * identity). Duplicate delivery and process restart upsert the same key
 * without duplicating rows; ordered replay yields deterministic output.
 */
export interface RawEventStore {
  upsert(network: string, events: rpc.Api.EventResponse[]): Promise<{ inserted: number; updated: number }>;
  list(network: string): Promise<rpc.Api.EventResponse[]>;
}

export class MemoryRawEventStore implements RawEventStore {
  private readonly rows = new Map<string, rpc.Api.EventResponse>();

  async upsert(network: string, events: rpc.Api.EventResponse[]): Promise<{ inserted: number; updated: number }> {
    let inserted = 0;
    let updated = 0;
    for (const e of events) {
      const key = rawEventKey(network, e);
      if (this.rows.has(key)) updated++;
      else inserted++;
      this.rows.set(key, structuredClone(e));
    }
    return { inserted, updated };
  }

  async list(network: string): Promise<rpc.Api.EventResponse[]> {
    const prefix = `${network}:`;
    return [...this.rows.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([, v]) => structuredClone(v))
      .sort((a, b) => a.ledger - b.ledger || a.id.localeCompare(b.id));
  }
}

/**
 * One JSON file per network under `dir`, written atomically, so raw events
 * survive process restart and replay deterministically.
 */
export class FileRawEventStore implements RawEventStore {
  readonly path: string;

  constructor(dir: string, network: string) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, `${network}-raw-events.json`);
  }

  private read(): Record<string, rpc.Api.EventResponse> {
    try {
      return JSON.parse(readFileSync(this.path, "utf8")) as Record<string, rpc.Api.EventResponse>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw err;
    }
  }

  private write(rows: Record<string, rpc.Api.EventResponse>): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(rows, null, 2));
    renameSync(tmp, this.path);
  }

  async upsert(network: string, events: rpc.Api.EventResponse[]): Promise<{ inserted: number; updated: number }> {
    const rows = this.read();
    let inserted = 0;
    let updated = 0;
    for (const e of events) {
      const key = rawEventKey(network, e);
      if (key in rows) updated++;
      else inserted++;
      rows[key] = e;
    }
    this.write(rows);
    return { inserted, updated };
  }

  async list(network: string): Promise<rpc.Api.EventResponse[]> {
    const prefix = `${network}:`;
    return Object.entries(this.read())
      .filter(([k]) => k.startsWith(prefix))
      .map(([, v]) => v)
      .sort((a, b) => a.ledger - b.ledger || a.id.localeCompare(b.id));
  }
}
