import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  Account, Keypair, Networks, SorobanDataBuilder, StrKey, Transaction, xdr, type rpc,
} from "@stellar/stellar-sdk";
import { createJournalRecord, TransactionJournal } from "./journal.js";
import { runSettlementKeeper, type KeeperOptions } from "./settlement-keeper.js";
import { runSnapshotKeeper, type SnapshotKeeperOptions } from "./snapshot-keeper.js";

const source = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 17));
const marketCore = StrKey.encodeContract(Buffer.alloc(32, 9));
const meta = { id: "fake", latestLedger: 10, events: [], _parsed: true };
const result = (retval: xdr.ScVal): rpc.Api.SimulateTransactionSuccessResponse => ({
  ...meta,
  transactionData: new SorobanDataBuilder(),
  minResourceFee: "0",
  result: { auth: [], retval },
});

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), "settlement-keeper-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const simulated: string[] = [];
  const sent: Transaction[] = [];
  const reports: string[] = [];
  const cursors: bigint[] = [];
  const journal = new TransactionJournal(join(dir, "transactions.jsonl"));
  let restored = false;
  const options: KeeperOptions = {
    marketCore,
    source: source.publicKey(),
    networkPassphrase: Networks.TESTNET,
    limit: 2,
    maxFee: 10_000n,
    journal,
    report: ({ status }) => reports.push(status),
    checkpoint: async (cursor) => { cursors.push(cursor); },
    server: {
      getAccount: async () => new Account(source.publicKey(), String(sent.length)),
      simulateTransaction: async (envelope) => {
        assert.ok(envelope instanceof Transaction);
        const operation = envelope.operations[0];
        assert.equal(operation.type, "invokeHostFunction");
        if (operation.type !== "invokeHostFunction") throw new Error("unexpected operation");
        const call = operation.func.invokeContract();
        const fn = call.functionName().toString();
        if (fn === "market_count") {
          simulated.push(fn);
          return result(xdr.ScVal.scvU64(xdr.Uint64.fromString("3")));
        }
        assert.equal(fn, "finalize_market");
        const id = call.args()[0].u64().toString();
        simulated.push(id);
        if (id === "1") return { ...meta, error: "Error(Contract, #28)" };
        const success = result(xdr.ScVal.scvVoid());
        if (id === "0" && !restored) {
          return {
            ...success,
            result: { auth: [], retval: xdr.ScVal.scvVoid() },
            restorePreamble: {
              transactionData: new SorobanDataBuilder(),
              minResourceFee: "0",
            },
          };
        }
        return success;
      },
      sendTransaction: async (envelope) => {
        assert.ok(envelope instanceof Transaction);
        sent.push(envelope);
        if (envelope.operations[0].type === "restoreFootprint") restored = true;
        return {
          status: "PENDING",
          hash: envelope.hash().toString("hex"),
          latestLedger: 10,
          latestLedgerCloseTime: 0,
        };
      },
      getTransaction: async (hash) => ({
        status: "SUCCESS",
        txHash: hash,
      }) as Awaited<ReturnType<rpc.Server["getTransaction"]>>,
    },
  };
  const sign = async (unsigned: string) => {
    const tx = new Transaction(unsigned, Networks.TESTNET);
    tx.sign(source);
    return tx.toXDR();
  };
  return { options, sign, simulated, sent, reports, cursors };
}

test("dry-run reports archived and ineligible markets within the scan bound", async (t) => {
  const f = await fixture(t);
  await runSettlementKeeper(f.options, 0n);
  assert.deepEqual(f.simulated, ["market_count", "0", "1"]);
  assert.deepEqual(f.reports, ["restore-required", "redemption-window-open"]);
  assert.deepEqual(f.cursors, [1n, 2n]);
  assert.deepEqual(f.sent, []);
});

test("keeper restores separately, re-simulates, and settles using a fresh sequence", async (t) => {
  const f = await fixture(t);
  await runSettlementKeeper({ ...f.options, sign: f.sign }, 0n);
  assert.deepEqual(f.simulated, ["market_count", "0", "0", "1"]);
  assert.deepEqual(f.sent.map((tx) => tx.operations[0].type), ["restoreFootprint", "invokeHostFunction"]);
  assert.deepEqual(f.sent.map((tx) => tx.sequence), ["1", "2"]);
  assert.deepEqual(f.reports, ["restored", "finalized", "redemption-window-open"]);
  assert.equal((await f.options.journal.latestById()).get("finalize:0")?.stage, "confirmed");
});

