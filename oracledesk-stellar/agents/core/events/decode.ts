/**
 * Typed decoding of OracleDesk contract events (#105, #93).
 *
 * Every event is decoded with the contract specification embedded in the
 * generated bindings (packages/bindings/*), via the SDK's `Spec.parseEvent`:
 * no XDR layouts are written by hand here. Events this module does not map
 * to a typed variant, and events that do not decode, become `Unknown`.
 *
 * Versioned decoding (#93): each contract interface version has its own
 * generated bindings package. `EventDecoder.fromBindings` loads the spec for
 * the configured version; unknown event variants and undecodable payloads are
 * retained as `Unknown` with the raw XDR so no data is dropped or fabricated.
 *
 * Replayable indexing (#383): `EventDecoder` also exposes the configured
 * contract IDs and a stable event identity so an indexer can persist raw
 * events keyed by network, ledger, transaction and event identity and upsert
 * them idempotently across duplicate delivery and process restarts.
 */
import type { contract, rpc } from "@stellar/stellar-sdk";

export type ContractName = "market_core" | "resolver" | "treasury" | "reasoning_registry";

/** Interface versions with generated bindings. */
export type InterfaceVersion = "v1" | "v2";

/** Binding package per contract and interface version. */
export const BINDINGS: Record<InterfaceVersion, Record<ContractName, string>> = {
  v1: {
    market_core: "@oracledesk/bindings-market-core",
    resolver: "@oracledesk/bindings-resolver",
    treasury: "@oracledesk/bindings-treasury",
    reasoning_registry: "@oracledesk/bindings-reasoning-registry",
  },
  v2: {
    market_core: "@oracledesk/bindings-market-core-v2",
    resolver: "@oracledesk/bindings-resolver-v2",
    treasury: "@oracledesk/bindings-treasury-v2",
    reasoning_registry: "@oracledesk/bindings-reasoning-registry-v2",
  },
};

export type Side = "Yes" | "No";
/** A resolver's attested outcome: Invalid voids the market. */
export type AttestedOutcome = Side | "Invalid";

export interface EventMeta {
  /** RPC event id; unique and ordered. Used for idempotency. */
  id: string;
  ledger: number;
  /** Ledger close time, unix seconds. */
  closedAt: number;
  txHash: string;
  contract: ContractName;
  contractId: string;
  /** Interface version whose spec decoded this event. */
  version: InterfaceVersion;
}

/** Raw XDR retained for events that could not be typed. */
export interface RawXdr {
  topic: string[];
  value: string;
}

/**
 * Stable identity for a persisted raw event (#383).
 *
 * Keyed by network, ledger, transaction and event identity so the same event
 * delivered twice (or replayed after a restart) maps to one row and upserts
 * idempotently. `network` isolates testnet/mainnet and `contractId` isolates
 * deployments of the same contract name.
 */
export interface EventIdentity {
  network: string;
  ledger: number;
  txHash: string;
  eventId: string;
  contractId: string;
}

/** Deterministic, collision-resistant key for an event identity. */
export function eventKey(identity: EventIdentity): string {
  return [identity.network, identity.ledger, identity.txHash, identity.eventId, identity.contractId].join(":");
}

export type OracleDeskEvent = EventMeta &
  (
    | {
        kind: "Trade";
        marketId: bigint;
        trader: string;
        outcome: Side;
        isBuy: boolean;
        collateral: bigint;
        shares: bigint;
        fee: bigint;
        reserveYes: bigint;
        reserveNo: bigint;
      }
    | { kind: "MarketCreated"; marketId: bigint; creator: string; closeTime: bigint; seedAmount: bigint; initialYesBps: number }
    /** `outcome` is null when the market resolved void (no winning side). */
    | { kind: "MarketResolved"; marketId: bigint; outcome: Side | null }
    | { kind: "ResolutionProposed"; marketId: bigint; outcome: AttestedOutcome; proposedAt: bigint }
    | { kind: "ResolutionFinalized"; marketId: bigint; outcome: AttestedOutcome; finalizedAt: bigint }
    | { kind: "PriceResolution"; marketId: bigint; price: bigint; priceTimestamp: bigint; outcome: Side; fromSnapshot: boolean }
    | { kind: "TracePublished"; traceId: bigint; marketId: bigint; agent: string; action: string; traceHash: string; ipfsCid: string }
    /**
     * Not a typed variant: `name` is the spec event name when it decoded.
     * `raw` always carries the original XDR so unknown variants are retained.
     */
    | { kind: "Unknown"; name?: string; data?: Record<string, unknown>; raw: RawXdr }
  );

export type EventKind = OracleDeskEvent["kind"];

/** The market an event concerns, if any; drives per-market ordering. */
export function marketOf(e: OracleDeskEvent): bigint | undefined {
  return "marketId" in e ? e.marketId : undefined;
}

type Tagged = { tag: string };
const tag = (v: unknown): string => (v as Tagged).tag;
const side = (v: unknown): Side => tag(v) as Side;

/** Serializes an XDR value to its base64 string form for retention. */
const xdrString = (v: unknown): string => {
  const s = v as { toXDR?: (format?: string) => string };
  return typeof s.toXDR === "function" ? s.toXDR("base64") : String(v);
};

/** Decodes raw RPC events with the four contracts' binding specs. */
export class EventDecoder {
  private readonly byId: Map<string, { name: ContractName; version: InterfaceVersion; spec: contract.Spec }>;

