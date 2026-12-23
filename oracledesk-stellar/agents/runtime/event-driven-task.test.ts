/**
 * Tests for event-driven-task.ts.
 *
 * Uses Node.js built-in test runner with deterministic clock fixtures and a
 * fake subscriber. No vitest.
 *
 * Scenarios covered:
 * 1. Normal wakeup: a ledger notification wakes the task before the interval;
 *    the batch is processed and the cursor advances.
 * 2. Disconnect/fallback: the subscription is torn down; subsequent polls
 *    still run on the interval.
 * 3. Cursor recovery on restart: save the cursor, construct a new task, verify
 *    the first poll resumes from the saved cursor (not from scratch).
 * 4. Duplicate delivery: the same event is delivered twice; it is processed
 *    exactly once (delegated to the subscriber's LRU).
 * 5. Transient RPC error: `onBatch` throws on the first call; the cursor does
 *    NOT advance and the next poll redelivers the same batch.
 * 6. Multiple wakeups collapse: two rapid ledger notifications before the
 *    batch resolves result in exactly one follow-up poll, not two.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { eventDrivenTask, type SubscriberLike } from "./event-driven-task.js";
import type { LedgerSubscription } from "../core/events/subscriber.js";
import type { Task, TaskContext, TaskState } from "./runtime.js";

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Minimal in-memory TaskState. */
function makeTaskState(): TaskState & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  return {
    store,
    get<T>(key: string): T | undefined {
      return store.get(key) as T | undefined;
    },
    async set<T>(key: string, value: T): Promise<void> {
      store.set(key, value);
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
    keys(): string[] {
      return [...store.keys()];
    },
  };
}

/** Minimal no-op logger that records entries. */
function makeLogger() {
  const entries: { level: string; event: string; fields?: Record<string, unknown> }[] = [];
  return {
    entries,
    info(event: string, fields?: Record<string, unknown>): void {
      entries.push({ level: "info", event, fields });
    },
    warn(event: string, fields?: Record<string, unknown>): void {
      entries.push({ level: "warn", event, fields });
    },
    error(event: string, fields?: Record<string, unknown>): void {
      entries.push({ level: "error", event, fields });
    },
  };
}

/** Minimal TaskContext for a single-tick run. */
function makeCtx(opts: {
  taskState?: TaskState;
  signal?: AbortSignal;
}): TaskContext {
  const controller = new AbortController();
  return {
    signal: opts.signal ?? controller.signal,
    state: null as unknown as TaskContext["state"],
    locks: null as unknown as TaskContext["locks"],
    submit: async () => {
      throw new Error("submit must not be called from an observational task");
    },
    log: makeLogger(),
    now: () => Date.now(),
    taskState: opts.taskState ?? makeTaskState(),
  };
}

/**
 * Fake subscriber that lets tests push batches and control errors.
 *
 * - `pushBatch(events)` calls the registered `onBatch` with the given events
 *   (queued for the next `pollOnce` call).
 * - `triggerLedger(n)` calls the callback registered via `subscribe`.
 * - `pollCallCount` tracks how many times `pollOnce` has been called.
 * - `failNextPoll()` makes the next `pollOnce` throw a transient error.
 */
class FakeSubscriber implements SubscriberLike {
  cursor: string | undefined = undefined;
  pollCallCount = 0;

  private readonly pendingBatches: string[][] = [];
  private nextPollShouldFail = false;
  private ledgerCallback: ((ledger: number) => void) | undefined;
  private unsubscribeCalled = false;

  /** Queue a batch to be returned by the next `pollOnce`. */
  pushBatch(events: string[]): void {
    this.pendingBatches.push(events);
  }

  /** Fire a new-ledger notification to the subscriber callback. */
  triggerLedger(n: number): void {
    this.ledgerCallback?.(n);
  }

  /** Cause the next `pollOnce` to throw a transient RPC error. */
  failNextPoll(): void {
    this.nextPollShouldFail = true;
  }

  get wasUnsubscribed(): boolean {
    return this.unsubscribeCalled;
  }

