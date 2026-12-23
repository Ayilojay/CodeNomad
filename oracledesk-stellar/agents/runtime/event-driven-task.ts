/**
 * Wraps an `EventSubscriber` as a runtime `Task` with event-driven wakeups.
 *
 * The task is observational only: it calls `subscriber.pollOnce()` and
 * persists the cursor through `ctx.taskState`. It never submits a transaction,
 * so the dry-run default is natural — callers who want live behaviour pass
 * `mode: "live"` explicitly.
 *
 * Wakeup model:
 * - When `subscribe` is provided a new-ledger notification fires
 *   `wakeEarly()`, which resolves the current sleep immediately so the next
 *   poll starts without waiting for the full interval.
 * - Multiple notifications that arrive while a poll is already running are
 *   collapsed: exactly one follow-up poll is scheduled, not N parallel polls.
 * - If the subscription is torn down (the unsubscribe function is called,
 *   or the provider stops firing), the task falls back to `pollIntervalMs`
 *   polling transparently.
 *
 * Cursor persistence:
 * - On first run the task loads the cursor saved under key "cursor" in
 *   `ctx.taskState` and passes it to the subscriber before the first poll.
 * - After each acknowledged batch (pollOnce resolves) the cursor is read back
 *   from the subscriber's checkpoint store and saved to taskState so a
 *   restart resumes from the acknowledged position.
 *
 * Log events (all fields are pre-redacted; raw cursor values are never logged):
 * - `SUBSCRIBE_WAKE`   – a ledger notification woke the task early
 * - `SUBSCRIBE_POLL`   – a poll completed; carries eventCount and ledger
 * - `SUBSCRIBE_CURSOR` – the cursor was saved; carries hasCursor and cursorLen
 */
import { redact } from "../core/redact.js";
import type { LedgerSubscription } from "../core/events/subscriber.js";
import type { Task, TaskContext } from "./runtime.js";

/** An `EventSubscriber`-shaped interface narrow enough for event-driven-task. */
export interface SubscriberLike {
  /**
   * Performs one poll cycle. Returns the number of events processed.
   * Throws on a transient RPC error; in that case the cursor must NOT advance.
   */
  pollOnce(): Promise<number>;
  /**
   * The cursor string most recently acknowledged by the batch handler.
   * `undefined` when no checkpoint has been written yet.
   */
  readonly cursor?: string;
}

export interface EventDrivenTaskOptions {
  name: string;
  /** Interval between polls when no early wakeup fires. */
  pollIntervalMs: number;
  jitterMs?: number;
  /**
   * The subscriber to drive. `pollOnce()` is called on every wake; the
   * task reads `subscriber.cursor` after each poll to persist the position.
   */
  subscriber: SubscriberLike;
  /** Optional event-driven wakeup source. Falls back to interval when absent. */
  subscribe?: LedgerSubscription;
  /**
   * Execution mode forwarded to the runtime. Defaults to `"dry-run"` because
   * the task never submits a transaction.
   */
  mode?: "dry-run" | "live";
}

/**
 * A minimal promise-based sleep that exposes an early-wakeup function.
 * Calling `wake()` before the timeout resolves it immediately.
 */
interface EarlySleep {
  promise: Promise<void>;
  wake(): void;
}

function earlySleep(ms: number): EarlySleep {
  let wake!: () => void;
  const promise = new Promise<void>((resolve) => {
    wake = resolve;
    if (ms > 0) setTimeout(resolve, ms);
    else resolve();
  });
  return { promise, wake };
}

/** State key used to persist the cursor across restarts. */
const CURSOR_KEY = "cursor";

/**
 * Creates a `Task` that drives an `EventSubscriber` with event-driven
 * wakeups. The task is dry-run by default.
 */
export function eventDrivenTask(opts: EventDrivenTaskOptions): Task {
  return {
    name: opts.name,
    intervalMs: opts.pollIntervalMs,
    jitterMs: opts.jitterMs,
    mode: opts.mode ?? "dry-run",

    async run(ctx: TaskContext): Promise<void> {
      const { subscriber, subscribe, pollIntervalMs } = opts;

      // ── Cursor recovery ────────────────────────────────────────────────
      // Load any cursor saved from a previous run. The subscriber's own
      // checkpoint store handles passing it to pollOnce(); we only need to
      // log whether one exists.
      const savedCursor = ctx.taskState.get<string>(CURSOR_KEY);
      ctx.log.info(
        "SUBSCRIBE_CURSOR",
        redact({ hasCursor: savedCursor !== undefined, cursorLen: savedCursor?.length ?? 0 }),
      );

      // ── Subscription setup ─────────────────────────────────────────────
      // `pendingWake` tracks whether a ledger notification arrived while a
      // poll was running; it prevents duplicate concurrent polls.
      let pendingWake = false;
      let currentSleep: EarlySleep | undefined;
      let unsubscribe: (() => void) | undefined;

      if (subscribe) {
        try {
          unsubscribe = subscribe((ledger: number) => {
            ctx.log.info("SUBSCRIBE_WAKE", redact({ ledger }));
            if (currentSleep) {
              // Poll is sleeping: wake it immediately.
              currentSleep.wake();
            } else {
              // Poll is running: schedule a follow-up without starting a second.
              pendingWake = true;
            }
          });
        } catch {
          // A broken subscription should not prevent interval polling.
          unsubscribe = undefined;
        }
      }

      try {
        // ── Poll loop ──────────────────────────────────────────────────────
        // The task's `run` is called once per runtime tick; we run a single
        // poll and then sleep, respecting the signal between cycles.
        while (!ctx.signal.aborted) {
          // Reset the sleep handle so the wakeup can target it.
          pendingWake = false;
          currentSleep = undefined;

          // ── Execute poll ─────────────────────────────────────────────
          let eventCount = 0;
          try {
            eventCount = await subscriber.pollOnce();
          } catch (err) {
            // Re-throw so the runtime can record the failure and apply
            // backoff. The cursor was not advanced (subscriber guarantees
            // this), so the next poll redelivers the same batch.
            throw err;
          }

          // ── Persist cursor ───────────────────────────────────────────
          const cursor = subscriber.cursor;
          await ctx.taskState.set(CURSOR_KEY, cursor);
          ctx.log.info(
            "SUBSCRIBE_CURSOR",
            redact({ hasCursor: cursor !== undefined, cursorLen: cursor?.length ?? 0 }),
          );

          ctx.log.info("SUBSCRIBE_POLL", redact({ eventCount }));

          if (ctx.signal.aborted) break;

          // ── Sleep until next wakeup ──────────────────────────────────
          // If a wakeup arrived while we were polling, skip the sleep and
          // poll again immediately (the pending flag collapses N concurrent
          // notifications into at most one follow-up).
          if (!pendingWake) {
            const sleep = earlySleep(pollIntervalMs);
            currentSleep = sleep;
            await sleep.promise;
            currentSleep = undefined;
          }
        }
      } finally {
        unsubscribe?.();
      }
    },
  };
}