test("restart reconciles a confirmed envelope and continues from its checkpoint", async (t) => {
  const f = await fixture(t);
  const opts = { ...f.options, sign: f.sign };
  await runSettlementKeeper(opts, 2n);
  const entry = (await opts.journal.latestById()).get("finalize:2");
  assert.ok(entry);
  await opts.journal.append(createJournalRecord({ ...entry, stage: "uncertain" }));
  await runSettlementKeeper(opts, 1n);
  assert.deepEqual(f.simulated, ["market_count", "2", "market_count", "1", "2"]);
  assert.equal(f.reports.filter((status) => status === "reconciled").length, 1);
  assert.equal(f.cursors.at(-1), 0n);
});

test("fee cap blocks signing and submission while the cursor advances", async (t) => {
  const f = await fixture(t);
  const sign = async (): Promise<string> => { assert.fail("signer must not run"); };
  await runSettlementKeeper({ ...f.options, maxFee: 1n, sign }, 2n);
  assert.deepEqual(f.reports, ["failed"]);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.cursors, [0n]);
});

type SnapshotFixtureOptions = {
  /** Market ids returned by `closing_markets`, in scan order. */
  closing?: string[];
  /** Simulated failure for `submit_snapshot` keyed by market id. */
  simulateError?: Record<string, string>;
  /** Fail `sendTransaction` for the first N submissions of a market id. */
  sendFailures?: Record<string, number>;
  /** `getTransaction` status per submitted hash; defaults to SUCCESS. */
  txStatus?: Record<string, "SUCCESS" | "FAILED" | "NOT_FOUND">;
  /** Simulated ledger close time used for freshness checks. */
  ledgerCloseTime?: number;
};

async function snapshotFixture(
  t: { after: (fn: () => Promise<void>) => void },
  config: SnapshotFixtureOptions = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "snapshot-keeper-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const closing = config.closing ?? ["7"];
  const simulated: string[] = [];
  const sent: Transaction[] = [];
  const reports: Array<{ status: string; market?: string; reason?: string }> = [];
  const cursors: bigint[] = [];
  const journal = new TransactionJournal(join(dir, "transactions.jsonl"));
  const remainingFailures = new Map(Object.entries(config.sendFailures ?? {}));
  const hashes = new Map<string, string>();
  const options: SnapshotKeeperOptions = {
    marketCore,
    source: source.publicKey(),
    networkPassphrase: Networks.TESTNET,
    limit: 2,
    maxFee: 10_000n,
    journal,
    report: (entry) => reports.push(entry),
    checkpoint: async (cursor) => { cursors.push(cursor); },
    server: {
      getAccount: async () => new Account(source.publicKey(), String(sent.length)),
      simulateTransaction: async (envelope) => {
        assert.ok(envelope instanceof Transaction);
        const operation = envelope.operations[0];
        assert.equal(operation.type, "invokeHostFunction");
        if (operation.type !== "invokeHostFunction") throw new Error("unexpected operation");
        const call = operation.func.invokeContract();
        const fn = call.functionName().toString();
        if (fn === "closing_markets") {
          simulated.push(fn);
          return result(xdr.ScVal.scvVec(closing.map((id) => xdr.ScVal.scvU64(xdr.Uint64.fromString(id)))));
        }
        assert.equal(fn, "submit_snapshot");
        const id = call.args()[0].u64().toString();
        simulated.push(id);
        const error = config.simulateError?.[id];
        if (error) return { ...meta, error };
        return result(xdr.ScVal.scvVoid());
      },
      sendTransaction: async (envelope) => {
        assert.ok(envelope instanceof Transaction);
        const operation = envelope.operations[0];
        if (operation.type !== "invokeHostFunction") throw new Error("unexpected operation");
        const id = operation.func.invokeContract().args()[0].u64().toString();
        const left = remainingFailures.get(id) ?? 0;
        if (left > 0) {
          remainingFailures.set(id, left - 1);
          throw new Error("rpc connection reset");
        }
        sent.push(envelope);
        const hash = envelope.hash().toString("hex");
        hashes.set(id, hash);
        return {
          status: "PENDING",
          hash,
          latestLedger: 10,
          latestLedgerCloseTime: config.ledgerCloseTime ?? 0,
        };
      },
      getTransaction: async (hash) => {
        const status = config.txStatus?.[hash] ?? "SUCCESS";
        if (status === "NOT_FOUND") {
          return { status: "NOT_FOUND" } as Awaited<ReturnType<rpc.Server["getTransaction"]>>;
        }
        return { status, txHash: hash } as Awaited<ReturnType<rpc.Server["getTransaction"]>>;
      },
    },
  };
  const sign = async (unsigned: string) => {
    const tx = new Transaction(unsigned, Networks.TESTNET);
    tx.sign(source);
    return tx.toXDR();
  };
  return { options, sign, simulated, sent, reports, cursors, hashes };
}