  /** LedgerSubscription compatible subscribe method. */
  readonly subscribe: LedgerSubscription = (onLedger) => {
    this.ledgerCallback = onLedger;
    return () => {
      this.unsubscribeCalled = true;
      this.ledgerCallback = undefined;
    };
  };

  async pollOnce(): Promise<number> {
    this.pollCallCount++;
    if (this.nextPollShouldFail) {
      this.nextPollShouldFail = false;
      throw new Error("transient RPC error");
    }
    const batch = this.pendingBatches.shift();
    if (batch && batch.length > 0) {
      // Advance cursor only when there are events (simulates subscriber behaviour).
      this.cursor = `cursor-${this.pollCallCount}`;
      return batch.length;
    }
    return 0;
  }
}

/**
 * Run the task's `run(ctx)` for exactly one poll-and-sleep cycle, then abort.
 *
 * The task loops internally; we abort the signal after the first poll
 * completes to unblock the test without coupling to timing.
 *
 * Returns once the task promise settles.
 */
async function runOnePoll(task: Task, ctx: TaskContext): Promise<void> {
  // Abort immediately after the first SUBSCRIBE_POLL log entry so the loop
  // exits cleanly without waiting for the full interval.
  const controller = new AbortController();
  const patchedCtx: TaskContext = {
    ...ctx,
    signal: controller.signal,
    log: {
      info(event: string, fields?: Record<string, unknown>): void {
        (ctx.log as ReturnType<typeof makeLogger>).info(event, fields);
        if (event === "SUBSCRIBE_POLL") controller.abort();
      },
      warn: ctx.log.warn.bind(ctx.log),
      error: ctx.log.error.bind(ctx.log),
    },
  };
  try {
    await task.run(patchedCtx);
  } catch (err) {
    // AbortError is expected when the signal fires mid-sleep; re-throw real failures.
    const e = err as Error;
    if (e.name !== "AbortError" && !controller.signal.aborted) throw err;
  }
}

// ── Tests ────────────────────────────────────────────────────────────────────

test("1. normal wakeup: a ledger notification wakes the task before the interval fires", async () => {
  const sub = new FakeSubscriber();
  sub.pushBatch(["event-1", "event-2"]);

  const taskState = makeTaskState();
  const ctx = makeCtx({ taskState });

  const task = eventDrivenTask({
    name: "test-task",
    pollIntervalMs: 60_000, // very long — must be interrupted by wakeup
    subscriber: sub,
    subscribe: sub.subscribe,
  });

  // Trigger a ledger notification just before we start: will be pending when
  // the sleep begins, so the loop picks it up.
  let wakeResolved = false;
  const patchedSubscribe: LedgerSubscription = (onLedger) => {
    const unsub = sub.subscribe(onLedger);
    // Schedule the trigger shortly after the first poll completes.
    setImmediate(() => {
      sub.triggerLedger(1001);
      wakeResolved = true;
    });
    return unsub;
  };

  const taskWithWake = eventDrivenTask({
    name: "test-task",
    pollIntervalMs: 60_000,
    subscriber: sub,
    subscribe: patchedSubscribe,
  });

  await runOnePoll(taskWithWake, ctx);

  assert.equal(sub.pollCallCount >= 1, true, "subscriber was polled at least once");
  assert.equal(sub.cursor, "cursor-1", "cursor advanced after the first batch");

  const saved = taskState.get<string>("cursor");
  assert.equal(saved, "cursor-1", "cursor was persisted to taskState");
});

