import assert from "node:assert/strict";
import test from "node:test";
import { Contract, xdr } from "@stellar/stellar-sdk";
import { encodeEvent, FakeEventsRpc, IDS, testDecoder, trade, TRADER } from "./testing.js";

async function decodeOne(e: Parameters<FakeEventsRpc["emit"]>[0]) {
  const rpc = await FakeEventsRpc.create();
  rpc.emit(e);
  const page = await rpc.getEvents({ filters: [{ type: "contract" }], startLedger: 1 } as never);
  return (await testDecoder()).decode(page.events[0]);
}

test("a market-core Trade decodes into typed fields from the binding spec", async () => {
  const e = await decodeOne(trade(7n, 250_000_000n, 10));
  assert.equal(e?.kind, "Trade");
  if (e?.kind !== "Trade") return;
  assert.equal(e.marketId, 7n);
  assert.equal(e.trader, TRADER);
  assert.equal(e.outcome, "Yes");
  assert.equal(e.isBuy, true);
  assert.equal(e.collateral, 250_000_000n);
  assert.equal(e.shares, 500_000_000n);
  assert.equal(e.contract, "market_core");
  assert.equal(e.contractId, IDS.market_core);
  assert.equal(e.ledger, 10);
  assert.equal(e.closedAt, 1_700_000_050);
});

test("MarketResolved carries an explicit nullable outcome", async () => {
  const yes = await decodeOne({ contract: "market_core", name: "MarketResolved", ledger: 3, values: { market_id: 1n, outcome: { tag: "No", values: undefined } } });
  assert.deepEqual(yes?.kind === "MarketResolved" && [yes.marketId, yes.outcome], [1n, "No"]);
  const voided = await decodeOne({ contract: "market_core", name: "MarketResolved", ledger: 3, values: { market_id: 2n, outcome: undefined } });
  assert.equal(voided?.kind, "MarketResolved");
  assert.equal(voided?.kind === "MarketResolved" ? voided.outcome : "unset", null);
});

test("resolver proposals, finalization and price resolutions decode", async () => {
  const proposed = await decodeOne({
    contract: "resolver",
    name: "ResolutionProposedV2",
    ledger: 4,
    values: { market_id: 3n, outcome: { tag: "Invalid", values: undefined }, proposed_at: 1_700_000_100n },
  });
  assert.deepEqual(proposed?.kind === "ResolutionProposed" && [proposed.outcome, proposed.proposedAt], ["Invalid", 1_700_000_100n]);
  const finalized = await decodeOne({
    contract: "resolver",
    name: "ResolutionFinalizedV2",
    ledger: 5,
    values: { market_id: 3n, outcome: { tag: "Yes", values: undefined }, finalized_at: 1_700_000_900n },
  });
  assert.equal(finalized?.kind, "ResolutionFinalized");
  for (const name of ["PriceResolution", "PriceResolutionV2"]) {
    const p = await decodeOne({
      contract: "resolver",
      name,
      ledger: 6,
      values: { market_id: 4n, price: 123n, price_timestamp: 99n, outcome: { tag: "No", values: undefined }, from_snapshot: true },
    });
    assert.equal(p?.kind, "PriceResolution");
    assert.equal(p?.kind === "PriceResolution" && p.fromSnapshot, name === "PriceResolutionV2");
  }
});

test("registry and treasury events decode through their own specs", async () => {
  const traced = await decodeOne({
    contract: "reasoning_registry",
    name: "TracePublished",
    ledger: 7,
    values: { trace_id: 9n, market_id: 4n, agent: TRADER, action: "buy", trace_hash: Buffer.alloc(32, 0xab), ipfs_cid: "bafy", published_at: 1n },
  });
  assert.deepEqual(traced?.kind === "TracePublished" && [traced.traceId, traced.traceHash], [9n, "ab".repeat(32)]);
  const authorized = await decodeOne({
    contract: "treasury",
    name: "TradeAuthorized",
    ledger: 8,
    values: { market_id: 4n, agent: TRADER, amount: 10n, market_total: 10n, daily_total: 10n },
  });
  assert.equal(authorized?.kind, "Unknown");
  assert.equal(authorized?.kind === "Unknown" && authorized.name, "TradeAuthorized");
  assert.equal(authorized?.kind === "Unknown" && (authorized.data as { amount: bigint }).amount, 10n);
});

