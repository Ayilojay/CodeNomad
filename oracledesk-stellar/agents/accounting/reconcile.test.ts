/**
 * Event-replay tests of the treasury reconciler. The fixtures are real events
 * and checkpoints of the contract, written by its own tests
 * (contracts/treasury/src/test/accounting_trail.rs).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { nativeToScVal, SorobanDataBuilder, xdr } from "@stellar/stellar-sdk";
import { Journal } from "./journal.js";
import { reconcile, type FindingCode, type Reconciliation } from "./reconcile.js";
import { decodeRecord, decodeValue, type RawEvent } from "./record.js";
import { renderReport, toJson } from "./report.js";
import { sync, type EventPage, type TrailSource } from "./source.js";

const FIXTURES = fileURLToPath(new URL("../../contracts/treasury/fixtures/accounting/", import.meta.url));

interface Fixture {
  contract: string;
  events: RawEvent[];
  checkpoint: string;
}

function load(name: string): Fixture {
  const f = JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as Fixture;
  return { ...f, contract: String(decodeValue(f.contract)) };
}

const lifecycle = load("lifecycle");
const run = (f: Fixture, events: RawEvent[] = f.events): Reconciliation => reconcile(f.contract, events, f.checkpoint);
const codes = (r: Reconciliation): FindingCode[] => r.findings.map((x) => x.code);
const errors = (r: Reconciliation): FindingCode[] => r.findings.filter((x) => x.severity === "error").map((x) => x.code);
const opOf = (e: RawEvent): bigint => decodeRecord(e).opId;

/** Rewrites one field of a record's data map. */
function patch(e: RawEvent, field: string, value: xdr.ScVal): RawEvent {
  const entries = xdr.ScVal.fromXDR(e.value, "base64").map()!;
  return {
    ...e,
    value: xdr.ScVal.scvMap(
      entries.map((x) => (x.key().sym().toString() === field ? new xdr.ScMapEntry({ key: x.key(), val: value }) : x)),
    ).toXDR("base64"),
  };
}

/** The checkpoint the contract would have returned right after op `n`. */
function checkpointAfter(f: Fixture, n: number): string {
  const r = decodeRecord(f.events[n - 1]);
  const pnl = f.events.slice(0, n).reduce((t, e) => t + decodeRecord(e).realizedPnl, 0n);
  const sorted = (o: Record<string, xdr.ScVal>) =>
    xdr.ScVal.scvMap(
      Object.keys(o)
        .sort()
        .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: o[k] })),
    );
  const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
  const booked = sorted(Object.fromEntries(Object.entries(r.booked).map(([k, v]) => [k, i128(v)])));
  return sorted({
    ledger: xdr.ScVal.scvU32(r.ledger),
    timestamp: nativeToScVal(r.timestamp, { type: "u64" }),
    collateral: nativeToScVal(f.contract, { type: "address" }),
    state: sorted({ version: xdr.ScVal.scvU32(1), last_op_id: nativeToScVal(r.opId, { type: "u64" }), booked, realized_pnl: i128(pnl) }),
    actual: booked,
    yield_value: i128(r.booked.yield_principal),
  }).toXDR("base64");
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "treasury-accounting-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const HEAD = 1_000;
const headCursor = `${(((BigInt(HEAD) + 1n) << 32n) - 1n).toString().padStart(19, "0")}-4294967295`;

/** RPC behaviour over a fixture: pages, cursors, and an optional failure. */
class FakeSource implements TrailSource {
  calls = 0;
  constructor(
    readonly f: Fixture,
    readonly limit = 3,
    readonly failOnCall = Infinity,
  ) {}
  async page(from: { cursor: string } | { startLedger: number }): Promise<EventPage> {
    if (++this.calls === this.failOnCall) throw new Error("connection reset");
    const rest = this.f.events.filter((e) => ("cursor" in from ? e.id > from.cursor : e.ledger >= from.startLedger));
    const events = rest.slice(0, this.limit);
    const full = events.length === this.limit;
    return { events, full, latestLedger: HEAD, cursor: full ? events[events.length - 1].id : headCursor };
  }
  async checkpoint(): Promise<string> {
    return this.f.checkpoint;
  }
}

const identity = { contract: lifecycle.contract, network: "test" };

