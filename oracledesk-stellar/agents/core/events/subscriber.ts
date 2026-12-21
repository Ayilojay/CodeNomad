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
 *
 * Observability (#387): each poll records ledger lag, poll duration, decode
 * failures, retries and checkpoint age with bounded labels, and exposes a
 * health state that distinguishes stale ingestion from failed ingestion.
 * Ledger gaps, malformed/unknown event versions and checkpoint
 * inconsistencies are surfaced without silently advancing the cursor.
 *
 * Finality and duplicate-event semantics (#388): every event is keyed by a
 * stable, network-scoped identity (`eventKey`) derived from the ledger,
 * transaction, operation and event index, so redelivery across duplicate
 * delivery, ordered replay, bounded backfill or a process restart is
 * idempotent. The key is persisted in the checkpoint's processed LRU and
 * checked before dispatch. Ledger gaps, malformed/unknown event versions and
 * checkpoint inconsistencies are reported through `onIntegrityIssue` and
 * never advance the cursor past the offending range.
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

/** Event schema versions this subscriber understands. */
export const SUPPORTED_EVENT_VERSIONS = [1] as const;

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
 * Stable, network-scoped identity for a single Soroban event. Two deliveries
 * of the same event (duplicate delivery, ordered replay, bounded backfill or
 * a process restart) produce the same key, so ingestion is idempotent.
 */
export function eventKey(identity: CheckpointIdentity, event: rpc.Api.EventResponse): string {
  const parts = [
    identity.network,
    String(event.ledger),
    event.txHash ?? "",
    event.opIndex !== undefined ? String(event.opIndex) : "",
    event.id ?? "",
  ];
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

/** Integrity problems surfaced without silently advancing the cursor. */
export type IntegrityIssue =
  | { kind: "ledger_gap"; fromLedger: number; toLedger: number }
  | { kind: "unknown_event_version"; version: unknown; eventId?: string }
  | { kind: "malformed_event"; eventId?: string; reason: string }
  | { kind: "checkpoint_inconsistency"; reason: string };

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

/** Bounded label values for ingestion metrics. */
export type IngestionOutcome = "ok" | "error" | "gap" | "decode_error" | "checkpoint_error";

/** Health states exposed by the subscriber. */
export type IngestionHealth = "healthy" | "stale" | "failed";

/** Snapshot of ingestion metrics with bounded labels. */
export interface IngestionMetrics {
  /** Latest ledger observed from RPC minus the acknowledged ledger. */
  ledgerLag: number;
  /** Duration of the most recent poll in milliseconds. */
  pollDurationMs: number;
  /** Cumulative decode failures. */
  decodeFailures: number;
  /** Cumulative RPC retries. */
  retries: number;
  /** Age of the last acknowledged checkpoint in milliseconds. */
  checkpointAgeMs: number;
  /** Bounded outcome label of the most recent poll. */
  lastOutcome: IngestionOutcome;
  /** Current health state. */
  health: IngestionHealth;
}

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
  /** Ledger lag beyond which ingestion is
