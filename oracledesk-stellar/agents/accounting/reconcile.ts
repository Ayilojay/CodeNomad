/**
 * Replays an accounting trail and compares it with the contract
 * (docs/treasury-accounting.md). Pure: the same events and checkpoint always
 * give the same result, in whatever order or multiplicity they were delivered.
 *
 * Totals are only ever sums of records that were observed. A missing,
 * duplicated or inconsistent record becomes a finding; it is never filled in,
 * netted out or corrected.
 */
import {
  add,
  decodeCheckpoint,
  decodeRecord,
  equal,
  FIELD_NAMES,
  FIELDS,
  sub,
  units,
  zero,
  type AccountingRecord,
  type Balances,
  type Checkpoint,
  type Kind,
  type RawEvent,
} from "./record.js";

/** Shares of the first mint that nobody owns (`VIRTUAL_SHARES`). */
export const DEAD_SHARES = 1_000n;

export type FindingCode =
  | "undecodable_record"
  | "conflicting_event"
  | "duplicate_record"
  | "conflicting_record"
  | "missing_records"
  | "out_of_order"
  | "wrong_ledger"
  | "misplaced_opening"
  | "broken_chain"
  | "leg_mismatch"
  | "head_mismatch"
  | "unbooked_balance"
  | "unexplained_outflow"
  | "unattributed_inflow"
  | "pnl_mismatch"
  | "pnl_unverifiable"
  | "negative_ownership"
  | "ticket_mismatch"
  | "yield_shortfall"
  | "yield_unreadable"
  | "trail_not_open";

export interface Finding {
  /** An error means the totals are not proven; a warning needs a look. */
  severity: "error" | "warning";
  code: FindingCode;
  message: string;
  opIds: bigint[];
}

export interface FlowTotal {
  kind: Kind;
  count: number;
  liquid: bigint;
}

export interface MarketTotal {
  core: string;
  marketId: bigint;
  /** Seeds and buys. */
  cost: bigint;
  /** Sells, redemptions and LP remainders, batched or not. */
  proceeds: bigint;
  /** Part of `proceeds` that arrived through batch calls. */
  batched: bigint;
  /** LP and protocol fees; not part of PnL. */
  fees: bigint;
  /** As recorded by the contract; undefined until realized. */
  realizedPnl?: bigint;
  migrated: boolean;
}

export interface Ticket {
  ticketId: bigint;
  owner?: string;
  remaining: bigint;
}

export interface Reconciliation {
  contract: string;
  reconciled: boolean;
  checkpoint: Checkpoint;
  /** Distinct records replayed, i.e. up to `checkpoint.lastOpId`. */
  replayed: number;
  /** Records newer than the checkpoint: left out of every total. */
  newer: number;
  opening?: "genesis" | "baseline";
  indexed: Balances;
  indexedPnl: bigint;
  /** Interest received from Blend beyond the principal it returned. */
  realizedYield: bigint;
  flows: FlowTotal[];
  markets: MarketTotal[];
  owners: { owner: string; shares: bigint }[];
  deadShares: bigint;
  /** Shares that existed at a baseline: the trail does not know the owners. */
  baselineShares: bigint;
  tickets: Ticket[];
  findings: Finding[];
}

const COST: Kind[] = ["seed", "buy"];
const PROCEEDS: Kind[] = ["sell", "redeem", "lp_claim", "redeem_batch", "lp_claim_batch"];
const BATCH: Kind[] = ["redeem_batch", "lp_claim_batch"];
const FEES: Kind[] = ["lp_fee", "protocol_fee"];

const show = (b: Balances): string =>
  FIELDS.filter((f) => b[f] !== 0n)
    .map((f) => `${FIELD_NAMES[f].toLowerCase()} ${units(b[f])}`)
    .join(", ") || "nothing";
const cmp = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);
const payload = (r: AccountingRecord): string =>
  JSON.stringify({ ...r, eventId: "" }, (_, v) => (typeof v === "bigint" ? v.toString() : v));