test("snapshot keeper samples each closing market once and checkpoints past it", async (t) => {
  const f = await snapshotFixture(t, { closing: ["7", "8"] });
  await runSnapshotKeeper({ ...f.options, sign: f.sign }, 0n);
  assert.deepEqual(f.simulated, ["closing_markets", "7", "8"]);
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.reports.map((r) => r.status), ["snapshotted", "snapshotted"]);
  assert.deepEqual(f.cursors, [1n, 2n]);
  const entries = await f.options.journal.latestById();
  assert.equal(entries.get("snapshot:7")?.stage, "confirmed");
  assert.equal(entries.get("snapshot:8")?.stage, "confirmed");
});

test("snapshot keeper skips a market already confirmed in the journal", async (t) => {
  const f = await snapshotFixture(t, { closing: ["7"] });
  const opts = { ...f.options, sign: f.sign };
  await runSnapshotKeeper(opts, 0n);
  const entry = (await opts.journal.latestById()).get("snapshot:7");
  assert.ok(entry);
  await runSnapshotKeeper(opts, 0n);
  assert.deepEqual(f.simulated, ["closing_markets", "7", "closing_markets"]);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.reports.map((r) => r.status), ["snapshotted", "duplicate"]);
});

test("snapshot keeper retries after an RPC interruption without double submission", async (t) => {
  const f = await snapshotFixture(t, { closing: ["7"], sendFailures: { "7": 1 } });
  const opts = { ...f.options, sign: f.sign };
  await runSnapshotKeeper(opts, 0n);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.reports.map((r) => r.status), ["retry"]);
  assert.deepEqual(f.cursors, []);
  await runSnapshotKeeper(opts, 0n);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.reports.map((r) => r.status), ["retry", "snapshotted"]);
  assert.deepEqual(f.cursors, [1n]);
});

test("snapshot keeper reconciles an uncertain submission from the journal", async (t) => {
  const f = await snapshotFixture(t, { closing: ["7"] });
  const opts = { ...f.options, sign: f.sign };
  await runSnapshotKeeper(opts, 0n);
  const entry = (await opts.journal.latestById()).get("snapshot:7");
  assert.ok(entry);
  await opts.journal.append(createJournalRecord({ ...entry, stage: "uncertain" }));
  await runSnapshotKeeper(opts, 0n);
  assert.equal(f.sent.length, 1);
  assert.equal(f.reports.filter((r) => r.status === "reconciled").length, 1);
  assert.equal((await opts.journal.latestById()).get("snapshot:7")?.stage, "confirmed");
});

test("snapshot keeper records a stale feed for operator action and advances", async (t) => {
  const f = await snapshotFixture(t, {
    closing: ["7"],
    simulateError: { "7": "Error(Contract, #31)" },
  });
  await runSnapshotKeeper({ ...f.options, sign: f.sign }, 0n);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.reports.map((r) => r.status), ["stale-feed"]);
  assert.deepEqual(f.cursors, [1n]);
});

test("snapshot keeper does not advance the cursor when a submission is rejected", async (t) => {
  const f = await snapshotFixture(t, { closing: ["7"], maxFee: 1n } as SnapshotFixtureOptions);
  const sign = async (): Promise<string> => { assert.fail("signer must not run"); };
  await runSnapshotKeeper({ ...f.options, maxFee: 1n, sign }, 0n);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.reports.map((r) => r.status), ["failed"]);
  assert.deepEqual(f.cursors, []);
});