  constructor(contracts: Partial<Record<ContractName, { id: string; spec: contract.Spec }>>, version: InterfaceVersion = "v1") {
    this.byId = new Map(
      (Object.entries(contracts) as [ContractName, { id: string; spec: contract.Spec }][]).map(([name, c]) => [
        c.id,
        { name, version, spec: c.spec },
      ]),
    );
  }

  /** Loads each contract's spec from its generated bindings package for `version`. */
  static async fromBindings(ids: Record<ContractName, string>, version: InterfaceVersion = "v1"): Promise<EventDecoder> {
    const contracts: Partial<Record<ContractName, { id: string; spec: contract.Spec }>> = {};
    for (const name of Object.keys(BINDINGS[version]) as ContractName[]) {
      const mod = (await import(BINDINGS[version][name])) as { Client: new (o: unknown) => { spec: contract.Spec } };
      // The spec is embedded in the generated Client; nothing here talks to an RPC.
      const client = new mod.Client({ contractId: ids[name], networkPassphrase: "", rpcUrl: "https://unused.invalid" });
      contracts[name] = { id: ids[name], spec: client.spec };
    }
    return new EventDecoder(contracts, version);
  }

  contractIds(): string[] {
    return [...this.byId.keys()];
  }

  /** The binding spec used for `name`'s events. */
  spec(name: ContractName): contract.Spec {
    const found = [...this.byId.values()].find((c) => c.name === name);
    if (!found) throw new Error(`no spec loaded for ${name}`);
    return found.spec;
  }

  /**
   * Stable identity for a raw RPC event, or undefined when the event does not
   * belong to a configured contract. Used to key persisted raw events (#383).
   */
  identityOf(raw: rpc.Api.EventResponse, network: string): EventIdentity | undefined {
    const contractId = raw.contractId?.contractId();
    if (!contractId || !this.byId.has(contractId)) return undefined;
    return { network, ledger: raw.ledger, txHash: raw.txHash, eventId: raw.id, contractId };
  }

  decode(raw: rpc.Api.EventResponse): OracleDeskEvent | undefined {
    const contractId = raw.contractId?.contractId();
    const known = contractId ? this.byId.get(contractId) : undefined;
    if (!contractId || !known) return undefined;
    const meta: EventMeta = {
      id: raw.id,
      ledger: raw.ledger,
      closedAt: Math.floor(Date.parse(raw.ledgerClosedAt) / 1000),
      txHash: raw.txHash,
      contract: known.name,
      contractId,
      version: known.version,
    };
    const rawXdr: RawXdr = { topic: raw.topic.map(xdrString), value: xdrString(raw.value) };
    let parsed: ReturnType<contract.Spec["parseEvent"]>;
    try {
      parsed = known.spec.parseEvent(raw.topic, raw.value);
    } catch {
      // Malformed payload or unknown event version: retain raw XDR, never fabricate.
      return { ...meta, kind: "Unknown", raw: rawXdr };
    }
    const name = parsed.name;
    const data = parsed.data as Record<string, unknown>;
    switch (name) {
      case "Trade":
        return {
          ...meta,
          kind: "Trade",
          marketId: data.marketId as bigint,
          trader: data.trader as string,
          outcome: side(data.outcome),
          isBuy: data.isBuy as boolean,
          collateral: data.collateral as bigint,
          shares: data.shares as bigint,
          fee: data.fee as bigint,
          reserveYes: data.reserveYes as bigint,
          reserveNo: data.reserveNo as bigint,
        };
      case "MarketCreated":
        return {
          ...meta,
          kind: "MarketCreated",
          marketId: data.marketId as bigint,
          creator: data.creator as string,
          closeTime: data.closeTime as bigint,
          seedAmount: data.seedAmount as bigint,
          initialYesBps: Number(data.initialYesBps),
        };
      case "MarketResolved": {
        const outcome = data.outcome;
        return {
          ...meta,
          kind: "MarketResolved",
          marketId: data.marketId as bigint,
          outcome: outcome == null ? null : side(outcome),
        };
      }
      case "ResolutionProposed":
        return {
          ...meta,
          kind: "ResolutionProposed",
          marketId: data.marketId as bigint,
          outcome: tag(data.outcome) as AttestedOutcome,
          proposedAt: data.proposedAt as bigint,
        };
      case "ResolutionFinalized":
        return {
          ...meta,
          kind: "ResolutionFinalized",
          marketId: data.marketId as bigint,
          outcome: tag(data.outcome) as AttestedOutcome,
          finalizedAt: data.finalizedAt as bigint,
        };
      case "PriceResolution":
        return {
          ...meta,
          kind: "PriceResolution",
          marketId: data.marketId as bigint,
          price: data.price as bigint,
          priceTimestamp: data.priceTimestamp as bigint,
          outcome: side(data.outcome),
          fromSnapshot: data.fromSnapshot as boolean,
        };
      case "TracePublished":
        return {
          ...meta,
          kind: "TracePublished",
          traceId: data.traceId as bigint,
          marketId: data.marketId as bigint,
          agent: data.agent as string,
          action: data.action as string,
          traceHash: data.traceHash as string,
          ipfsCid: data.ipfsCid as string,
        };
      default:
        // Unknown event variant: keep the decoded name/data plus raw XDR.
        return { ...meta, kind: "Unknown", name, data, raw: rawXdr };
    }
  }
}