export function reconcile(contract: string, events: Iterable<RawEvent>, checkpointXdr: string): Reconciliation {
  const checkpoint = decodeCheckpoint(checkpointXdr);
  const findings: Finding[] = [];
  const report = (severity: Finding["severity"], code: FindingCode, opIds: bigint[], message: string) =>
    findings.push({ severity, code, opIds, message });

  // ----- 1. One record per operation id ------------------------------------
  const byEvent = new Map<string, RawEvent>();
  for (const e of events) {
    const seen = byEvent.get(e.id);
    if (!seen) byEvent.set(e.id, e);
    else if (JSON.stringify([seen.topic, seen.value, seen.ledger]) !== JSON.stringify([e.topic, e.value, e.ledger])) {
      report("error", "conflicting_event", [], `event ${e.id} was delivered with two different contents`);
    }
  }
  const byOp = new Map<bigint, AccountingRecord[]>();
  for (const e of [...byEvent.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    try {
      const r = decodeRecord(e);
      if (r.ledger !== e.ledger || r.timestamp !== BigInt(e.closedAt)) {
        report("error", "wrong_ledger", [r.opId], `op ${r.opId} says ledger ${r.ledger} at ${r.timestamp}, but was delivered in ledger ${e.ledger} at ${e.closedAt}`);
      }
      byOp.set(r.opId, [...(byOp.get(r.opId) ?? []), r]);
    } catch (err) {
      report("error", "undecodable_record", [], `event ${e.id} in ledger ${e.ledger}: ${(err as Error).message}`);
    }
  }

  const records: AccountingRecord[] = [];
  let newer = 0;
  for (const [opId, copies] of [...byOp].sort(([a], [b]) => cmp(a, b))) {
    if (opId > checkpoint.lastOpId) {
      newer++;
      continue;
    }
    const ids = copies.map((c) => c.eventId).join(", ");
    if (new Set(copies.map(payload)).size > 1) {
      report("error", "conflicting_record", [opId], `op ${opId} was recorded with different contents (events ${ids}); left out of the totals`);
      continue;
    }
    if (copies.length > 1) {
      report("error", "duplicate_record", [opId], `op ${opId} was recorded ${copies.length} times (events ${ids}); counted once`);
    }
    records.push(copies[0]);
  }

  // ----- 2. Replay ---------------------------------------------------------
  let indexed = zero();
  let indexedPnl = 0n;
  let realizedYield = 0n;
  let complete = true;
  let opening: Reconciliation["opening"];
  let deadShares = 0n;
  let baselineShares = 0n;
  let baselineReserved = 0n;
  const flows = new Map<Kind, FlowTotal>();
  const markets = new Map<string, MarketTotal & { fromStart: boolean }>();
  const owners = new Map<string, bigint>();
  const tickets = new Map<bigint, Ticket>();

  const gap = (from: bigint, to: bigint, before: Balances | undefined, after: Balances | undefined) => {
    complete = false;
    const ids = from === to ? `op ${from} is` : `ops ${from} to ${to} are`;
    const net = before && after ? ` The surrounding records put their net effect at: ${show(sub(after, before))}.` : "";
    report("error", "missing_records", from === to ? [from] : [from, to], `${ids} missing.${net} Nothing was added to the totals for this.`);
  };

  let previous: AccountingRecord | undefined;
  for (const r of records) {
    const expectedId = (previous?.opId ?? 0n) + 1n;
    if (r.opId !== expectedId) {
      gap(expectedId, r.opId - 1n, previous ? previous.booked : zero(), sub(r.booked, r.delta));
    } else {
      const before = previous?.booked ?? zero();
      if (!equal(add(before, r.delta), r.booked)) {
        report("error", "broken_chain", [r.opId], `op ${r.opId} (${r.kind}) moves the totals by ${show(r.delta)}, but the contract booked ${show(sub(r.booked, before))}`);
      }
    }
    if (previous && r.eventId < previous.eventId) {
      report("error", "out_of_order", [previous.opId, r.opId], `op ${r.opId} was applied to the ledger before op ${previous.opId}`);
    }
    const isOpening = r.kind === "genesis" || r.kind === "baseline";
    if (isOpening !== (r.opId === 1n)) {
      report("error", "misplaced_opening", [r.opId], `op ${r.opId} is a ${r.kind} record; the trail must open with op 1 and only there`);
    }
    if (r.opId === 1n && isOpening) opening = r.kind as "genesis" | "baseline";

    const sharesBefore = indexed.shares;
    indexed = add(indexed, r.delta);
    indexedPnl += r.realizedPnl;
    const flow = flows.get(r.kind) ?? { kind: r.kind, count: 0, liquid: 0n };
    flow.count++;
    flow.liquid += r.delta.liquid;
    flows.set(r.kind, flow);

    if (r.legs.length > 0) {
      const sum = r.legs.reduce((t, l) => t + l.amount, 0n);
      const expected = r.kind === "pnl" ? r.realizedPnl : r.delta.liquid;
      if (sum !== expected) {
        report("error", "leg_mismatch", [r.opId], `op ${r.opId} (${r.kind}) splits ${units(sum)} over its markets, but moved ${units(expected)}`);
      }
    }
    for (const leg of r.legs) {
      const core = r.core ?? "(no market-core)";
      const key = `${core}/${leg.marketId}`;
      let m = markets.get(key);
      if (!m) {
        // Complete history: the trail covers the treasury's whole life, or
        // the treasury created this market while the trail was running.
        const fromStart = opening === "genesis" || r.kind === "seed";
        m = { core, marketId: leg.marketId, cost: 0n, proceeds: 0n, batched: 0n, fees: 0n, migrated: false, fromStart };
        markets.set(key, m);
      }
      if (COST.includes(r.kind)) m.cost -= leg.amount;
      if (PROCEEDS.includes(r.kind)) m.proceeds += leg.amount;
      if (BATCH.includes(r.kind)) m.batched += leg.amount;
      if (FEES.includes(r.kind)) m.fees += leg.amount;
      if (r.kind === "migrate_out") m.migrated = true;
      if (r.kind === "pnl") {
        m.realizedPnl = (m.realizedPnl ?? 0n) + leg.amount;
        const cash = m.proceeds - m.cost;
        if (cash !== leg.amount) {
          const known = m.fromStart && complete;
          const batch =
            m.batched !== 0n && cash - m.batched === leg.amount
              ? ` The difference is exactly the ${units(m.batched)} received through batch calls, which the contract does not count as proceeds.`
              : "";
          report(
            known ? "error" : "warning",
            known ? "pnl_mismatch" : "pnl_unverifiable",
            [r.opId],
            `op ${r.opId} realizes ${units(leg.amount)} in market ${leg.marketId}, but its recorded cash flows give ${units(cash)}` +
              (known ? `.${batch}` : "; the trail does not cover everything that happened in this market."),
          );
        }
      }
    }

    switch (r.kind) {
      case "baseline":
        baselineShares += r.delta.shares;
        baselineReserved += r.delta.queue_reserved;
        break;
      case "genesis":
      case "deposit": {
        const dead = sharesBefore === 0n && r.delta.shares > 0n ? DEAD_SHARES : 0n;
        // With records missing, a zero supply here proves nothing.
        if (complete) deadShares += dead;
        credit(owners, r.party, r.delta.shares - (complete ? dead : 0n));
        break;
      }
      case "withdraw":
      case "emergency_withdraw":
        credit(owners, r.party, r.delta.shares);
        break;
      case "yield_recall": {
        const income = r.delta.liquid + r.delta.yield_principal;
        realizedYield += income;
        if (income < 0n) {
          report("warning", "yield_shortfall", [r.opId], `op ${r.opId}: Blend returned ${units(-income)} less than the principal it was asked for`);
        }
        break;
      }
      case "unattributed":
        if (FIELDS.some((f) => r.delta[f] < 0n)) {
          report("error", "unexplained_outflow", [r.opId], `op ${r.opId}: balances changed without an operation of the treasury: ${show(r.delta)}`);
        } else {
          report("warning", "unattributed_inflow", [r.opId], `op ${r.opId}: ${show(r.delta)} arrived without a treasury operation (a direct transfer, or someone calling market-core's sweep_fees)`);
        }
        break;
    }

    if (r.ticketId !== 0n) {
      const t = tickets.get(r.ticketId) ?? { ticketId: r.ticketId, owner: r.party, remaining: 0n };
      t.remaining += r.delta.queue_reserved;
      tickets.set(r.ticketId, t);
    }
    previous = r;
  }
  const lastSeen = previous?.opId ?? 0n;
  if (lastSeen < checkpoint.lastOpId) gap(lastSeen + 1n, checkpoint.lastOpId, previous?.booked ?? zero(), checkpoint.booked);

  // ----- 3. Against the contract -------------------------------------------
  if (checkpoint.lastOpId === 0n) {
    report("error", "trail_not_open", [], "the treasury has not written a record yet; an upgraded treasury opens its trail with its first operation");
  } else {
    if (!equal(indexed, checkpoint.booked) || indexedPnl !== checkpoint.realizedPnl) {
      report("error", "head_mismatch", [], `indexed minus booked by the contract: ${show(sub(indexed, checkpoint.booked))}, realized PnL ${units(indexedPnl - checkpoint.realizedPnl)}`);
    }
    if (!equal(checkpoint.booked, checkpoint.actual)) {
      report("error", "unbooked_balance", [], `actual balances differ from the booked ones by: ${show(sub(checkpoint.actual, checkpoint.booked))}; the next treasury operation records this as "unattributed"`);
    }
  }
  if (checkpoint.yieldValue === undefined) {
    if (checkpoint.actual.yield_principal !== 0n) {
      report("warning", "yield_unreadable", [], `${units(checkpoint.actual.yield_principal)} is supplied to Blend, but its current value could not be read`);
    }
  } else if (checkpoint.yieldValue < checkpoint.actual.yield_principal) {
    report("warning", "yield_shortfall", [], `Blend reports ${units(checkpoint.yieldValue)} for a principal of ${units(checkpoint.actual.yield_principal)}`);
  }

  // Burns by, or payments to, holders from before a baseline show up as
  // negative numbers; that is only an error when the trail knows everything.
  for (const [owner, shares] of owners) {
    if (shares >= 0n) continue;
    if (opening === "baseline") {
      baselineShares += shares;
      owners.set(owner, 0n);
    } else if (complete) {
      report("error", "negative_ownership", [], `${owner} burned ${units(-shares)} more shares than it was given`);
    }
  }
  for (const t of tickets.values()) {
    if (t.remaining >= 0n) continue;
    if (opening === "baseline") {
      baselineReserved += t.remaining;
      t.remaining = 0n;
    } else if (complete) {
      report("error", "ticket_mismatch", [], `ticket ${t.ticketId} was paid ${units(-t.remaining)} more than it was owed`);
    }
  }
  if (baselineShares < 0n || baselineReserved < 0n) {
    report("error", "negative_ownership", [], "more was burned or paid out than the baseline and later deposits explain");
  }
  const openTickets = [...tickets.values()].filter((t) => t.remaining !== 0n);
  if (baselineReserved > 0n) openTickets.unshift({ ticketId: 0n, remaining: baselineReserved });

  return {
    contract,
    reconciled: !findings.some((f) => f.severity === "error"),
    checkpoint,
    replayed: records.length,
    newer,
    opening,
    indexed,
    indexedPnl,
    realizedYield,
    flows: [...flows.values()],
    markets: [...markets.values()]
      .map(({ fromStart: _, ...m }) => m)
      .sort((a, b) => (a.core === b.core ? cmp(a.marketId, b.marketId) : a.core < b.core ? -1 : 1)),
    owners: [...owners]
      .filter(([, shares]) => shares !== 0n)
      .map(([owner, shares]) => ({ owner, shares }))
      .sort((a, b) => cmp(b.shares, a.shares) || (a.owner < b.owner ? -1 : 1)),
    deadShares,
    baselineShares,
    tickets: openTickets,
    findings,
  };
}

function credit(owners: Map<string, bigint>, owner: string | undefined, shares: bigint): void {
  const key = owner ?? "(not recorded)";
  owners.set(key, (owners.get(key) ?? 0n) + shares);
}