async function cleanRun(dir: string): Promise<{ path: string; json: string }> {
  const path = join(dir, "clean.jsonl");
  const journal = Journal.open(path, identity);
  assert.equal(await sync(new FakeSource(lifecycle), journal, 1), lifecycle.events.length);
  return { path, json: toJson(run(lifecycle, journal.events)) };
}

// ----- totals ----------------------------------------------------------------

test("a full life cycle replays to exactly the contract's balances", () => {
  const r = run(lifecycle);
  assert.equal(r.reconciled, true);
  assert.deepEqual(codes(r), ["unattributed_inflow"]);
  assert.equal(r.opening, "genesis");
  assert.equal(BigInt(r.replayed), r.checkpoint.lastOpId);
  assert.deepEqual(r.indexed, r.checkpoint.actual);
  assert.equal(r.indexedPnl, r.checkpoint.realizedPnl);
  assert.equal(r.realizedYield, 70_000_000n);
  // Every share is accounted for, and movements add up to what is held.
  assert.equal(r.owners.reduce((t, o) => t + o.shares, r.deadShares + r.baselineShares), r.indexed.shares);
  assert.equal(r.flows.reduce((t, f) => t + f.liquid, 0n), r.indexed.liquid);
  for (const m of r.markets) assert.equal(m.realizedPnl, m.proceeds - m.cost);
});

test("every prefix of the trail reconciles with the checkpoint of its moment", () => {
  let sawTicket = false;
  for (let n = 1; n <= lifecycle.events.length; n++) {
    const r = reconcile(lifecycle.contract, lifecycle.events, checkpointAfter(lifecycle, n));
    assert.deepEqual(errors(r), [], `after op ${n}`);
    assert.equal(r.replayed, n);
    assert.equal(r.newer, lifecycle.events.length - n);
    assert.equal(r.tickets.reduce((t, x) => t + x.remaining, 0n), r.indexed.queue_reserved);
    sawTicket ||= r.tickets.length > 0;
  }
  assert.ok(sawTicket);
});

test("an upgraded treasury reconciles from its baseline and says what it cannot verify", () => {
  const r = run(load("migration"));
  assert.equal(r.reconciled, true);
  assert.equal(r.opening, "baseline");
  assert.deepEqual(codes(r), ["pnl_unverifiable"]);
  assert.equal(r.baselineShares, r.indexed.shares);
  assert.match(renderReport(r), /earlier history is not covered/);
});

test("PnL that ignores batch proceeds is an error, although balances match", () => {
  const r = run(load("batch_redeem"));
  assert.equal(r.reconciled, false);
  assert.deepEqual(codes(r), ["pnl_mismatch"]);
  assert.deepEqual(r.indexed, r.checkpoint.actual);
});

test("collateral that arrived after the last record is reported, not absorbed", () => {
  const r = run(load("unbooked_transfer"));
  assert.deepEqual(errors(r), ["unbooked_balance"]);
  assert.equal(r.checkpoint.actual.liquid - r.indexed.liquid, 30_000_000n);
});

// ----- damaged trails ----------------------------------------------------------

test("missing records are named and never filled in", () => {
  const without = (...ops: number[]) => lifecycle.events.filter((e) => !ops.includes(Number(opOf(e))));
  for (const [ops, expected] of [
    [[1], [1n]],
    [[2, 3], [2n, 3n]],
    [[lifecycle.events.length], [BigInt(lifecycle.events.length)]],
  ] as const) {
    const events = without(...ops);
    const r = run(lifecycle, events);
    assert.equal(r.reconciled, false);
    assert.deepEqual(r.findings.find((f) => f.code === "missing_records")?.opIds, expected);
    assert.equal(r.indexed.liquid, events.reduce((t, e) => t + decodeRecord(e).delta.liquid, 0n));
  }
  assert.ok(errors(run(lifecycle, without(2, 3))).includes("head_mismatch"));
  assert.deepEqual(run(lifecycle, []).findings[0].opIds, [1n, BigInt(lifecycle.events.length)]);
});

test("an operation recorded twice is counted once and reported", () => {
  const copy = { ...lifecycle.events[1], id: `${lifecycle.events[1].id.slice(0, -1)}9` };
  const r = run(lifecycle, [...lifecycle.events, copy]);
  assert.deepEqual(errors(r), ["duplicate_record"]);
  assert.deepEqual(r.indexed, r.checkpoint.actual);
});

