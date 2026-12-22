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
 * Trace linking (#390): indexed `TracePublished` events expose their metadata
 * and CID reference only. Content is resolved through an independent verifier
 * so the indexer never embeds or trusts verifier content directly; unavailable
 * and hash-mismatch states are reported distinctly.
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
    /**
     * A committed historical oracle snapshot (#309). Carries the committed
     * spec/evidence and the attested outcome so resolution stays replayable
     * from emitted events alone.
     */
    | {
        kind: "OracleSnapshotCommitted";
        marketId: bigint;
        feed: string;
        price: bigint;
        priceTimestamp: bigint;
        /** Ledger close time (unix seconds) at which the snapshot was taken. */
        sampledAt: bigint;
        /** Digest of the committed spec/evidence; stable across replays. */
        specHash: string;
        /** Evidence reference (e.g. CID) for the committed snapshot. */
        evidence: string;
        outcome: AttestedOutcome;
      }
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

/**
 * Independent verifier contract for trace content (#390).
 * The indexer only holds a CID reference; content is fetched and verified
 * elsewhere so the indexer never embeds or trusts verifier content directly.
 */
export interface TraceContentVerifier {
  /** Resolves the content for `cid` and verifies it against `expectedHash`. */
  verify(cid: string, expectedHash: string): Promise<TraceContentVerification>;
}

/** Distinct outcomes of resolving a trace CID through the verifier. */
export type TraceContentVerification =
  | { status: "verified"; cid: string; hash: string; content: string }
  | { status: "unavailable"; cid: string; reason?: string }
  | { status: "hash-mismatch"; cid: string; expectedHash: string; actualHash: string };

/** Metadata and CID reference exposed for an indexed trace event. */
export interface TraceLink {
  eventId: string;
  traceId: bigint;
  marketId: bigint;
  agent: string;
  action: string;
  traceHash: string;
  ipfsCid: string;
}

/** Extracts the trace link metadata from a `TracePublished` event, if any. */
export function traceLinkOf(e: OracleDeskEvent): TraceLink | undefined {
  if (e.kind !== "TracePublished") return undefined;
  return {
    eventId: e.id,
    traceId: e.traceId,
    marketId: e.marketId,
    agent: e.agent,
    action: e.action,
    traceHash: e.traceHash,
    ipfsCid: e.ipfsCid,
  };
}

/**
 * Resolves a trace link's content through the independent verifier.
 * Reports unavailable and hash-mismatch states distinctly; never fabricates
 * content when the verifier cannot confirm it.
 */
export async function resolveTraceContent(
  link: TraceLink,
  verifier: TraceContentVerifier,
): Promise<TraceContentVerification> {
  try {
    return await verifier.verify(link.ipfsCid, link.traceHash);
  } catch (err) {
    return {
      status: "unavailable",
      cid: link.ipfsCid,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

type Tagged = { tag: string };
const tag = (v: unknown): string => (v as Tagged).tag;
const side = (v: unknown): Side => tag(v) as Side;

/** Serializes an XDR value to its base64 string form for retention. */
const xdrString = (v: unknown): string => {
  const s = v as { toXDR?: (format?: string) => string };
  return typeof s.toXDR === "function" ? s.toXDR("base64") : String(v);
};

/**
 * A governance action decoded from a timelock proposal (#340).
 *
 * `target` is the contract the action will invoke, `fn` the function name and
 * `args` the decoded arguments. `argHash` is a stable digest of the decoded
 * arguments so a proposal can be re-checked before execution: if the target
 * or argument hash changes between scheduling and execution the action must
 * be rejected rather than executed.
 */
export interface GovernanceAction {
  target: ContractName;
  targetId: string;
  fn: string;
  args: Record<string, unknown>;
  /** Stable digest of `args`; used to detect drift before execution. */
  argHash: string;
}

/** Deterministic, order-independent digest of decoded governance arguments. */
export function hashGovernanceArgs(args: Record<string, unknown>): string {
  const normalize = (v: unknown): unknown => {
    if (typeof v === "bigint") return v.toString();
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        out[k] = normalize((v as Record<string, unknown>)[k]);
      }
      return out;
    }
    return v;
  };
  const json = JSON.stringify(normalize(args));
  // FNV-1a 64-bit over the canonical JSON; stable across runtimes.
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < json.length; i++) {
    h ^= BigInt(json.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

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
   * Decodes a proposed governance action (contract, function, arguments) using
   * the loaded binding specs, before it is scheduled in the timelock (#340).
   * Returns `undefined` when the target contract or function is unknown so the
   * caller can refuse to schedule an undecodable action.
   */
  decodeGovernanceAction(targetId: string, fn: string, args: Record<string, unknown>): GovernanceAction | undefined {
    const known = this.byId.get(targetId);
    if (!known) return undefined;
    const fns = (known.spec as unknown as { funcs?: { name: () => string }[] }).funcs ?? [];
    if (fns.length > 0 && !fns.some((f) => f.name() === fn)) return undefined;
    return {
      target: known.name,
      targetId,
      fn,
      args,
      argHash: hashGovernanceArgs(args),
    };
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
      case "market_core.MarketResolved":
        return { ...meta, kind: "MarketResolved", marketId: d.market_id as bigint, outcome: d.outcome == null ? null : side(d.outcome) };
      case "resolver.OracleSnapshotCommitted":
        return {
          ...meta,
          kind: "OracleSnapshotCommitted",
          marketId: d.market_id as bigint,
          feed: d.feed as string,
          price: d.price as bigint,
          priceTimestamp: d.price_timestamp as bigint,
          sampledAt: d.sampled_at as bigint,
          specHash: d.spec_hash as string,
          evidence: d.evidence as string,
          outcome: tag(d.outcome) as AttestedOutcome,
        };
      case "resolver.ResolutionProposedV2":
        return { ...meta, kind: "ResolutionProposed", marketId: d.market_id as bigint, outcome: tag(d.outcome) as AttestedOutcome, proposedAt: d.proposed_at as bigint };
      case "resolver.ResolutionFinalizedV2":
        return { ...meta, kind: "ResolutionFinalized", marketId: d.market_id as bigint, outcome: tag(d.outcome) as AttestedOutcome, finalizedAt: d.finalized_at as bigint };
      case "resolver.PriceResolution":
        return {
          ...meta,
          kind: "PriceResolution",
          marketId: d.market_id as bigint,
          price: d.price as bigint,
          priceTimestamp: d.price_timestamp as bigint,
          outcome: side(d.outcome),
          fromSnapshot: d.from_snapshot as boolean,
        };
      case "reasoning_registry.TracePublished":
        return {
          ...meta,
          kind: "TracePublished",
          traceId: d.trace_id as bigint,
          marketId: d.market_id as bigint,
          agent: d.agent as string,
          action: d.action as string,
          traceHash: d.trace_hash as string,
          ipfsCid: d.ipfs_cid as string,
        };
      default:
        // Unknown event variant: retain the decoded name/data plus raw XDR.
        return { ...meta, kind: "Unknown", name: parsed.name, data: d, raw: rawXdr };
    }
  }
}
        return { ...meta, kind: "ResolutionProposed", marketId: d.market_id as bigint, outcome: tag(d.outcome) as At

/* … truncated 2022 chars — edit only what you need near the top … */
