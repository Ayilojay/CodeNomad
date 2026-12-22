/**
 * Test support for core/events (#105): real XDR events encoded from the
 * binding specs, and a fake `getEvents` RPC with a retention window, cursor
 * pagination and failed-call flags, shaped like the SDK's parsed responses.
 */
import { Contract, StrKey, xdr, type contract, type rpc } from "@stellar/stellar-sdk";
import { EventDecoder, type ContractName } from "./decode.js";
import type { EventsRpc } from "./subscriber.js";

export const IDS: Record<ContractName, string> = {
  market_core: StrKey.encodeContract(Buffer.alloc(32, 1)),
  resolver: StrKey.encodeContract(Buffer.alloc(32, 2)),
  treasury: StrKey.encodeContract(Buffer.alloc(32, 3)),
  reasoning_registry: StrKey.encodeContract(Buffer.alloc(32, 4)),
};

export const TRADER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 5));

let decoder: Promise<EventDecoder> | undefined;
export function testDecoder(): Promise<EventDecoder> {
  decoder ??= EventDecoder.fromBindings(IDS);
  return decoder;
}

/** Topics and data for spec event `name`, encoded exactly as the contract would. */
export function encodeEvent(spec: contract.Spec, name: string, values: Record<string, unknown>): { topic: xdr.ScVal[]; value: xdr.ScVal } {
  const event = spec.findEvent(name);
  if (!event) throw new Error(`no event ${name} in spec`);
  const topicParam = (p: xdr.ScSpecEventParamV0) => p.location().value === xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationTopicList().value;
  const topic = [
    ...event.prefixTopics().map((t) => xdr.ScVal.scvSymbol(t.toString())),
    ...event.params().filter(topicParam).map((p) => spec.nativeToScVal(values[p.name().toString()], p.type())),
  ];
  const data = event.params().filter((p) => !topicParam(p));
  const format = event.dataFormat().value;
  let value: xdr.ScVal;
  if (format === xdr.ScSpecEventDataFormat.scSpecEventDataFormatMap().value) {
    value = xdr.ScVal.scvMap(
      data
        .map((p) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(p.name().toString()), val: spec.nativeToScVal(values[p.name().toString()], p.type()) }))
        .sort((a, b) => a.key().sym().toString().localeCompare(b.key().sym().toString())),
    );
  } else if (format === xdr.ScSpecEventDataFormat.scSpecEventDataFormatVec().value) {
    value = xdr.ScVal.scvVec(data.map((p) => spec.nativeToScVal(values[p.name().toString()], p.type())));
  } else {
    value = data[0] ? spec.nativeToScVal(values[data[0].name().toString()], data[0].type()) : xdr.ScVal.scvVoid();
  }
  return { topic, value };
}

export interface StoredEvent {
  contract: ContractName;
  name?: string;
  values?: Record<string, unknown>;
  ledger: number;
  successful?: boolean;
  /** Raw topics/data, for events that should not decode. */
  raw?: { topic: xdr.ScVal[]; value: xdr.ScVal };
}

const CLOSE_TIME_0 = 1_700_000_000;

/** In-memory getEvents with RPC semantics: ids order events, cursors resume after an id. */
export class FakeEventsRpc implements EventsRpc {
  latest = 1_000;
  oldest = 1;
  readonly requests: rpc.Server.GetEventsRequest[] = [];
  private readonly events: (rpc.Api.EventResponse & { contractRaw: string })[] = [];
  private perLedger = new Map<number, number>();

  /**
   * Chaos knobs (#65): ambiguous transaction outcomes. When set, the next
   * `getEvents` call throws (read partition) or the response is withheld
   * (delayed finality) without advancing the cursor, so retries must be
   * idempotent and must not re-execute economic actions.
   */
  failNextReads = 0;
  delayNextReads = 0;
  /** When true, `getLatestLedger` reports a lagging sequence (delayed finality). */
  lagLatestBy = 0;

  constructor(private readonly specs: Record<ContractName, contract.Spec>) {}

  static async create(): Promise<FakeEventsRpc> {
    const d = await testDecoder();
    const specs = Object.fromEntries((Object.keys(IDS) as ContractName[]).map((n) => [n, d.spec(n)])) as Record<ContractName, contract.Spec>;
    return new FakeEventsRpc(specs);
  }

  spec(name: ContractName): contract.Spec {
    return this.specs[name];
  }

  /** Appends an event; returns its id. */
  emit(e: StoredEvent): string {
    const index = this.perLedger.get(e.ledger) ?? 0;
    this.perLedger.set(e.ledger, index + 1);
    const { topic, value } = e.raw ?? encodeEvent(this.specs[e.contract], e.name!, e.values ?? {});
    const id = `${String(e.ledger).padStart(19, "0")}-${String(index).padStart(10, "0")}`;
    this.events.push({
      id,
      type: "contract",
      ledger: e.ledger,
      ledgerClosedAt: new Date((CLOSE_TIME_0 + e.ledger * 5) * 1000).toISOString(),
      transactionIndex: index,
      operationIndex: 0,
      inSuccessfulContractCall: e.successful ?? true,
      txHash: Buffer.alloc(32, e.ledger % 256).toString("hex"),
      contractId: new Contract(IDS[e.contract]),
      contractRaw: IDS[e.contract],
      topic,
      value,
    });
    this.events.sort((a, b) => (a.id < b.id ? -1 : 1));
    this.latest = Math.max(this.latest, e.ledger);
    return id;
  }

