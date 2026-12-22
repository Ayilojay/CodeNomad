/** Operator-readable Markdown report of a reconciliation. Deterministic: no clock, no run details. */
import type { Reconciliation } from "./reconcile.js";
import { FIELD_NAMES, units, type Field } from "./record.js";

const signed = (v: bigint): string => (v > 0n ? `+${units(v)}` : units(v));
const date = (seconds: bigint): string => new Date(Number(seconds) * 1000).toISOString().replace(".000Z", "Z");
const short = (address: string): string => (address.length > 20 ? `${address.slice(0, 6)}…${address.slice(-6)}` : address);

function table(head: string[], rows: string[][], left = 1): string[] {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(head), line(head.map((_, i) => (i < left ? "---" : "---:"))), ...rows.map(line)];
}

const RULES = [
  "Amounts are exact integers of 0.0000001 collateral (or share) units. This report rounds nothing.",
  "Shares minted by a deposit, and collateral paid for burned shares, are rounded down by the contract. The remainder stays in the treasury and belongs to the remaining shareholders.",
  "The first mint creates 1,000 share units (0.0001000) that nobody owns. They count in the shares issued.",
  "Shares belong to the depositor. Funds present when the treasury was constructed are minted to the admin. Shares cannot be transferred.",
  "Collateral owed to queued withdrawals is still inside liquid collateral but belongs to the ticket owners, who no longer hold shares for it.",
  "Admin withdrawals burn no shares: they reduce what every shareholder owns.",
  "A Blend recall reduces the principal first. Anything received beyond the principal is realized yield.",
  "Realized PnL is sells, redemptions and LP remainders minus seeds and buys, booked once when a market is fully settled. LP and protocol fees are income of all shareholders and are not part of PnL.",
  "Collateral nobody's operation explains is listed as unattributed. It raises the value of every share and is never assigned to a person or market.",
  "Totals contain observed records only. Missing, duplicate or conflicting records are listed as findings and never estimated.",
];

export function renderReport(r: Reconciliation): string {
  const cp = r.checkpoint;
  const errors = r.findings.filter((f) => f.severity === "error");
  const warnings = r.findings.filter((f) => f.severity === "warning");
  const out: string[] = [
    "# Treasury reconciliation",
    "",
    r.reconciled
      ? `**RECONCILED.** ${r.replayed} records add up exactly to the balances the contract held at ledger ${cp.ledger}.`
      : `**NOT RECONCILED.** ${errors.length} error(s) below; do not rely on the totals until they are explained.`,
    ...(warnings.length > 0 ? ["", `${warnings.length} warning(s) need a look.`] : []),
    "",
    `- Treasury: \`${r.contract}\``,
    `- Collateral: \`${cp.collateral}\``,
    `- Checkpoint: ledger ${cp.ledger}, ${date(cp.timestamp)}, last operation ${cp.lastOpId}`,
    `- Trail starts with: ${r.opening === "genesis" ? "the treasury's creation" : r.opening === "baseline" ? "a baseline (the treasury was upgraded; earlier history is not covered)" : "unknown"}`,
    ...(r.newer > 0 ? [`- Not included: ${r.newer} record(s) newer than the checkpoint`] : []),
    "",
    "## Findings",
    "",
    ...(r.findings.length === 0 ? ["None."] : [...errors, ...warnings].map((f) => `- **${f.severity}** \`${f.code}\`: ${f.message}`)),
    "",
    "## Totals",
    "",
    "Indexed is the sum of the records, booked is what the contract wrote down, actual is what it really holds.",
    "",
    ...table(
      ["", "Indexed", "Booked", "Actual", "Actual − indexed"],
      [
        ...(Object.keys(FIELD_NAMES) as Field[]).map((f) => [
          FIELD_NAMES[f],
          units(r.indexed[f]),
          units(cp.booked[f]),
          units(cp.actual[f]),
          signed(cp.actual[f] - r.indexed[f]),
        ]),
        ["Realized PnL", units(r.indexedPnl), units(cp.realizedPnl), "—", "—"],
      ],
    ),
    "",
    "## Capital now",
    "",
    ...table(
      ["", "Amount"],
      [
        ["Liquid, free to use", units(cp.actual.liquid - cp.actual.queue_reserved)],
        ["Liquid, owed to queued withdrawals", units(cp.actual.queue_reserved)],
        ["Blend, principal", units(cp.actual.yield_principal)],
        [
          "Blend, unrealized yield",
          cp.yieldValue !== undefined ? signed(cp.yieldValue - cp.actual.yield_principal) : cp.actual.yield_principal === 0n ? "—" : "could not be read",
        ],
        ["Blend, realized yield so far", signed(r.realizedYield)],
      ],
    ),
    "",
    "Open market positions are not collateral held by the treasury and are not valued here; see `nav`.",
    "",
    "## Movements",
    "",
    ...table(
      ["Operation", "Records", "Liquid collateral"],
      r.flows.map((f) => [`\`${f.kind}\``, String(f.count), signed(f.liquid)]),
    ),
    "",
    "## Markets",
    "",
    ...(r.markets.length === 0
      ? ["None."]
      : table(
          ["Market-core", "Market", "Paid in", "Received", "Fees", "Realized PnL"],
          r.markets.map((m) => [
            `\`${short(m.core)}\``,
            String(m.marketId),
            units(m.cost),
            units(m.proceeds),
            units(m.fees),
            m.realizedPnl !== undefined ? signed(m.realizedPnl) : m.migrated ? "moved to successor" : "not realized",
          ]),
        )),
    "",
    "## Ownership",
    "",
    ...table(
      ["Share owner", "Shares"],
      [
        ...r.owners.map((o) => [`\`${o.owner}\``, units(o.shares)]),
        ...(r.baselineShares !== 0n ? [["Held before the baseline (owners not recorded)", units(r.baselineShares)]] : []),
        ...(r.deadShares !== 0n ? [["Nobody (first mint)", units(r.deadShares)]] : []),
      ],
    ),
    "",
    ...(r.tickets.length === 0
      ? ["No withdrawals are queued."]
      : table(
          ["Queued withdrawal", "Owner", "Still owed"],
          r.tickets.map((t) => [t.ticketId === 0n ? "before the baseline" : `ticket ${t.ticketId}`, t.owner ? `\`${t.owner}\`` : "not recorded", units(t.remaining)]),
          2,
        )),
    "",
    "## Rules",
    "",
    ...RULES.map((rule) => `- ${rule}`),
    "",
  ];
  return out.join("\n");
}

/** Machine-readable form; amounts are decimal strings. */
export function toJson(r: Reconciliation): string {
  return `${JSON.stringify(r, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`;
}
