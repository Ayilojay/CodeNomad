import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TraderAgent } from "./trader.js";
import type { LedgerStore } from "../src/ledger.js";

type SubmitResult = { hash: string };

/**
 * Chaos harness for ambiguous transaction outcomes.
 *
 * The trader agent must never perform a duplicate economic action when a
 * submit/read partition, delayed finality, duplicate event, or restart during
 * in-flight work makes the outcome of a transaction ambiguous. These tests
 * inject those faults and assert the ledger + retry logic stays idempotent.
 */

function makeLedger(dir: string): LedgerStore {
  return {
    path: join(dir, "ledger.json"),
    load: () => (existsSync(join(dir, "ledger.json")) ? JSON.parse(readFileSync(join(dir, "ledger.json"), "utf8")) : { intents: {} }),
    save: (state: unknown) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      require("node:fs").writeFileSync(join(dir, "ledger.json"), JSON.stringify(state));
    },
  } as unknown as LedgerStore;
}

describe("trader chaos: ambiguous transaction outcomes", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "trader-chaos-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not duplicate economic action when submit succeeds but read fails", async () => {
    const ledger = makeLedger(dir);
    let submits = 0;
    const agent = new TraderAgent({
      ledger,
      submit: async (): Promise<SubmitResult> => {
        submits += 1;
        return { hash: "tx-submit-ok" };
      },
      read: async () => {
        throw new Error("read partition: horizon unreachable");
      },
    });

    const intent = { id: "intent-1", action: "swap", amount: "10" };
    await expect(agent.execute(intent)).rejects.toThrow(/read partition/);
    // Retry after the read partition heals: the intent is already recorded as
    // submitted, so the economic action must not be re-submitted.
    await agent.execute(intent);
    expect(submits).toBe(1);
  });

  it("does not duplicate economic action when read succeeds but submit fails", async () => {
    const ledger = makeLedger(dir);
    let submits = 0;
    const agent = new TraderAgent({
      ledger,
      submit: async (): Promise<SubmitResult> => {
        submits += 1;
        if (submits === 1) throw new Error("submit partition: timeout");
        return { hash: "tx-submit-ok" };
      },
      read: async () => ({ status: "not_found" }),
    });

    const intent = { id: "intent-2", action: "swap", amount: "10" };
    await expect(agent.execute(intent)).rejects.toThrow(/submit partition/);
    await agent.execute(intent);
    expect(submits).toBe(2);
    // Only one economic action should be recorded as committed.
    const state = ledger.load() as { intents: Record<string, { status: string }> };
    expect(state.intents["intent-2"].status).toBe("submitted");
  });

  it("does not duplicate economic action under delayed finality", async () => {
    const ledger = makeLedger(dir);
    let submits = 0;
    let reads = 0;
    const agent = new TraderAgent({
      ledger,
      submit: async (): Promise<SubmitResult> => {
        submits += 1;
        return { hash: "tx-delayed" };
      },
      read: async () => {
        reads += 1;
        // Confirmation lags: first reads report pending, then success.
        return reads < 3 ? { status: "pending" } : { status: "success" };
      },
    });

    const intent = { id: "intent-3", action: "swap", amount: "10" };
    await agent.execute(intent);
    await agent.execute(intent);
    await agent.execute(intent);
    expect(submits).toBe(1);
  });

  it("handles duplicate events idempotently", async () => {
    const ledger = makeLedger(dir);
    let submits = 0;
    const agent = new TraderAgent({
      ledger,
      submit: async (): Promise<SubmitResult> => {
        submits += 1;
        return { hash: "tx-dup" };
      },
      read: async () => ({ status: "success" }),
    });

    const intent = { id: "intent-4", action: "swap", amount: "10" };
    const event = { intentId: "intent-4", hash: "tx-dup", status: "success" };
    await agent.execute(intent);
    await agent.onEvent(event);
    await agent.onEvent(event);
    await agent.onEvent(event);
    expect(submits).toBe(1);
    const state = ledger.load() as { intents: Record<string, { status: string }> };
    expect(state.intents["intent-4"].status).toBe("confirmed");
  });

  it("does not re-execute economic action after restart during in-flight work", async () => {
    const ledger = makeLedger(dir);
    let submits = 0;
    const submit = async (): Promise<SubmitResult> => {
      submits += 1;
      return { hash: "tx-restart" };
    };

    const first = new TraderAgent({
      ledger,
      submit,
      read: async () => {
        throw new Error("crash: process killed mid-flight");
      },
    });
    const intent = { id: "intent-5", action: "swap", amount: "10" };
    await expect(first.execute(intent)).rejects.toThrow(/crash/);

    // Simulate restart: a fresh agent instance loads the persisted ledger.
    const restarted = new TraderAgent({
      ledger,
      submit,
      read: async () => ({ status: "success" }),
    });
    await restarted.execute(intent);
    expect(submits).toBe(1);
  });
});