  /** Re-emits an existing event id (duplicate delivery) without advancing state. */
  duplicate(id: string): void {
    const e = this.events.find((x) => x.id === id);
    if (!e) throw new Error(`no event ${id}`);
    this.events.push({ ...e });
    this.events.sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  async getLatestLedger(): Promise<{ sequence: number }> {
    return { sequence: Math.max(this.oldest, this.latest - this.lagLatestBy) };
  }

  async getEvents(request: rpc.Server.GetEventsRequest): Promise<rpc.Api.GetEventsResponse> {
    this.requests.push(request);
    if (this.failNextReads > 0) {
      this.failNextReads -= 1;
      throw { code: -32000, message: "chaos: read partition" };
    }
    if (this.delayNextReads > 0) {
      this.delayNextReads -= 1;
      throw { code: -32001, message: "chaos: delayed finality" };
    }
    const r = request as { cursor?: string; startLedger?: number; limit?: number; filters: rpc.Api.EventFilter[] };
    if (r.startLedger !== undefined && (r.startLedger < this.oldest || r.startLedger > this.latest + 1)) {
      throw { code: -32600, message: `startLedger must be between the oldest ledger: ${this.oldest} and the latest ledger: ${this.latest}` };
    }
    const ids = new Set(r.filters.flatMap((f) => f.contractIds ?? []));
    const after = (e: { id: string; ledger: number }) => (r.cursor ? e.id > r.cursor : e.ledger >= r.startLedger!);
    const matched = this.events.filter((e) => e.ledger >= this.oldest && after(e) && (ids.size === 0 || ids.has(e.contractRaw)));
    const page = matched.slice(0, r.limit ?? 100);
    const cursor = page.length > 0 ? page.at(-1)!.id : `${String(this.latest).padStart(19, "0")}-9999999999`;
    return {
      latestLedger: this.latest,
      oldestLedger: this.oldest,
      latestLedgerCloseTime: String(CLOSE_TIME_0 + this.latest * 5),
      oldestLedgerCloseTime: String(CLOSE_TIME_0 + this.oldest * 5),
      cursor,
      events: page.map(({ contractRaw: _c, ...e }) => e),
    };
  }
}

export function trade(market: bigint, collateral: bigint, ledger: number, extra: Partial<StoredEvent> = {}): StoredEvent {
  return {
    contract: "market_core",
    name: "Trade",
    ledger,
    values: {
      market_id: market,
      trader: TRADER,
      outcome: { tag: "Yes", values: undefined },
      is_buy: true,
      collateral,
      shares: collateral * 2n,
      fee: collateral / 100n,
      reserve_yes: 1_000n,
      reserve_no: 2_000n,
    },
    ...extra,
  };
}

/**
 * Deterministic clock fixture (#357): lets chaos tests advance time without
 * sleeping, so delayed finality and retry backoff are reproducible.
 */
export class FakeClock {
  private nowMs: number;
  constructor(startMs = CLOSE_TIME_0 * 1000) {
    this.nowMs = startMs;
  }
  now(): number {
    return this.nowMs;
  }
  advance(ms: number): number {
    this.nowMs += ms;
    return this.nowMs;
  }
  /** Advances by one ledger close interval (5s), matching FakeEventsRpc. */
  advanceLedger(ledgers = 1): number {
    return this.advance(ledgers * 5_000);
  }
}

/**
 * Ambiguous submit outcome (#357): a submit adapter that can be told to
 * return an uncertain result (timeout / lost response) so tests can assert
 * that persisted intents are reconciled on restart and never blindly
 * re-submitted, and that retries cannot duplicate economic actions.
 */
export type SubmitOutcome =
  | { status: "accepted"; txHash: string }
  | { status: "rejected"; reason: string }
  | { status: "ambiguous"; reason: string };

export interface SubmitAdapter {
  submit(intentId: string, payload: unknown): Promise<SubmitOutcome>;
}

export class FakeSubmitAdapter implements SubmitAdapter {
  readonly calls: { intentId: string; payload: unknown }[] = [];
  /** Number of upcoming submits that resolve as ambiguous (lost response). */
  ambiguousNextSubmits = 0;
  /** Number of upcoming submits that fail with a transient RPC error. */
  failNextSubmits = 0;
  private seq = 0;

  async submit(intentId: string, payload: unknown): Promise<SubmitOutcome> {
    this.calls.push({ intentId, payload });
    if (this.failNextSubmits > 0) {
      this.failNextSubmits -= 1;
      throw { code: -32000, message: "chaos: submit partition" };
    }
    if (this.ambiguousNextSubmits > 0) {
      this.ambiguousNextSubmits -= 1;
      return { status: "ambiguous", reason: "chaos: lost submit response" };
    }
    this.seq += 1;
    return { status: "accepted", txHash: Buffer.alloc(32, this.seq % 256).toString("hex") };
  }
}

/**
 * Versioned fixtures (#93): deterministic raw XDR events for every supported
 * interface version, plus unknown-variant events that must retain raw XDR.
 *
 * Each fixture is a `StoredEvent` with `raw` topics/data so tests exercise the
 * decoder against byte-exact payloads rather than re-encoding through the
 * current spec. `interfaceVersion` documents which contract interface the
 * fixture was captured from; `known` is false for variants the decoder must
 * pass through undecoded (raw XDR retained, n

/* … truncated 2368 chars — edit only what you need near the top … */
