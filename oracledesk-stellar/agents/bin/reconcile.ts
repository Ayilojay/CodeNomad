#!/usr/bin/env -S npx tsx
/**
 * Reconciles the treasury's accounting trail with its on-chain balances
 * (docs/treasury-accounting.md). Read-only.
 *
 *   npm run reconcile -- --contract C... --rpc https://... --network "<passphrase>" \
 *     --journal treasury.jsonl --from-ledger 123456 [--report out.md] [--json out.json]
 *   npm run reconcile -- --fixture ../contracts/treasury/fixtures/accounting/lifecycle.json
 *
 * Exit status: 0 reconciled, 1 not reconciled, 2 could not run.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { rpc } from "@stellar/stellar-sdk";
import { Journal } from "../accounting/journal.js";
import { reconcile } from "../accounting/reconcile.js";
import { decodeValue, type RawEvent } from "../accounting/record.js";
import { renderReport, toJson } from "../accounting/report.js";
import { RpcSource, sync } from "../accounting/source.js";

async function main(): Promise<number> {
  const { values: args } = parseArgs({
    options: {
      contract: { type: "string" },
      rpc: { type: "string" },
      network: { type: "string" },
      journal: { type: "string" },
      "from-ledger": { type: "string" },
      fixture: { type: "string" },
      report: { type: "string" },
      json: { type: "string" },
    },
  });

  let contract: string;
  let events: RawEvent[];
  let checkpoint: string;
  if (args.fixture) {
    const f = JSON.parse(readFileSync(args.fixture, "utf8")) as { contract: string; events: RawEvent[]; checkpoint: string };
    contract = String(decodeValue(f.contract));
    events = f.events;
    checkpoint = f.checkpoint;
  } else {
    const { contract: id, rpc: url, network, journal: path } = args;
    if (!id || !url || !network || !path) throw new Error("--contract, --rpc, --network and --journal are required");
    const from = args["from-ledger"];
    if (from !== undefined && !/^[1-9]\d*$/.test(from)) throw new Error("--from-ledger must be a ledger number");
    const source = new RpcSource(new rpc.Server(url, { allowHttp: url.startsWith("http://") }), id, network);
    const journal = Journal.open(path, { contract: id, network });
    // Checkpoint first: every record it counts is then already in a ledger
    // the sync below covers. Later records are left out by the replay.
    checkpoint = await source.checkpoint();
    const added = await sync(source, journal, from === undefined ? undefined : Number(from));
    console.error(`${added} new record(s), ${journal.events.length} in ${path}`);
    contract = id;
    events = journal.events;
  }

  const result = reconcile(contract, events, checkpoint);
  const report = renderReport(result);
  if (args.report) writeFileSync(args.report, report);
  else process.stdout.write(report);
  if (args.json) writeFileSync(args.json, toJson(result));
  return result.reconciled ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`reconcile: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  },
);
