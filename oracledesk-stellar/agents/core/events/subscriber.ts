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
 * Trace linking (#390): indexed trace events carry metadata and a CID
 * reference only. Content is never embedded or trusted from the event; it is
 * resolved through an independent verifier, which reports `unavailable` and
 * `hash-mismatch` as distinct states so operators can tell a missing blob
 * from a tampered one.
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

export interface Checkpoint {
  cursor?: string;
  /** Highest ledger whose events have all been acknowledged. */
  lastLedger?: number;
  /** Recently processed event ids (the dispatcher's LRU), oldest first. */
  processed: string[];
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

  constructor(dir: string, key: { network: string; contractIds: string[] }) {
    mkdirSync(dir, { recursive: true });
    const identity = createHash("sha256").update([...key.contractIds].sort().join(",")).digest("hex").slice(0, 16);
    this.path = join(dir, `${key.network}-${identity}.json`);
  }

  async load(): Promise<Checkpoint> {
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as Partial<Checkpoint>;
      return { cursor: raw.cursor, lastLedger: raw.lastLedger, processed: raw.processed ?? [] };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { processed: [] };
      throw err;
    }
  }

  async save(cp: Checkpoint): Promise<void> {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(cp, null, 2));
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

/**
 * Metadata carried by an indexed trace event. The event references content by
 * CID only; the content itself is never embedded in the event or trusted from
 * it.
 */
export interface TraceEventMetadata {
  /** Content identifier of the trace payload, resolved via the verifier. */
  cid: string;
  /** Ledger the trace event was emitted in. */
  ledger: number;
  /** Stable event id (`<ledger>-<txIndex>-<opIndex>-<eventIndex>`). */
  eventId: string;
  /** Optional trace kind/version reported by the emitter. */
  kind?: string;
  version?: number;
  /** Optional content hash the emitter claims; verified independently. */
  contentHash?: string;
}

/**
 * Independent verifier used to resolve trace content by CID. Implementations
 * must fetch content out-of-band and verify it against the CID/hash; the
 * indexer never trusts content supplied by the event itself.
 */
export interface TraceContentVerifier {
  resolve(cid: string, expectedHash?: string): Promise<TraceContentResult>;
}

export type TraceContentResult =
  | { status: "verified"; cid: string; content: unknown; hash: string }
  | { status: "unavailable"; cid: string; reason: string }
  | { status: "hash-mismatch"; cid: string; expectedHash: string; actualHash: string };

/** A trace event linked to its independently verified content. */
export interface LinkedTraceEvent {
  metadata: TraceEventMetadata;
  content: TraceContentResult;
}

/**
 * Links a trace event's metadata/CID to content resolved by the independent
 * verifier. `unavailable` and `hash-mismatch` are reported distinctly and are
 * never collapsed into a verified result.
 */
export async function linkTraceEvent(
  metadata: TraceEventMetadata,
  verifier: TraceContentVerifier,
): Promise<LinkedTraceEvent> {
  let content: TraceContentResult;
  try {
    content = await verifier.resolve(metadata.cid, metadata.contentHash);
  } catch (err) {
    content = {
      status: "unavailable",
      cid: metadata.cid,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  return { metadata, content };
}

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
  /** Optional independent verifier for trace content referenced by events. */
  traceVerifier?: TraceContentVerifier;
  /** Optional sink for linked trace events (metadata + verified content). */
  onTrace?: (linked: LinkedTraceEvent) => Promise<void>;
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