test("two versions of one operation are both left out", () => {
  const other = patch({ ...lifecycle.events[1], id: `${lifecycle.events[1].id.slice(0, -1)}9` }, "ticket_id", nativeToScVal(9n, { type: "u64" }));
  const found = errors(run(lifecycle, [...lifecycle.events, other]));
  for (const code of ["conflicting_record", "missing_records", "head_mismatch"] as const) assert.ok(found.includes(code), code);
});

test("a changed amount breaks the chain", () => {
  const i = lifecycle.events.findIndex((e) => decodeRecord(e).kind === "deposit");
  const donor = decodeRecord(lifecycle.events[i]);
  const delta = xdr.ScVal.scvMap(
    Object.entries(donor.delta)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: nativeToScVal(k === "liquid" ? v + 1n : v, { type: "i128" }) })),
  );
  const found = errors(run(lifecycle, lifecycle.events.with(i, patch(lifecycle.events[i], "delta", delta))));
  assert.ok(found.includes("broken_chain") && found.includes("head_mismatch"));
});

test("records of an unknown version or in the wrong ledger are reported", () => {
  const last = lifecycle.events.length - 1;
  const future = patch(lifecycle.events[last], "version", xdr.ScVal.scvU32(2));
  assert.ok(errors(run(lifecycle, lifecycle.events.with(last, future))).includes("undecodable_record"));
  const moved = { ...lifecycle.events[last], ledger: lifecycle.events[last].ledger + 1 };
  assert.deepEqual(errors(run(lifecycle, lifecycle.events.with(last, moved))), ["wrong_ledger"]);
});

test("delivery order and redelivery do not matter", () => {
  const shuffled = [...lifecycle.events].reverse().concat(lifecycle.events.slice(0, 5));
  assert.equal(toJson(run(lifecycle, shuffled)), toJson(run(lifecycle)));
});

// ----- interruption and restart ------------------------------------------------

test("a run that fails on any page resumes to the clean result", async (t) => {
  const dir = tempDir(t);
  const clean = await cleanRun(dir);
  const pages = Math.ceil((lifecycle.events.length + 1) / 3);
  for (let failOnCall = 1; failOnCall <= pages; failOnCall++) {
    const path = join(dir, `fail-${failOnCall}.jsonl`);
    await assert.rejects(sync(new FakeSource(lifecycle, 3, failOnCall), Journal.open(path, identity), 1), /connection reset/);
    const resumed = Journal.open(path, identity);
    await sync(new FakeSource(lifecycle, 3), resumed, resumed.cursor ? undefined : 1);
    assert.equal(toJson(run(lifecycle, resumed.events)), clean.json);
    assert.equal(readFileSync(path, "utf8"), readFileSync(clean.path, "utf8"));
  }
});

test("a journal cut off anywhere by a crash recovers to the clean result", async (t) => {
  const dir = tempDir(t);
  const clean = await cleanRun(dir);
  const bytes = readFileSync(clean.path);
  const cuts = new Set<number>([0]);
  for (let start = 0; start < bytes.length; ) {
    const end = bytes.indexOf(0x0a, start) + 1;
    for (const cut of [start + 1, Math.floor((start + end) / 2), end - 1, end]) cuts.add(cut);
    start = end;
  }
  const path = join(dir, "cut.jsonl");
  for (const cut of cuts) {
    writeFileSync(path, bytes.subarray(0, cut));
    const journal = Journal.open(path, identity);
    await sync(new FakeSource(lifecycle), journal, journal.cursor ? undefined : 1);
    assert.equal(toJson(run(lifecycle, journal.events)), clean.json, `cut at byte ${cut}`);
    // And what is on disk now loads to the same thing.
    assert.equal(toJson(run(lifecycle, Journal.open(path, identity).events)), clean.json);
  }
});

test("repeating a finished run changes nothing", async (t) => {
  const { path, json } = await cleanRun(tempDir(t));
  const before = readFileSync(path, "utf8");
  const again = Journal.open(path, identity);
  assert.equal(await sync(new FakeSource(lifecycle), again), 0);
  assert.equal(await sync(new FakeSource(lifecycle), again, 1), 0);
  assert.equal(toJson(run(lifecycle, again.events)), json);
  assert.deepEqual(
    readFileSync(path, "utf8").split("\n").filter((l) => l.includes('"event"')),
    before.split("\n").filter((l) => l.includes('"event"')),
  );
});