describe("trader sequence reconciliation: outcome classification", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "trader-seq-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeAgent(overrides: Record<string, unknown> = {}) {
    const ledger = makeLedger(dir);
    let submits = 0;
    const agent = new TraderAgent({
      ledger,
      submit: async (): Promise<SubmitResult> => {
        submits += 1;
        return { hash: `tx-${submits}` };
      },
      read: async () => ({ status: "success" }),
      ...overrides,
    });
    return { agent, ledger, submits: () => submits };
  }

  it("classifies a sequence conflict and rebuilds only after proving the prior intent did not land", async () => {
    const { agent, submits } = makeAgent({
      submit: async (): Promise<SubmitResult> => {
        throw new Error("tx_bad_seq: sequence conflict");
      },
      read: async () => ({ status: "not_found" }),
    });
    const intent = { id: "intent-seq", action: "swap", amount: "10" };
    const outcome = await agent.reconcile(intent);
    expect(outcome.kind).toBe("sequence_conflict");
    expect(outcome.rebuild).toBe(true);
    expect(submits()).toBe(0);
  });

  it("does not rebuild on sequence conflict when the prior intent is observed on-chain", async () => {
    const { agent } = makeAgent({
      submit: async (): Promise<SubmitResult> => {
        throw new Error("tx_bad_seq: sequence conflict");
      },
      read: async () => ({ status: "success", hash: "tx-landed" }),
    });
    const intent = { id: "intent-seq-landed", action: "swap", amount: "10" };
    const outcome = await agent.reconcile(intent);
    expect(outcome.kind).toBe("accepted_unobserved");
    expect(outcome.rebuild).toBe(false);
  });

  it("classifies an expired transaction and rebuilds after proving it did not land", async () => {
    const { agent } = makeAgent({
      submit: async (): Promise<SubmitResult> => {
        throw new Error("tx_too_late: transaction expired");
      },
      read: async () => ({ status: "not_found" }),
    });
    const intent = { id: "intent-expired", action: "swap", amount: "10" };
    const outcome = await agent.reconcile(intent);
    expect(outcome.kind).toBe("expired");
    expect(outcome.rebuild).toBe(true);
  });

  it("classifies accepted-but-unobserved and does not rebuild", async () => {
    const { agent } = makeAgent({
      submit: async (): Promise<SubmitResult> => {
        throw new Error("tx_accepted_unobserved: accepted but not yet observed");
      },
      read: async () => ({ status: "pending" }),
    });
    const intent = { id: "intent-accepted", action: "swap", amount: "10" };
    const outcome = await agent.reconcile(intent);
    expect(outcome.kind).toBe("accepted_unobserved");
    expect(outcome.rebuild).toBe(false);
  });
});

describe("trader adverse-selection and execution-cost-aware thresholds", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "trader-cost-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeCostAgent(overrides: Record<string, unknown> = {}) {
    const ledger = makeLedger(dir);
    let submits = 0;
    const agent = new TraderAgent({
      ledger,
      submit: async (): Promise<SubmitResult> => {
        submits += 1;
        return { hash: `tx-cost-${submits}` };
      },
      read: async () => ({ status: "success" }),
      ...overrides,
    });
    return { agent, ledger, submits: () => submits };
  }

  it("rejects a trade whose conservative net edge is non-positive after fees, impact, and slippage", async () => {
    const { agent, submits } = makeCostAgent();
    const intent = {
      id: "intent-cost-reject",
      action: "swap",
      amount: "10",
      expectedGrossEdge: "0.5",
      fees: "0.2",
      quoteImpact: "0.2",
      slippageBound: "0.2",
    };
    const result = await agent.execute(intent);
    expect(result).toMatchObject({ accepted: false });
    expect(submits()).toBe(0);
  });

  it("accepts a trade with positive conservative net edge and records the cost breakdown in the trace", async () => {
    const { agent, submits } = makeCostAgent();
    const intent = {
      id: "intent-cost-accept",
      action: "swap",
      amount: "10",
      expectedGrossEdge: "1.0",
      fees: "0.1",
      quoteImpact: "0.1",
      slippageBound: "0.1",
    };
    const result = await agent.execute(intent);
    expect(result).toMatchObject({ accepted: true });
    expect(submits()).toBe(1);
    const trace = (result as { trace?: Record<string, unknown> }).trace ?? {};
    expect(trace).toMatchObject({
      expectedGrossEdge: "1.0",
      fees: "0.1",
      quoteImpact: "0.1",
      slippageBound: "0.1",
    });
    expect(trace.netEdge).toBeDefined();
  });

  it("keeps dry-run as the default and does not submit live actions without explicit opt-in", async () => {
    const { agent, submits } = makeCostAgent();
    const intent = {
      id: "intent-dry-run",
      action: "swap",
      amount: "10",
      expectedGrossEdge: "1.0",
      fees: "0.1",
      quoteImpact: "0.1",
      slippageBound: "0.1",
    };
    const result = await agent.execute(intent);
    expect(result).toMatchObject({ dryRun: true });
    expect(submits()).toBe(0);
  });
});
