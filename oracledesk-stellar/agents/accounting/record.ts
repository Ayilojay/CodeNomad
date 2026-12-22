/**
 * Decoding of the treasury's accounting trail (docs/treasury-accounting.md):
 * `AccountingRecord` events and the `accounting_checkpoint` view, from the raw
 * XDR the contract produced. Anything that does not have exactly the expected
 * shape throws; nothing is defaulted.
 */
import { scValToNative, xdr } from "@stellar/stellar-sdk";

/** Record layout this reconciler understands (`ACCOUNTING_VERSION`). */
export const RECORD_VERSION = 1;
export const RECORD_TOPIC = "accounting_record";

export const KINDS = [
  "genesis",
  "baseline",
  "deposit",
  "withdraw",
  "claim",
  "emergency_withdraw",
  "admin_withdraw",
  "seed",
  "buy",
  "sell",
  "redeem",
  "lp_claim",
  "redeem_batch",
  "lp_claim_batch",
  "lp_fee",
  "protocol_fee",
  "yield_supply",
  "yield_recall",
  "pnl",
  "migrate_out",
  "unattributed",
] as const;
export type Kind = (typeof KINDS)[number];

/** A contract event as delivered by RPC, kept as raw XDR (base64). */
export interface RawEvent {
  /** RPC event id: unique, and ordered the way the ledger applied events. */
  id: string;
  ledger: number;
  /** Ledger close time, unix seconds. */
  closedAt: number;
  topic: string[];
  value: string;
}

export const FIELDS = ["liquid", "yield_principal", "shares", "queue_reserved"] as const;
export type Field = (typeof FIELDS)[number];
export type Balances = Record<Field, bigint>;

export interface AccountingRecord {
  eventId: string;
  opId: bigint;
  kind: Kind;
  timestamp: bigint;
  ledger: number;
  party?: string;
  core?: string;
  legs: { marketId: bigint; amount: bigint }[];
  ticketId: bigint;
  delta: Balances;
  realizedPnl: bigint;
  booked: Balances;
}

export interface Checkpoint {
  ledger: number;
  timestamp: bigint;
  collateral: string;
  /** Newest record the contract has written; 0 when the trail is not open. */
  lastOpId: bigint;
  booked: Balances;
  realizedPnl: bigint;
  actual: Balances;
  yieldValue?: bigint;
}

export const FIELD_NAMES: Record<Field, string> = {
  liquid: "Liquid collateral",
  yield_principal: "Blend principal",
  shares: "Shares issued",
  queue_reserved: "Owed to queued withdrawals",
};

const SCALE = 10_000_000n;

/** Exact decimal of a 7-decimal integer amount; never rounded. */
export function units(v: bigint): string {
  const abs = v < 0n ? -v : v;
  const whole = (abs / SCALE).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${v < 0n ? "-" : ""}${whole}.${(abs % SCALE).toString().padStart(7, "0")}`;
}

export const zero = (): Balances => ({ liquid: 0n, yield_principal: 0n, shares: 0n, queue_reserved: 0n });
export const add = (a: Balances, b: Balances): Balances => mapFields((f) => a[f] + b[f]);
export const sub = (a: Balances, b: Balances): Balances => mapFields((f) => a[f] - b[f]);
export const equal = (a: Balances, b: Balances): boolean => FIELDS.every((f) => a[f] === b[f]);
function mapFields(f: (field: Field) => bigint): Balances {
  return Object.fromEntries(FIELDS.map((k) => [k, f(k)])) as Balances;
}

type Native = Record<string, unknown>;

export function decodeValue(base64: string): unknown {
  return scValToNative(xdr.ScVal.fromXDR(base64, "base64"));
}

function big(v: unknown, name: string): bigint {
  if (typeof v !== "bigint") throw new Error(`${name} is not a 64/128-bit integer`);
  return v;
}

function int(v: unknown, name: string): number {
  if (typeof v !== "number") throw new Error(`${name} is not a 32-bit integer`);
  return v;
}

function object(v: unknown, name: string): Native {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${name} is not a map`);
  return v as Native;
}

function balances(v: unknown, name: string): Balances {
  const o = object(v, name);
  return mapFields((f) => big(o[f], `${name}.${f}`));
}

function address(v: unknown, name: string): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v !== "string") throw new Error(`${name} is not an address`);
  return v;
}

export function decodeRecord(e: RawEvent): AccountingRecord {
  const [name, opId, kind, ...rest] = e.topic.map(decodeValue);
  if (name !== RECORD_TOPIC || rest.length > 0) throw new Error(`not an ${RECORD_TOPIC} event`);
  const data = object(decodeValue(e.value), "data");
  const version = int(data.version, "version");
  if (version !== RECORD_VERSION) throw new Error(`record version ${version} is not supported (expected ${RECORD_VERSION})`);
  if (!KINDS.includes(kind as Kind)) throw new Error(`unknown record kind ${String(kind)}`);
  if (!Array.isArray(data.legs)) throw new Error("legs is not a list");
  return {
    eventId: e.id,
    opId: big(opId, "op_id"),
    kind: kind as Kind,
    timestamp: big(data.timestamp, "timestamp"),
    ledger: int(data.ledger, "ledger"),
    party: address(data.party, "party"),
    core: address(data.core, "core"),
    legs: data.legs.map((leg: unknown) => {
      if (!Array.isArray(leg) || leg.length !== 2) throw new Error("leg is not a pair");
      return { marketId: big(leg[0], "leg market"), amount: big(leg[1], "leg amount") };
    }),
    ticketId: big(data.ticket_id, "ticket_id"),
    delta: balances(data.delta, "delta"),
    realizedPnl: big(data.realized_pnl, "realized_pnl"),
    booked: balances(data.booked, "booked"),
  };
}

export function decodeCheckpoint(base64: string): Checkpoint {
  const data = object(decodeValue(base64), "checkpoint");
  const state = object(data.state, "checkpoint.state");
  const lastOpId = big(state.last_op_id, "last_op_id");
  const version = int(state.version, "state.version");
  if (lastOpId > 0n && version !== RECORD_VERSION) {
    throw new Error(`checkpoint version ${version} is not supported (expected ${RECORD_VERSION})`);
  }
  const yieldValue = data.yield_value;
  const collateral = address(data.collateral, "collateral");
  if (!collateral) throw new Error("checkpoint has no collateral");
  return {
    ledger: int(data.ledger, "checkpoint.ledger"),
    timestamp: big(data.timestamp, "checkpoint.timestamp"),
    collateral,
    lastOpId,
    booked: balances(state.booked, "state.booked"),
    realizedPnl: big(state.realized_pnl, "state.realized_pnl"),
    actual: balances(data.actual, "actual"),
    yieldValue: yieldValue === null || yieldValue === undefined ? undefined : big(yieldValue, "yield_value"),
  };
}
