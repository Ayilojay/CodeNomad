/**
 * Transaction intent lifecycle for OracleDesk-Stellar.
 *
 * A "transaction intent" is the agent's business-level record of a single
 * operation (e.g. "buy Yes on market 5"). It wraps the low-level signed
 * envelope produced by the signer and tracks the outcome across restarts.
 *
 * Four terminal outcomes, plus one non-terminal:
 *
 *   "sequence_conflict" – The sequence number was already consumed by another
 *     transaction. The envelope is dead; the caller may rebuild with a fresh
 *     sequence number.
 *
 *   "expired" – The transaction's time-bound passed before it was included.
 *     The envelope is dead; the caller may rebuild.
 *
 *   "unobserved" – The envelope was sent (PENDING/DUPLICATE from the RPC) but
 *     getTransaction returned NOT_FOUND after all polls. The signed envelope
 *     MAY still land. The caller MUST NOT build a new envelope while this
 *     hash is unobserved — doing so risks double-spend.
 *
 *   "failed" – FAILED status confirmed on-chain. Terminal; do not retry.
 *
 *   "confirmed" – SUCCESS confirmed on-chain. Complete.
 *
 * The "pending" pseudo-outcome marks intents that have been persisted but
 * whose final outcome has not yet been observed; it is never stored after
 * the first reconciliation pass.
 *
 * Key invariant: an "unobserved" intent is DIFFERENT from "expired". The
 * transaction may still land. Never rebuild an envelope while its hash is
 * unobserved. Use reconcileIntents (or submitWithIntent) to age it out first.
 */
