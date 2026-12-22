/** Reads the accounting trail and the checkpoint from Soroban RPC. Read-only: needs no key. */
import { Account, BASE_FEE, Contract, rpc, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { Journal } from "./journal.js";
import { RECORD_TOPIC, type RawEvent } from "./record.js";

export interface EventPage {
  events: RawEvent[];
  cursor: string;
  latestLedger: number;
  /** The page hit its size limit, so more events may follow in the same ledger. */
  full: boolean;
}

export interface TrailSource {
  /** Events after `cursor`, or from ledger `startLedger`. */
  page(from: { cursor: string } | { startLedger: number }): Promise<EventPage>;
  /** The `accounting_checkpoint` return value, as base64 XDR. */
  checkpoint(): Promise<string>;
}

const cursorLedger = (cursor: string): number => Number(BigInt(cursor.split("-")[0]) >> 32n);

/**
 * Brings the journal up to the ledger that is current when the call starts.
 * `fromLedger` is only needed without a stored cursor, or to continue past a
 * range the RPC no longer has; records lost that way are reported as missing.
 */
export async function sync(source: TrailSource, journal: Journal, fromLedger?: number): Promise<number> {
  let from: { cursor: string } | { startLedger: number };
  if (fromLedger !== undefined) from = { startLedger: fromLedger };
  else if (journal.cursor) from = { cursor: journal.cursor };
  else throw new Error("a new journal needs --from-ledger (the ledger the treasury was deployed or upgraded in)");

  let target: number | undefined;
  let added = 0;
  for (;;) {
    const page = await source.page(from);
    target ??= page.latestLedger;
    added += journal.commit(page.events, page.cursor);
    if (!page.full && cursorLedger(page.cursor) >= target) return added;
    if ("cursor" in from && from.cursor === page.cursor) {
      // Nothing newer was scanned: only acceptable at the head of the chain.
      if (!page.full && cursorLedger(page.cursor) >= target - 1) return added;
      throw new Error(`RPC stopped at cursor ${page.cursor} before ledger ${target}`);
    }
    from = { cursor: page.cursor };
  }
}

export class RpcSource implements TrailSource {
  constructor(
    private readonly server: rpc.Server,
    private readonly contractId: string,
    private readonly network: string,
    private readonly limit = 1_000,
  ) {}

  async page(from: { cursor: string } | { startLedger: number }): Promise<EventPage> {
    const filters: rpc.Api.EventFilter[] = [
      { type: "contract", contractIds: [this.contractId], topics: [[xdr.ScVal.scvSymbol(RECORD_TOPIC).toXDR("base64"), "*", "*"]] },
    ];
    const res = await this.server.getEvents({ ...from, filters, limit: this.limit });
    return {
      cursor: res.cursor,
      latestLedger: res.latestLedger,
      full: res.events.length >= this.limit,
      events: res.events
        .filter((e) => e.inSuccessfulContractCall !== false)
        .map((e) => {
          if (e.contractId?.contractId() !== this.contractId) throw new Error(`RPC returned event ${e.id} of another contract`);
          return {
            id: e.id,
            ledger: e.ledger,
            closedAt: Math.floor(Date.parse(e.ledgerClosedAt) / 1000),
            topic: e.topic.map((t) => t.toXDR("base64")),
            value: e.value.toXDR("base64"),
          };
        }),
    };
  }

  async checkpoint(): Promise<string> {
    // Simulation needs a source account but never signs or charges it.
    const nobody = new Account(StrKey.encodeEd25519PublicKey(Buffer.alloc(32)), "0");
    const tx = new TransactionBuilder(nobody, { fee: BASE_FEE, networkPassphrase: this.network })
      .addOperation(new Contract(this.contractId).call("accounting_checkpoint"))
      .setTimeout(30)
      .build();
    const res = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(res)) throw new Error(`accounting_checkpoint failed: ${res.error}`);
    if (!res.result) throw new Error("accounting_checkpoint returned nothing");
    return res.result.retval.toXDR("base64");
  }
}
