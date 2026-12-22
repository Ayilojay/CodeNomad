import { open, readFile, mkdir, truncate } from "node:fs/promises";
import { dirname } from "node:path";

export type JournalStage = "signed" | "submitting" | "submitted" | "confirmed" | "failed" | "uncertain";

export interface TransactionJournalRecord {
  version: 1;
  id: string;
  stage: JournalStage;
  hash: string;
  envelopeXdr: string;
  timestamp: string;
  attempt?: number;
  detail?: string;
}

/**
 * A committed oracle price snapshot captured before the oracle's bounded
 * history expires. Keyed by market and round so replays are idempotent.
 */
export interface SnapshotJournalRecord {
  version: 1;
  kind: "snapshot";
  /** Deterministic key: `${marketId}:${round}`. */
  id: string;
  marketId: string;
  round: number;
  /** Oracle feed identifier the sample was taken from. */
  feedId: string;
  /** Price as a decimal string to avoid precision loss across restarts. */
  price: string;
  /** Ledger sequence the sample was observed at. */
  ledger: number;
  /** ISO timestamp of the sample. */
  sampledAt: string;
  /** ISO timestamp the oracle retention window closes at. */
  expiresAt: string;
  /** Hash of the committed snapshot payload, for replay verification. */
  payloadHash: string;
  timestamp: string;
  detail?: string;
}

export type OperatorActionKind = "missed-feed" | "stale-feed" | "retry" | "acknowledged";

/**
 * An operator-action record emitted when a feed is missed or stale, or when an
 * operator acknowledges/resolves it. Keyed by market and round.
 */
export interface OperatorActionJournalRecord {
  version: 1;
  kind: "operator-action";
  /** Deterministic key: `${marketId}:${round}:${action}`. */
  id: string;
  marketId: string;
  round: number;
  action: OperatorActionKind;
  reason: string;
  timestamp: string;
  detail?: string;
}

export type JournalRecord =
  | TransactionJournalRecord
  | SnapshotJournalRecord
  | OperatorActionJournalRecord;

export interface TransactionJournalOptions {
  /** Called when an incomplete final JSONL record is ignored. */
  warn?: (message: string) => void;
}

const stages = new Set<JournalStage>([
  "signed",
  "submitting",
  "submitted",
  "confirmed",
  "failed",
  "uncertain",
]);