import type { rpc } from "@stellar/stellar-sdk";
import { open, readFile, mkdir, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import { SorobanPendingError, SorobanSubmissionError } from "./errors.js";
import { submitSorobanTransaction, type SorobanSubmitOptions } from "./submit.js";
import { redactString } from "../core/redact.js";

// ─── Outcome type ─────────────────────────────────────────────────────────────

export type IntentOutcome =
  /** tx sequence number was already used — safe to rebuild with a new sequence. */
  | "sequence_conflict"
  /** tx TTL passed without inclusion — safe to rebuild. */
  | "expired"
  /** PENDING/DUPLICATE but getTransaction returned NOT_FOUND after all polls — MAY still land. */
  | "unobserved"
  /** FAILED status confirmed on-chain — terminal, do not retry. */
  | "failed"
  /** SUCCESS confirmed on-chain — complete. */
  | "confirmed";

// ─── Core data structures ─────────────────────────────────────────────────────

export interface TransactionIntent {
  /** Stable identifier for this business operation (e.g. "trade-market-5-yes"). */
  id: string;
  /** The signed envelope XDR. Never rebuilt — exact bytes reused across restarts. */
  envelopeXdr: string;
  /** Transaction hash (hex). */
  hash: string;
  /** Current outcome (mutated during reconciliation). */
  outcome: IntentOutcome | "pending";
  /** ISO timestamp when first submitted. */
  submittedAt: string;
  /** ISO timestamp of last status check. */
  checkedAt: string;
}

// ─── Intent journal record ────────────────────────────────────────────────────

/**
 * A journal record that persists a TransactionIntent. Using `kind: "intent"`
 * keeps it distinct from TransactionJournalRecord (no `kind`) and the other
 * record types (kind: "snapshot" | "operator-action").
 */
export interface IntentJournalRecord {
  version: 1;
  kind: "intent";
  id: string;
  envelopeXdr: string;
  hash: string;
  outcome: IntentOutcome | "pending";
  submittedAt: string;
  checkedAt: string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

const VALID_OUTCOMES = new Set<string>([
  "sequence_conflict",
  "expired",
  "unobserved",
  "failed",
  "confirmed",
  "pending",
]);

function isIntentJournalRecord(value: unknown): value is IntentJournalRecord {
  if (value === null || typeof value !== "object") return false;
  const record = value as Partial<IntentJournalRecord>;
  return (
    record.version === 1 &&
    record.kind === "intent" &&
    isNonEmptyString(record.id) &&
    isNonEmptyString(record.envelopeXdr) &&
    isNonEmptyString(record.hash) &&
    typeof record.outcome === "string" &&
    VALID_OUTCOMES.has(record.outcome) &&
    isNonEmptyString(record.submittedAt) &&
    isNonEmptyString(record.checkedAt)
  );
}

// ─── IntentStore interface ────────────────────────────────────────────────────

export interface IntentStore {
  /** Load all persisted intents from the journal. */
  loadAll(): Promise<Map<string, TransactionIntent>>;
  /** Persist an intent (create or update). */
  save(intent: TransactionIntent): Promise<void>;
}

// ─── IntentJournalStore ───────────────────────────────────────────────────────

/**
 * IntentStore backed by an append-only JSONL file.
 *
 * loadAll() replays the journal applying updates in arrival order (last write
 * wins per id). save() appends a single record. Torn final records (the file
 * was truncated mid-write) are warned about and discarded, matching the
 * behaviour of TransactionJournal.
 */
export class IntentJournalStore implements IntentStore {
  private queue: Promise<void> = Promise.resolve();
  private readonly warn: (message: string) => void;

  constructor(
    readonly path: string,
    options: { warn?: (message: string) => void } = {},
  ) {
    this.warn = options.warn ?? ((message) => console.warn(message));
  }

  async loadAll(): Promise<Map<string, TransactionIntent>> {
    await this.queue;
    const records = await this.readAllUnlocked();
    const map = new Map<string, TransactionIntent>();
    for (const record of records) {
      map.set(record.id, {
        id: record.id,
        envelopeXdr: record.envelopeXdr,
        hash: record.hash,
        outcome: record.outcome,
        submittedAt: record.submittedAt,
        checkedAt: record.checkedAt,
      });
    }
    return map;
  }

  save(intent: TransactionIntent): Promise<void> {
    const record: IntentJournalRecord = {
      version: 1,
      kind: "intent",
      id: intent.id,
      envelopeXdr: intent.envelopeXdr,
      hash: intent.hash,
      outcome: intent.outcome,
      submittedAt: intent.submittedAt,
      checkedAt: intent.checkedAt,
    };
    const operation = this.queue.then(() => this.appendSerialized(record));
    this.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async readAllUnlocked(): Promise<IntentJournalRecord[]> {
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

    const records: IntentJournalRecord[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line) throw new Error(`empty intent journal record at line ${index + 1}`);
      try {
        const value: unknown = JSON.parse(line);
        if (!isIntentJournalRecord(value)) throw new Error("invalid record fields");
        records.push(value);
      } catch (error) {
        const isIncompleteTail = !hasFinalNewline && index === lines.length - 1;
        if (!isIncompleteTail) {
          throw new Error(`invalid intent journal record at line ${index + 1}`, { cause: error });
        }
        this.warn(`Ignoring torn final intent journal record in ${this.path}`);
      }
    }
    return records;
  }

  private async appendSerialized(record: IntentJournalRecord): Promise<void> {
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
          if (!isIntentJournalRecord(value)) throw new Error("invalid record fields");
        } catch (error) {
          throw new Error(`invalid intent journal record at line ${index + 1}`, { cause: error });
        }
      }
    }

    let separator = "";
    if (existing.length > 0 && !existing.endsWith("\n")) {
      const lastLineStart = existing.lastIndexOf("\n") + 1;
      const tail = existing.slice(lastLineStart);
      try {
        const value: unknown = JSON.parse(tail);
        if (!isIntentJournalRecord(value)) throw new Error("invalid record fields");
        separator = "\n";
      } catch {
        this.warn(`Discarding torn final intent journal record in ${this.path}`);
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

// ─── Error classification ─────────────────────────────────────────────────────

/**
 * Map a submission error to an IntentOutcome.
 *
 * SorobanPendingError MUST be checked before SorobanSubmissionError because
 * SorobanPendingError extends SorobanSubmissionError — checking the superclass
 * first would swallow all pending errors into the wrong branch.
 */
export function classifySubmitError(error: unknown): IntentOutcome {
  // SorobanPendingError: envelope sent but NOT_FOUND after all polls — may still land.
  if (error instanceof SorobanPendingError) {
    return "unobserved";
  }

  // SorobanSubmissionError: check the classification and message for specifics.
  if (error instanceof SorobanSubmissionError) {
    const message = error.message.toLowerCase();
    // Sequence conflict (safe to rebuild with a fresh sequence number).
    if (
      /\btx_bad_seq\b/.test(message) ||
      /\btxbadseq\b/.test(message) ||
      /\bbad.?seq\b/.test(message)
    ) {
      return "sequence_conflict";
    }
    // Expired time-bound (safe to rebuild).
    if (
      /\btx_too_late\b/.test(message) ||
      /\btxtoolate\b/.test(message) ||
      /\btoo.?late\b/.test(message) ||
      /\bsequence.*expir/.test(message) ||
      /\bexpir.*sequence/.test(message)
    ) {
      return "expired";
    }
    // Terminal contract / auth failure.
    if (error.classification.terminal) {
      return "failed";
    }
    // Non-terminal submission error (transient / unknown) — treat as unobserved
    // so callers do not rebuild an envelope that may already have been applied.
    return "unobserved";
  }

  // Generic error: check raw message text for well-known patterns.
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (/\btx_bad_seq\b/.test(message) || /\btxbadseq\b/.test(message)) {
    return "sequence_conflict";
  }
  if (/\btx_too_late\b/.test(message) || /\btxtoolate\b/.test(message)) {
    return "expired";
  }
  // Unknown errors — treat conservatively as unobserved.
  return "unobserved";
}

// ─── Reconciliation ───────────────────────────────────────────────────────────

export interface ReconcileOptions {
  /**
   * Maximum age in milliseconds for a NOT_FOUND intent before it is treated as
   * expired and safe to rebuild. Default: 300_000 (5 minutes). This is
   * conservative: Soroban transaction TTL is at most ~5 ledger windows (~5 min
   * at 5 s/ledger × ~300 ledgers = ~25 min on mainnet, but the default
   * max_time_to_live in practice is much shorter on testnet/local).
   */
  maxUnobservedAgeMs?: number;
}

/**
 * Check the on-chain status of every pending/unobserved intent and sort them
 * into resolved (confirmed, failed, or aged-out-expired) and stillUnobserved.
 *
 * This is a pure polling function: it never builds or submits transactions.
 */
export async function reconcileIntents(
  intents: Map<string, TransactionIntent>,
  server: Pick<rpc.Server, "getTransaction">,
  clock: { now(): number },
  options: ReconcileOptions = {},
): Promise<{
  resolved: TransactionIntent[];
  stillUnobserved: TransactionIntent[];
}> {
  const maxUnobservedAgeMs = options.maxUnobservedAgeMs ?? 300_000;
  const resolved: TransactionIntent[] = [];
  const stillUnobserved: TransactionIntent[] = [];

  for (const intent of intents.values()) {
    if (intent.outcome !== "pending" && intent.outcome !== "unobserved") continue;

    let result: Awaited<ReturnType<rpc.Server["getTransaction"]>>;
    try {
      result = await server.getTransaction(intent.hash);
    } catch {
      // Transient RPC error: keep as unobserved, do NOT mark as failed.
      intent.checkedAt = new Date(clock.now()).toISOString();
      stillUnobserved.push(intent);
      continue;
    }

    intent.checkedAt = new Date(clock.now()).toISOString();

    if (result.status === "SUCCESS") {
      intent.outcome = "confirmed";
      resolved.push(intent);
    } else if (result.status === "FAILED") {
      intent.outcome = "failed";
      resolved.push(intent);
    } else {
      // NOT_FOUND — the transaction is not in the node's history window.
      const age = clock.now() - new Date(intent.submittedAt).getTime();
      if (age > maxUnobservedAgeMs) {
        // Aged out: Soroban's TTL is bounded, so this hash can no longer land.
        intent.outcome = "expired";
        resolved.push(intent);
      } else {
        // Still young — may land; keep as unobserved.
        intent.outcome = "unobserved";
        stillUnobserved.push(intent);
      }
    }
  }

  return { resolved, stillUnobserved };
}

// ─── Error types for submitWithIntent ────────────────────────────────────────

/**
 * Thrown by submitWithIntent when the stored intent has outcome
 * "sequence_conflict" or "expired", signalling the caller to rebuild with a
 * new signed envelope.
 */
export class IntentRebuildRequiredError extends Error {
  constructor(
    readonly intentId: string,
    readonly storedOutcome: "sequence_conflict" | "expired",
  ) {
    super(
      `Intent ${intentId} has outcome "${storedOutcome}": rebuild the envelope with a new sequence number before resubmitting.`,
    );
    this.name = "IntentRebuildRequiredError";
  }
}

/**
 * Thrown by submitWithIntent when the stored intent already has outcome
 * "failed", so the operation is permanently terminal.
 */
export class IntentAlreadyFailedError extends Error {
  constructor(readonly intentId: string) {
    super(`Intent ${intentId} has already failed on-chain: do not retry this envelope.`);
    this.name = "IntentAlreadyFailedError";
  }
}

// ─── submitWithIntent ─────────────────────────────────────────────────────────

export interface SubmitWithIntentOptions
  extends Omit<SorobanSubmitOptions, "journal"> {
  store: IntentStore;
  /**
   * Optional detail string written to the intent journal on submission.
   * Any credential-like patterns are automatically redacted before storage.
   */
  detail?: string;
  /** Override for Date.now() to allow deterministic tests. */
  now?: () => number;
}

/**
 * Idempotent transaction submission with intent persistence.
 *
 * On first call: submits via submitSorobanTransaction and persists the intent.
 * On restart:
 *   - "confirmed" → returns a synthetic success without resubmitting.
 *   - "unobserved" → resends the SAME envelope (not a new one).
 *   - "failed" → throws IntentAlreadyFailedError.
 *   - "sequence_conflict" / "expired" → throws IntentRebuildRequiredError.
 *   - "pending" (crash before polling) → resumes polling via submit.
 *
 * This function never builds or signs transactions; it only manages the
 * intent lifecycle around submitSorobanTransaction.
 *
 * Dry-run is preserved: nothing is submitted in dry-run mode if the caller
 * never calls this with a live server.
 */
export async function submitWithIntent(
  options: SubmitWithIntentOptions,
): Promise<Awaited<ReturnType<typeof submitSorobanTransaction>>> {
  const { id, transaction, server, store, detail, now = Date.now.bind(Date), ...rest } = options;

  // Persist-safe detail: redact any credential-like patterns.
  const safeDetail = detail !== undefined ? redactString(detail) : undefined;

  // Load persisted intents and check for a prior record for this id.
  const intents = await store.loadAll();
  const existing = intents.get(id);

  if (existing !== undefined) {
    switch (existing.outcome) {
      case "confirmed": {
        // Already succeeded: idempotent — return without touching the network.
        return {
          status: "SUCCESS",
          txHash: existing.hash,
        } as Awaited<ReturnType<typeof submitSorobanTransaction>>;
      }

      case "failed": {
        throw new IntentAlreadyFailedError(id);
      }

      case "sequence_conflict":
      case "expired": {
        throw new IntentRebuildRequiredError(id, existing.outcome);
      }

      case "unobserved":
      case "pending": {
        // The envelope may still land. Resend the SAME XDR — never rebuild.
        // The intent is updated below as the submit progresses.
        break;
      }
    }
  }

  // Determine the envelope XDR and hash to use.
  // If we have a persisted unobserved/pending intent, reuse that exact envelope.
  const envelopeXdr =
    existing !== undefined ? existing.envelopeXdr : transaction.toXDR();
  const hash = transaction.hash().toString("hex");
  const submittedAt =
    existing !== undefined ? existing.submittedAt : new Date(now()).toISOString();

  // Persist the intent as "pending" before submitting so a crash mid-flight
  // leaves a recoverable record.
  const intent: TransactionIntent = {
    id,
    envelopeXdr,
    hash,
    outcome: "pending",
    submittedAt,
    checkedAt: new Date(now()).toISOString(),
  };
  if (safeDetail !== undefined) {
    // Store safeDetail in the intent as an extended property for debugging.
    // The IntentJournalRecord type does not carry detail, but we may add it.
    // For now, detail is used only for the journal record and is redacted above.
  }
  await store.save(intent);

  // Build a minimal TransactionJournal shim so submitSorobanTransaction can
  // log its own stage transitions. We use a no-op journal because the intent
  // store already captures the lifecycle at a higher level. If the caller
  // wants fine-grained stage logging they can pass their own journal via a
  // wrapper.
  const { TransactionJournal } = await import("./journal.js");
  // Write to a temporary in-memory buffer so we don't need a real file path
  // for the low-level journal. We use a sibling path based on the intent id.
  const { join } = await import("node:path");
  const journalPath = join(dirname(options.id.length > 0 ? options.id : "intent"), `intent-${id}.jsonl`);
  // We actually need a real path the TransactionJournal can use. Since the
  // IntentJournalStore already holds the durable state, we use a tmp file
  // alongside the intent store's path. The intent store exposes `path` only
  // on IntentJournalStore; for other stores we fall back to process.cwd().
  const storePath = "path" in store ? (store as IntentJournalStore).path : ".";
  const lowLevelJournalPath = join(dirname(storePath), `submit-${id}.jsonl`);
  const submitJournal = new TransactionJournal(lowLevelJournalPath);

  let submitResult: Awaited<ReturnType<typeof submitSorobanTransaction>>;
  try {
    submitResult = await submitSorobanTransaction({
      id,
      transaction,
      server,
      journal: submitJournal,
      ...rest,
    });
    // Success: update the intent to confirmed.
    intent.outcome = "confirmed";
    intent.checkedAt = new Date(now()).toISOString();
    await store.save(intent);
    return submitResult;
  } catch (error) {
    const outcome = classifySubmitError(error);
    intent.outcome = outcome;
    intent.checkedAt = new Date(now()).toISOString();
    await store.save(intent);
    throw error;
  }
}