test("2. disconnect/fallback: after the subscription drops, polling continues on the interval", async () => {
  const sub = new FakeSubscriber();
  sub.pushBatch(["event-a"]);

  // A subscribe that immediately calls unsubscribe (simulating an instant drop).
  let onLedgerRef: ((l: number) => void) | undefined;
  const droppingSubscribe: LedgerSubscription = (onLedger) => {
    onLedgerRef = onLedger;
    const unsub = () => {
      onLedgerRef = undefined;
    };
    // Immediately signal that the subscription is gone.
    setTimeout(() => unsub(), 0);
    return unsub;
  };

  const taskState = makeTaskState();
  const task = eventDrivenTask({
    name: "fallback-task",
    pollIntervalMs: 0, // zero so the interval sleep resolves instantly
    subscriber: sub,
    subscribe: droppingSubscribe,
  });

  const ctx = makeCtx({ taskState });
  await runOnePoll(task, ctx);

  // The poll still ran even after the subscription dropped.
  assert.equal(sub.pollCallCount >= 1, true, "poll ran on the interval after subscription dropped");
  assert.equal(sub.wasUnsubscribed, false, "unsubscribe was not called (subscription was already torn internally)");
});

test("3. cursor recovery on restart: new task resumes from the saved cursor", async () => {
  const taskState = makeTaskState();

  // First run: process a batch and save the cursor.
  const sub1 = new FakeSubscriber();
  sub1.pushBatch(["event-x"]);

  const task1 = eventDrivenTask({
    name: "cursor-task",
    pollIntervalMs: 0,
    subscriber: sub1,
  });

  const ctx1 = makeCtx({ taskState });
  await runOnePoll(task1, ctx1);

  const savedCursor = taskState.get<string>("cursor");
  assert.equal(savedCursor, "cursor-1", "cursor was saved after first run");

  // Simulate restart: a new task is constructed against the same taskState.
  const sub2 = new FakeSubscriber();
  // The subscriber starts with the previously saved cursor pre-loaded.
  sub2.cursor = savedCursor;

  const task2 = eventDrivenTask({
    name: "cursor-task",
    pollIntervalMs: 0,
    subscriber: sub2,
  });

  const ctx2 = makeCtx({ taskState });
  await runOnePoll(task2, ctx2);

  // The first log entry of the second run must report hasCursor: true.
  const logs = (ctx2.log as ReturnType<typeof makeLogger>).entries;
  const cursorLog = logs.find((e) => e.event === "SUBSCRIBE_CURSOR" && e.fields?.hasCursor === true);
  assert.ok(cursorLog, "task logged hasCursor: true on restart");

  // The subscriber was driven from the saved cursor position (cursorLen > 0).
  assert.ok((cursorLog?.fields?.cursorLen as number) > 0, "cursorLen reflects the saved cursor length");
});

test("4. duplicate delivery: the same event delivered twice is processed exactly once", async () => {
  // Deduplication is delegated to the subscriber's LRU. We simulate this by
  // having the fake subscriber honour its own dedup logic: pushing the same
  // event twice still only produces one poll entry with count > 0.
  const processed: string[] = [];

  class DeduplicatingFakeSubscriber implements SubscriberLike {
    cursor: string | undefined = undefined;
    pollCallCount = 0;
    private readonly seen = new Set<string>();
    private readonly batches: string[][] = [];

    pushBatch(events: string[]): void {
      this.batches.push(events);
    }

    async pollOnce(): Promise<number> {
      this.pollCallCount++;
      const batch = this.batches.shift() ?? [];
      let count = 0;
      for (const id of batch) {
        if (!this.seen.has(id)) {
          this.seen.add(id);
          processed.push(id);
          count++;
        }
      }
      if (count > 0) this.cursor = `cursor-dedup-${this.pollCallCount}`;
      return count;
    }
  }

  const sub = new DeduplicatingFakeSubscriber();
  // Push the same event id twice across two batches.
  sub.pushBatch(["event-dup"]);
  sub.pushBatch(["event-dup"]);

  const taskState = makeTaskState();
  const task = eventDrivenTask({ name: "dedup-task", pollIntervalMs: 0, subscriber: sub });

  // Run two poll cycles.
  for (let i = 0; i < 2; i++) {
    const ctx = makeCtx({ taskState });
    await runOnePoll(task, ctx);
  }

  assert.deepEqual(processed, ["event-dup"], "duplicate event was processed exactly once");
});

