import {
  BASE_FEE,
  Contract,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { SorobanPendingError } from "./errors.js";
import { createJournalRecord, type TransactionJournal } from "./journal.js";
import { verifySignedTransaction } from "./signers/local.js";
import { submitSorobanTransaction, transactionFromJournal } from "./submit.js";

export interface SnapshotOptions {
  /** Resolver contract that stores historical oracle snapshots. */
  resolver: string;
  /** Committed oracle feed the snapshot is sampled from. */
  feed: string;
  /** Maximum age (seconds) of a feed sample before it is reported stale. */
  maxFeedAgeSeconds: number;
  /** Seconds before oracle retention expiry at which a snapshot must be taken. */
  snapshotLeadSeconds: number;
  /** Optional clock override used by deterministic tests. */
  now?: () => number;
}

export interface KeeperOptions {
  server: Pick<rpc.Server, "getAccount" | "simulateTransaction" | "sendTransaction" | "getTransaction">;
  marketCore: string;
  source: string;
  networkPassphrase: string;
  limit: number;
  maxFee: bigint;
  journal: TransactionJournal;
  sign?: (unsignedXdr: string) => Promise<string>;
  report: (outcome: { marketId?: string; status: string; detail?: string }) => void;
  checkpoint: (cursor: bigint) => Promise<void>;
  /** When present, the keeper also samples closing price markets into the
   * resolver before the oracle's bounded history expires. */
  snapshots?: SnapshotOptions;
}

const skipped = new Map([
  [7, "missing"],
  [11, "awaiting-resolution"],
  [28, "redemption-window-open"],
  [29, "already-finalized"],
  [30, "legacy"],
]);

const snapshotSkipped = new Map([
  [7, "missing"],
  [29, "already-finalized"],
  [30, "legacy"],
  [31, "snapshot-exists"],
  [32, "snapshot-not-authorized"],
  [33, "snapshot-before-close"],
  [34, "snapshot-oracle-expired"],
]);

interface SnapshotPlan {
  marketId: string;
  closeTime: bigint;
  oracleExpiry: bigint;
  sampleTime: bigint;
}

function snapshotId(marketId: string): string {
  return `snapshot:${marketId}`;
}

function archivedKeys(sim: rpc.Api.SimulateTransactionSuccessResponse): xdr.LedgerKey[] {
  const data = sim.transactionData.build();
  const extension = data.ext();
  if (extension.switch() !== 1) return [];
  const readWrite = data.resources().footprint().readWrite();
  return extension.resourceExt().archivedSorobanEntries().map((index) => {
    const key = readWrite[index];
    if (!key) throw new Error("RPC returned an archived index outside the footprint");
    return key;
  });
}

/** Walks a bounded page of the contiguous market ID range. The settlement
 * simulation is the eligibility check, using the network's ledger timestamp. */
export async function runSettlementKeeper(options: KeeperOptions, cursor: bigint): Promise<void> {
  const { server, marketCore, source, networkPassphrase, sign, journal, report } = options;
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100) {
    throw new Error("market batch limit must be between 1 and 100");
  }
  if (cursor < 0n) throw new Error("market cursor cannot be negative");
  const core = new Contract(marketCore);
  const build = async (op: xdr.Operation, data?: xdr.SorobanTransactionData) => {
    const account = await server.getAccount(source);
    const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase });
    if (data) builder.setSorobanData(data);
    return builder.addOperation(op).setTimeout(90).build();
  };
  const broadcast = (id: string, transaction: Transaction) =>
    submitSorobanTransaction({ id, transaction, server, journal, maxAttempts: 2, maxPollsPerAttempt: 5, retryDelayMs: 1_000 });
  const nowSeconds = () => BigInt(Math.floor((options.snapshots?.now?.() ?? Date.now()) / 1_000));

  if (sign) {
    for (const entry of (await journal.latestById()).values()) {
      if (entry.stage === "confirmed" || entry.stage === "failed") continue;
      const tx = transactionFromJournal(entry.envelopeXdr, networkPassphrase);
      if (tx.source !== source || tx.hash().toString("hex") !== entry.hash) {
        throw new Error("journal envelope does not match the source or network");
      }
      const result = await server.getTransaction(entry.hash);
      if (result.status === "NOT_FOUND" && Number(tx.timeBounds?.maxTime) > Date.now() / 1_000) {
        await broadcast(entry.id, tx);
      } else {
        const stage = result.status === "SUCCESS" ? "confirmed" : "failed";
        await journal.append(createJournalRecord({ ...entry, stage, detail: result.status }));
      }
      report({ status: "reconciled", detail: entry.id });
    }
  }

  const submit = async (id: string, tx: Transaction) => {
    if (!sign) throw new Error("external signer is required");
    if (BigInt(tx.fee) > options.maxFee) throw new Error("transaction fee exceeds the operator cap");
    const signed = await sign(tx.toXDR());
    await broadcast(id, verifySignedTransaction(signed, tx.hash().toString("hex"), source, networkPassphrase));
  };

  const snapshot = options.snapshots;
  const resolver = snapshot ? new Contract(snapshot.resolver) : undefined;

  /** Reads the market's close time and the oracle's retention expiry so the
   * snapshot can be scheduled before the feed history is pruned. */
  const planSnapshot = async (marketId: string): Promise<SnapshotPlan | undefined> => {
    if (!snapshot) return undefined;
    const market = await build(core.call("get_market", xdr.ScVal.scvU64(xdr.Uint64.fromString(marketId))));
    const marketSim = await server.simulateTransaction(market);
    if (!rpc.Api.isSimulationSuccess(marketSim) || !marketSim.result) {
      report({ marketId, status: "snapshot-plan-failed", detail: "market lookup failed" });
      return undefined;
    }
    const closeTime = marketSim.result.retval.u64().toBigInt();
    const feed = new Contract(snapshot.feed);
    const feedTx = await build(feed.call("retention_expiry"));
    const feedSim = await server.simulateTransaction(feedTx);
    if (!rpc.Api.isSimulationSuccess(feedSim) || !feedSim.result) {
      report({ marketId, status: "snapshot-plan-failed", detail: "feed retention lookup failed" });
      return undefined;
    }
    const oracleExpiry = feedSim.result.retval.u64().toBigInt();
    const now = nowSeconds();
    const sampleTime = closeTime > now ? closeTime : now;
    return { marketId, closeTime, oracleExpiry, sampleTime };
  };

  const runSnapshot = async (plan: SnapshotPlan) => {
    if (!snapshot || !resolver) return;
    const { marketId, closeTime, oracleExpiry, sampleTime } = plan;
    const now = nowSeconds();
    if (sampleTime < closeTime) {
      report({ marketId, status: "snapshot-before-close" });
      return;
    }
    if (now > oracleExpiry) {
      report({ marketId, status: "snapshot-missed", detail: "oracle retention expired before sampling" });
      return;
    }
    if (oracleExpiry - now <= BigInt(snapshot.snapshotLeadSeconds)) {
      report({ marketId, status: "snapshot-due", detail: "oracle retention closing" });
    }
    const feed = new Contract(snapshot.feed);
    const sampleTx = await build(feed.call("latest_price"));
    const sampleSim = await server.simulateTransaction(sampleTx);
    if (!rpc.Api.isSimulationSuccess(sampleSim) || !sampleSim.result) {
      report({ marketId, status: "snapshot-stale", detail: "feed sample unavailable" });
      return;
    }
    const sample = sampleSim.result.retval;
    const sampleAge = sample.u64().toBigInt();
    if (sampleAge > BigInt(snapshot.maxFeedAgeSeconds)) {
      report({ marketId, status: "snapshot-stale", detail: `feed age ${sampleAge}s exceeds ${snapshot.maxFeedAgeSeconds}s` });
      return;
    }
    const id = snapshotId(marketId);
    const call = resolver.call(
      "record_snapshot",
      xdr.ScVal.scvU64(xdr.Uint64.fromString(marketId)),
      xdr.ScVal.scvU64(xdr.Uint64.fromString(sampleTime.toString())),
      sample,
    );
    const tx = await build(call);
    const simulation = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(simulation)) {
      const code = /Error\(Contract,\s*#(\d+)\)/.exec(simulation.error);
      const status = code && snapshotSkipped.get(Number(code[1]));
      report({ marketId, status: status || "snapshot-failed", detail: simulation.error });
      return;
    }
    if (rpc.Api.isSimulationRestore(simulation) || archivedKeys(simulation).length > 0) {
      report({ marketId, status: "snapshot-restore-required" });
      return;
    }
    if (!simulation.result) {
      report({ marketId, status: "snapshot-failed", detail: "missing simulation result" });
      return;
    }
    if (sign) await submit(id, rpc.assembleTransaction(tx, simulation).build());
    report({ marketId, status: sign ? "snapshot-recorded" : "snapshot-eligible" });
  };

  const restore = async (
    id: string,
    simulation: rpc.Api.SimulateTransactionSuccessResponse,
    keys: xdr.LedgerKey[],
  ) => {
    const op = Operation.restoreFootprint({});
    if (rpc.Api.isSimulationRestore(simulation)) {
      await submit(id, await build(op, simulation.restorePreamble.transactionData.build()));
      return;
    }
    const raw = await build(op, new SorobanDataBuilder().setFootprint([], keys).build());
    const result = await server.simulateTransaction(raw);
    if (!rpc.Api.isSimulationSuccess(result) || rpc.Api.isSimulationRestore(result)) {
      throw new Error("standalone restore simulation failed");
    }
    await submit(id, rpc.assembleTransaction(raw, result).build());
  };

  const countTx = await build(core.call("market_count"));
  let count = await server.simulateTransaction(countTx);
  if (rpc.Api.isSimulationSuccess(count)) {
    const keys = archivedKeys(count);
    if (rpc.Api.isSimulationRestore(count) || keys.length > 0) {
      if (!sign) {
        report({ status: "inventory-restore-required" });
        return;
      }
      await restore("restore:inventory", count, keys);
      report({ status: "inventory-restored" });
      count = await server.simulateTransaction(await build(core.call("market_count")));
    }
  }
  if (!rpc.Api.isSimulationSuccess(count) || rpc.Api.isSimulationRestore(count)
      || archivedKeys(count).length > 0 || !count.result) {
    throw new Error("market_count simulation failed after discovery");
  }
  const marketCount = count.result.retval.u64().toBigInt();
  const start = cursor < marketCount ? cursor : 0n;
  const end = start + BigInt(options.limit);
  for (let id = start; id < marketCount && id < end; id += 1n) {
    const marketId = id.toString();
    const inspect = async () => {
      const tx = await build(core.call("finalize_market", xdr.ScVal.scvU64(xdr.Uint64.fromString(marketId))));
      return { tx, simulation: await server.simulateTransaction(tx) };
    };
    try {
      let { tx, simulation } = await inspect();
      if (rpc.Api.isSimulationSuccess(simulation)) {
        const keys = archivedKeys(simulation);
        if (rpc.Api.isSimulationRestore(simulation) || keys.length > 0) {
          if (sign) {
            await restore(`restore:${marketId}`, simulation, keys);
            report({ marketId, status: "restored" });
            ({ tx, simulation } = await inspect());
          }
        }
      }
      if (rpc.Api.isSimulationError(simulation)) {
        const code = /Error\(Contract,\s*#(\d+)\)/.exec(simulation.error);
        const status = code && skipped.get(Number(code[1]));
        report({ marketId, status: status || "simulation-failed", detail: simulation.error });
      } else if (rpc.Api.isSimulationRestore(simulation) || archivedKeys(simulation).length > 0) {
        report({ marketId, status: "restore-required" });
      } else if (simulation.result) {
        if (sign) await submit(`finalize:${marketId}`, rpc.assembleTransaction(tx, simulation).build());
        report({ marketId, status: sign ? "finalized" : "eligible" });
      } else {
        report({ marketId, status: "simulation-failed", detail: "missing simulation result" });
      }
      if (snapshot) {
        const plan = await planSnapshot(marketId);
        if (plan) await runSnapshot(plan);
      }
    } catch (error) {
      report({ marketId, status: "failed", detail: String(error) });
      if (error instanceof SorobanPendingError) throw error;
      // A journal or transport error can occur after broadcast. Reconcile
      // any unfinished envelope before assigning another source sequence.
      if (sign) {
        const entries = [...(await journal.latestById()).values()];
        if (entries.some((entry) => entry.stage !== "confirmed" && entry.stage !== "failed")) {
          throw error;
        }
      }
    }
    await options.checkpoint(id + 1n === marketCount ? 0n : id + 1n);
  }
}