test("a full page ending inside the newest ledger is not the end", async (t) => {
  const inHead = lifecycle.events.map((e, i) => ({ ...e, ledger: HEAD, id: `${((BigInt(HEAD) << 32n) + 4096n).toString().padStart(19, "0")}-${String(i).padStart(10, "0")}` }));
  const journal = Journal.open(join(tempDir(t), "j.jsonl"), identity);
  assert.equal(await sync(new FakeSource({ ...lifecycle, events: inHead }, 4), journal, 1), inHead.length);
});

test("a journal is refused when damaged, foreign, or contradicted by RPC", async (t) => {
  const dir = tempDir(t);
  const { path } = await cleanRun(dir);
  assert.throws(() => Journal.open(path, { ...identity, network: "other" }), /belongs to/);
  const journal = Journal.open(path, identity);
  assert.throws(() => journal.commit([{ ...lifecycle.events[0], value: lifecycle.events[1].value }], "x"), /differ from the journal/);
  const lines = readFileSync(path, "utf8").split("\n");
  lines[2] = lines[2].slice(0, 40);
  writeFileSync(path, lines.join("\n"));
  assert.throws(() => Journal.open(path, identity), /:3 is damaged/);
});

// ----- the command, against an HTTP RPC -------------------------------------------

test("the command reconciles over RPC, resumes, and reports by exit status", async (t) => {
  let fixture = lifecycle;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body) as { id: unknown; method: string; params: Record<string, any> };
      const reply = (result: unknown) => res.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "simulateTransaction") {
        return reply({
          latestLedger: HEAD,
          minResourceFee: "0",
          events: [],
          transactionData: new SorobanDataBuilder().build().toXDR("base64"),
          results: [{ auth: [], xdr: fixture.checkpoint }],
        });
      }
      assert.equal(method, "getEvents");
      assert.deepEqual(params.filters[0].contractIds, [lifecycle.contract]);
      const cursor = params.pagination?.cursor as string | undefined;
      const events = fixture.events
        .filter((e) => (cursor ? e.id > cursor : e.ledger >= params.startLedger))
        .map((e) => ({
          type: "contract",
          id: e.id,
          ledger: e.ledger,
          ledgerClosedAt: new Date(e.closedAt * 1000).toISOString(),
          contractId: lifecycle.contract,
          txHash: "00".repeat(32),
          transactionIndex: 1,
          operationIndex: 0,
          inSuccessfulContractCall: true,
          topic: e.topic,
          value: e.value,
        }));
      reply({ events, cursor: headCursor, latestLedger: HEAD, oldestLedger: 1, latestLedgerCloseTime: "0", oldestLedgerCloseTime: "0" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const dir = tempDir(t);
  const cli = (...extra: string[]) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, [
        "--import",
        "tsx",
        fileURLToPath(new URL("../bin/reconcile.ts", import.meta.url)),
        ...["--contract", lifecycle.contract, "--rpc", `http://127.0.0.1:${(server.address() as AddressInfo).port}`],
        ...["--network", "test", "--journal", join(dir, "j.jsonl"), ...extra],
      ]);
      let out = "";
      let err = "";
      child.stdout.on("data", (c: Buffer) => (out += c.toString()));
      child.stderr.on("data", (c: Buffer) => (err += c.toString()));
      child.on("close", (code) => resolve({ code, out, err }));
    });

  const noStart = await cli();
  assert.equal(noStart.code, 2);
  assert.match(noStart.err, /--from-ledger/);

  const first = await cli("--from-ledger", "1");
  assert.equal(first.code, 0, first.err);
  assert.equal(first.out, renderReport(run(lifecycle)));

  const second = await cli("--json", join(dir, "out.json"));
  assert.equal(second.code, 0, second.err);
  assert.match(second.err, /^0 new record/);
  assert.equal(second.out, first.out);
  assert.equal(readFileSync(join(dir, "out.json"), "utf8"), toJson(run(lifecycle)));

  fixture = { ...lifecycle, checkpoint: load("unbooked_transfer").checkpoint };
  const drifted = await cli();
  assert.equal(drifted.code, 1);
  assert.match(drifted.out, /NOT RECONCILED/);
});