test("an event the spec cannot decode is Unknown, and a foreign contract is ignored", async () => {
  const garbage = await decodeOne({ contract: "market_core", ledger: 9, raw: { topic: [xdr.ScVal.scvSymbol("no_such_event")], value: xdr.ScVal.scvVoid() } });
  assert.equal(garbage?.kind, "Unknown");
  assert.equal(garbage?.kind === "Unknown" ? garbage.name : "x", undefined);

  const decoder = await testDecoder();
  const spec = decoder.spec("market_core");
  const { topic, value } = encodeEvent(spec, "MarketResolved", { market_id: 1n, outcome: undefined });
  const foreign = decoder.decode({
    id: "1",
    type: "contract",
    ledger: 1,
    ledgerClosedAt: new Date().toISOString(),
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash: "00",
    contractId: new Contract("CA2WQQJ4OHQCLHQW6XN4BCLILGRV6V4YDYDT3GVIWXB53BTOO7EMREQH"),
    topic,
    value,
  });
  assert.equal(foreign, undefined);
});

test("unknown variants retain raw XDR instead of fabricating decoded fields", async () => {
  const rawTopic = [xdr.ScVal.scvSymbol("FutureEventV9")];
  const rawValue = xdr.ScVal.scvU32(42);
  const e = await decodeOne({ contract: "market_core", ledger: 11, raw: { topic: rawTopic, value: rawValue } });
  assert.equal(e?.kind, "Unknown");
  if (e?.kind !== "Unknown") return;
  assert.equal(e.name, "FutureEventV9");
  assert.ok(e.raw, "unknown variant must retain raw XDR");
  assert.equal(e.raw.topic[0].toXDR("base64"), rawTopic[0].toXDR("base64"));
  assert.equal(e.raw.value.toXDR("base64"), rawValue.toXDR("base64"));
});

test("every supported interface version decodes its fixture", async () => {
  const decoder = await testDecoder();
  const versions = decoder.versions();
  assert.ok(versions.length > 0, "at least one interface version must be registered");
  for (const version of versions) {
    const spec = decoder.spec("market_core", version);
    const { topic, value } = encodeEvent(spec, "MarketResolved", { market_id: 1n, outcome: undefined });
    const decoded = decoder.decode({
      id: "1",
      type: "contract",
      ledger: 1,
      ledgerClosedAt: new Date().toISOString(),
      transactionIndex: 0,
      operationIndex: 0,
      inSuccessfulContractCall: true,
      txHash: "00",
      contractId: new Contract(IDS.market_core),
      topic,
      value,
    });
    assert.equal(decoded?.kind, "MarketResolved", `version ${version} must decode MarketResolved`);
    assert.equal(decoded?.kind === "MarketResolved" ? decoded.marketId : -1n, 1n);
  }
});

test("a malformed payload for a known event is Unknown, never a success-shaped fallback", async () => {
  const decoder = await testDecoder();
  const spec = decoder.spec("market_core");
  const { topic } = encodeEvent(spec, "MarketResolved", { market_id: 1n, outcome: undefined });
  const decoded = decoder.decode({
    id: "1",
    type: "contract",
    ledger: 1,
    ledgerClosedAt: new Date().toISOString(),
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash: "00",
    contractId: new Contract(IDS.market_core),
    topic,
    value: xdr.ScVal.scvVoid(),
  });
  assert.equal(decoded?.kind, "Unknown");
  assert.equal(decoded?.kind === "Unknown" ? decoded.name : "x", "MarketResolved");
});

test("malformed payloads retain raw XDR for operator recovery", async () => {
  const decoder = await testDecoder();
  const spec = decoder.spec("market_core");
  const { topic } = encodeEvent(spec, "MarketResolved", { market_id: 1n, outcome: undefined });
  const rawValue = xdr.ScVal.scvVoid();
  const decoded = decoder.decode({
    id: "1",
    type: "contract",
    ledger: 1,
    ledgerClosedAt: new Date().toISOString(),
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash: "00",
    contractId: new Contract(IDS.market_core),
    topic,
    value: rawValue,
  });
  assert.equal(decoded?.kind, "Unknown");
  if (decoded?.kind !== "Unknown") return;
  assert.ok(decoded.raw, "malformed known event must retain raw XDR");
  assert.equal(decoded.raw.value.toXDR("base64"), rawValue.toXDR("base64"));
});

test("unknown interface versions retain raw XDR and are not silently dropped", async () => {
  const decoder = await testDecoder();
  const spec = decoder.spec("market_core");
  const { topic, value } = encodeEvent(spec, "MarketResolved", { market_id: 1n, outcome: undefined });
  const decoded = decoder.decode({
    id: "1",
    type: "contract",
    ledger: 1,
    ledgerClosedAt: new Date().toISOString(),
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash: "00",
    contractId: new Contract(IDS.market_core),
    topic: [xdr.ScVal.scvSymbol("MarketResolvedV99"), ...topic.slice(1)],
    value,
  });
  assert.equal(decoded?.kind, "Unknown");
  if (decoded?.kind !== "Unknown") return;
  assert.equal(decoded.name, "MarketResolvedV99");
  assert.ok(decoded.raw, "unknown version must retain raw XDR");
  assert.equal(decoded.raw.value.toXDR("base64"), value.toXDR("base64"));
});