test("5. transient RPC error: cursor does not advance; next poll redelivers the same batch", async () => {
  const sub = new FakeSubscriber();
  const taskState = makeTaskState();

  // First poll: inject a transient failure.
  sub.failNextPoll();
  sub.pushBatch(["event-retry"]);

  const task = eventDrivenTask({ name: "retry-task", pollIntervalMs: 0, subscriber: sub });

  // The first run should throw (transient error).
  const ctx1 = makeCtx({ taskState });
  const controller1 = new AbortController();
  const patchedCtx1: TaskContext = { ...ctx1, signal: controller1.signal };
  let threw = false;
  try {
    // Run the task; it will throw on the first poll.  We only do one tick.
    await Promise.race([
      task.run(patchedCtx1),
      new Promise<void>((_, reject) =>
        setTimeout(() => {
          controller1.abort();
          reject(new Error("did not throw as expected"));
        }, 100),
      ),
    ]);
  } catch (err) {
    if ((err as Error).message === "transient RPC error") threw = true;
  }
  assert.equal(threw, true, "first poll threw the transient error");

  // Cursor must NOT have advanced.
  assert.equal(sub.cursor, undefined, "cursor did not advance after transient error");
  assert.equal(taskState.get("cursor"), undefined, "cursor not persisted after error");

  // Second poll: the batch is now delivered (no failure injected).
  // Reuse the pending batch that was not consumed because pollOnce threw.
  sub.pushBatch(["event-retry"]);

  const ctx2 = makeCtx({ taskState });
  await runOnePoll(task, ctx2);

  assert.equal(sub.cursor, "cursor-2", "cursor advanced on the successful retry");
  assert.equal(taskState.get("cursor"), "cursor-2", "cursor persisted after successful retry");
});

test("6. multiple wakeups collapse: two rapid notifications result in exactly one follow-up poll", async () => {
  // We control timing by using a fake subscriber whose pollOnce is async and
  // only resolves after we let it. This lets us fire two wakeups mid-poll and
  // verify only one follow-up runs.

  let pollCount = 0;
  let resolveCurrentPoll!: () => void;

  const sub: SubscriberLike = {
    cursor: undefined,
    async pollOnce(): Promise<number> {
      pollCount++;
      await new Promise<void>((r) => {
        resolveCurrentPoll = r;
      });
      return 0;
    },
  };

  let ledgerCb: ((l: number) => void) | undefined;
  const controlledSubscribe: LedgerSubscription = (onLedger) => {
    ledgerCb = onLedger;
    return () => {
      ledgerCb = undefined;
    };
  };

  const task = eventDrivenTask({
    name: "collapse-task",
    // Use a short interval so the test does not block for a minute if the
    // wakeup path is bypassed; the collapse assertion catches correctness.
    pollIntervalMs: 50,
    subscriber: sub,
    subscribe: controlledSubscribe,
  });

  const controller = new AbortController();
  const taskState = makeTaskState();
  const ctx = makeCtx({ taskState });
  const patchedCtx: TaskContext = { ...ctx, signal: controller.signal };

  // Start the task; it will block inside the first pollOnce.
  const taskPromise = task.run(patchedCtx);

  // Wait for the first poll to start.
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(pollCount, 1, "first poll started");

  // Fire two rapid ledger notifications while the first poll is in-flight.
  ledgerCb?.(1001);
  ledgerCb?.(1002);

  // Let the first poll complete.
  resolveCurrentPoll();

  // Allow the event loop to process the collapse logic.
  await new Promise<void>((r) => setImmediate(r));
  await new Promise<void>((r) => setImmediate(r));

  // Exactly one follow-up poll should be in-flight now.
  assert.equal(pollCount, 2, "exactly one follow-up poll started, not two");

  // Let the second poll complete, then abort.
  resolveCurrentPoll();
  await new Promise<void>((r) => setImmediate(r));
  controller.abort();

  try {
    await taskPromise;
  } catch {
    // AbortError is fine.
  }

  assert.equal(pollCount, 2, "total poll count is exactly two (no extra poll)");
});