const operatorActions = new Set<OperatorActionKind>([
  "missed-feed",
  "stale-feed",
  "retry",
  "acknowledged",
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isTransactionJournalRecord(value: unknown): value is TransactionJournalRecord {
  if (value === null || typeof value !== "object") return false;
  const record = value as Partial<TransactionJournalRecord> & { kind?: unknown };
  return (
    record.version === 1 &&
    record.kind === undefined &&
    isNonEmptyString(record.id) &&
    typeof record.stage === "string" &&
    stages.has(record.stage as JournalStage) &&
    typeof record.hash === "string" &&
    typeof record.envelopeXdr === "string" &&
    typeof record.timestamp === "string" &&
    (record.attempt === undefined || isPositiveInteger(record.attempt)) &&
    (record.detail === undefined || typeof record.detail === "string")
  );
}

function isSnapshotJournalRecord(value: unknown): value is SnapshotJournalRecord {
  if (value === null || typeof value !== "object") return false;
  const record = value as Partial<SnapshotJournalRecord>;
  return (
    record.version === 1 &&
    record.kind === "snapshot" &&
    isNonEmptyString(record.id) &&
    isNonEmptyString(record.marketId) &&
    isPositiveInteger(record.round) &&
    isNonEmptyString(record.feedId) &&
    isNonEmptyString(record.price) &&
    isNonNegativeInteger(record.ledger) &&
    isNonEmptyString(record.sampledAt) &&
    isNonEmptyString(record.expiresAt) &&
    isNonEmptyString(record.payloadHash) &&
    typeof record.timestamp === "string" &&
    (record.detail === undefined || typeof record.detail === "string")
  );
}

function isOperatorActionJournalRecord(value: unknown): value is OperatorActionJournalRecord {
  if (value === null || typeof value !== "object") return false;
  const record = value as Partial<OperatorActionJournalRecord>;
  return (
    record.version === 1 &&
    record.kind === "operator-action" &&
    isNonEmptyString(record.id) &&
    isNonEmptyString(record.marketId) &&
    isPositiveInteger(record.round) &&
    typeof record.action === "string" &&
    operatorActions.has(record.action as OperatorActionKind) &&
    typeof record.reason === "string" &&
    typeof record.timestamp === "string" &&
    (record.detail === undefined || typeof record.detail === "string")
  );
}

function isJournalRecord(value: unknown): value is JournalRecord {
  return (
    isTransactionJournalRecord(value) ||
    isSnapshotJournalRecord(value) ||
    isOperatorActionJournalRecord(value)
  );
}

function validateRecord(record: JournalRecord): void {
  if (!isJournalRecord(record)) throw new TypeError("invalid transaction journal record");
}

/** Deterministic key for a snapshot record. */
export function snapshotRecordId(marketId: string, round: number): string {
  return `${marketId}:${round}`;
}

/** Deterministic key for an operator-action record. */
export function operatorActionRecordId(
  marketId: string,
  round: number,
  action: OperatorActionKind,
): string {
  return `${marketId}:${round}:${action}`;
}

/**
 * Append-only JSONL journal. Each complete record is synced before append()
 * resolves, so callers can safely proceed to the next externally visible stage.
 */
export class TransactionJournal {
  private queue: Promise<void> = Promise.resolve();
  private readonly warn: (message: string) => void;

  constructor(readonly path: string, options: TransactionJournalOptions = {}) {
    this.warn = options.warn ?? ((message) => console.warn(message));
  }

  append(record: JournalRecord): Promise<void> {
    validateRecord(record);
    const operation = this.queue.then(() => this.appendSerialized(record));
    this.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /**
   * Idempotent append: if a record with the same id already exists in the
   * journal, the existing record is kept and nothing is written. Returns true
   * when the record was newly appended, false when it was a duplicate.
   */
  appendIdempotent(record: JournalRecord): Promise<boolean> {
    validateRecord(record);
    const operation = this.queue.then(async () => {
      const existing = await this.readAllUnlocked();
      if (existing.some((entry) => entry.id === record.id)) return false;
      await this.appendSerialized(record);
      return true;
    });
    this.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async readAll(): Promise<JournalRecord[]> {
    await this.queue;
    return this.readAllUnlocked();
  }

  private async readAllUnlocked(): Promise<JournalRecord[]> {
    await this.queue;
    let content: string;
    try {
      content = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    if (content.length === 0) return [];

    const hasFinalNewline = content.endsWith("\n");
    const lines = content.split("\n");
    if (hasFinalNewline) lines.pop();

    const records: JournalRecord[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line) throw new Error(`empty transaction journal record at line ${index + 1}`);
      try {
        const value: unknown = JSON.parse(line);
        if (!isJournalRecord(value)) throw new Error("invalid record fields");
        records.push(value);
      } catch (error) {
        const isIncompleteTail = !hasFinalNewline && index === lines.length - 1;
        if (!isIncompleteTail) {
          throw new Error(`invalid transaction journal record at line ${index + 1}`, { cause: error });
        }
        this.warn(`Ignoring torn final transaction journal record in ${this.path}`);
      }
    }
    return records;
  }

  async latestById(): Promise<Map<string, JournalRecord>> {
    const latest = new Map<string, JournalRecord>();
    for (const record of await this.readAll()) latest.set(record.id, record);
    return latest;
  }

  /** Latest snapshot per market/round key, for restart recovery. */
  async latestSnapshots(): Promise<Map<string, SnapshotJournalRecord>> {
    const latest = new Map<string, SnapshotJournalRecord>();
    for (const record of await this.readAll()) {
      if (record.kind === "snapshot") latest.set(record.id, record);
    }
    return latest;
  }

  /** Latest operator-action records per market/round/action key. */
  async latestOperatorActions(): Promise<Map<string, OperatorActionJournalRecord>> {
    const latest = new Map<string, OperatorActionJournalRecord>();
    for (const record of await this.readAll()) {
      if (record.kind === "operator-action") latest.set(record.id, record);
    }
    return latest;
  }

  private async appendSerialized(record: JournalRecord): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    let existing = "";
    try {
      existing = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const lastCompleteRecordEnd = existing.endsWith("\n")
      ? existing.length - 1
      : existing.lastIndexOf("\n");
    if (lastCompleteRecordEnd >= 0) {
      const completeRecords = existing.slice(0, lastCompleteRecordEnd).split("\n");
      for (let index = 0; index < completeRecords.length; index += 1) {
        try {
          const value: unknown = JSON.parse(completeRecords[index]);
          if (!isJournalRecord(value)) throw new Error("invalid record fields");
        } catch (error) {
          throw new Error(`invalid transaction journal record at line ${index + 1}`, { cause: error });
        }
      }
    }
    let separator = "";
    if (existing.length > 0 && !existing.endsWith("\n")) {
      const lastLineStart = existing.lastIndexOf("\n") + 1;
      const tail = existing.slice(lastLineStart);
      try {
        const value: unknown = JSON.parse(tail);
        if (!isJournalRecord(value)) throw new Error("invalid record fields");
        separator = "\n";
      } catch {
        this.warn(`Discarding torn final transaction journal record in ${this.path}`);
        await truncate(this.path, Buffer.byteLength(existing.slice(0, lastLineStart), "utf8"));
      }
    }
    const handle = await open(this.path, "a");
    try {
      await handle.writeFile(`${separator}${JSON.stringify(record)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}

export function createJournalRecord(
  fields: Omit<TransactionJournalRecord, "version" | "timestamp"> & { timestamp?: string },
): TransactionJournalRecord {
  return {
    ...fields,
    version: 1,
    timestamp: fields.timestamp ?? new Date().toISOString(),
  };
}

export function createSnapshotRecord(
  fields: Omit<SnapshotJournalRecord, "version" | "kind" | "id" | "timestamp"> & {
    id?: string;
    timestamp?: string;
  },
): SnapshotJournalRecord {
  return {
    ...fields,
    version: 1,
    kind: "snapshot",
    id: fields.id ?? snapshotRecordId(fields.marketId, fields.round),
    timestamp: fields.timestamp ?? new Date().toISOString(),
  };
}

export function createOperatorActionRecord(
  fields: Omit<OperatorActionJournalRecord, "version" | "kind" | "id" | "timestamp"> & {
    id?: string;
    timestamp?: string;
  },
): OperatorActionJournalRecord {
  return {
    ...fields,
    version: 1,
    kind: "operator-action",
    id: fields.id ?? operatorActionRecordId(fields.marketId, fields.round, fields.action),
    timestamp: fields.timestamp ?? new Date().toISOString(),
  };
}
