/**
 * Merkle batch anchoring for reasoning traces (#54).
 *
 * An agent collects N trace hashes off-chain, builds a domain-separated
 * second-preimage resistant Merkle tree, and anchors only the 32-byte root
 * plus a manifest CID on-chain via publish_trace_batch.
 *
 * Tree definition:
 * - Leaves: sha256(0x00 || trace_hash)
 * - Inner nodes: sha256(0x01 || left || right)
 * - Odd nodes: promoted unchanged to the next layer
 * - MAX_LEAVES: 4096 (proof length <= 12)
 *
 * Retention & archival policy (#331):
 * - On-chain metadata (root, leafCount, manifest CID, publishedAt) is
 *   retained for the lifetime of the Soroban contract entry TTL. Callers
 *   must extend TTL before expiry; once expired the anchor is no longer
 *   authoritative and must be re-published from the archive manifest.
 * - Signed traces and referenced content live off-chain (content-addressed
 *   by CID). The registry guarantees only that the anchored root commits to
 *   them; availability depends on the content gateway / pinning layer.
 * - An archive manifest is a deterministic, self-verifying snapshot of a
 *   batch (root, leaf hashes, CIDs, event-derived indexes) that can be used
 *   to restore and re-verify a batch when a gateway is unavailable.
 */

import { createHash } from "node:crypto";
import type { ReasoningTrace } from "./trace.js";

export const MAX_LEAVES = 4096;
export const MAX_PROOF_LEN = 12;
export const MERKLE_LEAF_PREFIX = Buffer.from([0x00]);
export const MERKLE_NODE_PREFIX = Buffer.from([0x01]);
export const MAX_CID_LEN = 128;
export const ARCHIVE_MANIFEST_VERSION = "oracledesk.archive.manifest.v1" as const;

function cleanHex(hex: string): string {
  return hex.toLowerCase().replace(/^0x/, "");
}

export function hashLeaf(traceHashHex: string): string {
  const norm = cleanHex(traceHashHex);
  if (norm.length !== 64) {
    throw new Error("traceHash must be 32 bytes hex");
  }
  return createHash("sha256")
    .update(MERKLE_LEAF_PREFIX)
    .update(Buffer.from(norm, "hex"))
    .digest("hex");
}

export function hashNode(leftHex: string, rightHex: string): string {
  const left = cleanHex(leftHex);
  const right = cleanHex(rightHex);
  if (left.length !== 64 || right.length !== 64) {
    throw new Error("node hashes must be 32 bytes hex");
  }
  return createHash("sha256")
    .update(MERKLE_NODE_PREFIX)
    .update(Buffer.from(left, "hex"))
    .update(Buffer.from(right, "hex"))
    .digest("hex");
}

export interface MerkleTree {
  root: string;
  leafCount: number;
  layers: string[][];
}

export function buildTree(traceHashesHex: string[]): MerkleTree {
  if (traceHashesHex.length === 0) {
    throw new Error("cannot build Merkle tree from empty leaves");
  }
  if (traceHashesHex.length > MAX_LEAVES) {
    throw new Error(`leaf count exceeds maximum ${MAX_LEAVES}`);
  }

  const leaves = traceHashesHex.map(hashLeaf);
  const layers: string[][] = [leaves];
  let currentLayer = leaves;

  while (currentLayer.length > 1) {
    const nextLayer: string[] = [];
    for (let i = 0; i < currentLayer.length; i += 2) {
      if (i + 1 < currentLayer.length) {
        nextLayer.push(hashNode(currentLayer[i], currentLayer[i + 1]));
      } else {
        // Odd node promoted unchanged
        nextLayer.push(currentLayer[i]);
      }
    }
    layers.push(nextLayer);
    currentLayer = nextLayer;
  }

  return {
    root: currentLayer[0],
    leafCount: traceHashesHex.length,
    layers,
  };
}

export function proofFor(treeOrHashes: MerkleTree | string[], index: number): string[] {
  const tree = Array.isArray(treeOrHashes) ? buildTree(treeOrHashes) : treeOrHashes;
  if (index < 0 || index >= tree.leafCount) {
    throw new Error(`index ${index} out of bounds for leaf count ${tree.leafCount}`);
  }

  const proof: string[] = [];
  let currIdx = index;

  for (let l = 0; l < tree.layers.length - 1; l++) {
    const layer = tree.layers[l];
    const currLen = layer.length;

    if (currLen % 2 === 1 && currIdx === currLen - 1) {
      // Lone odd node promoted unchanged: no sibling in proof
    } else if (currIdx % 2 === 0) {
      // Sibling is on the right
      proof.push(layer[currIdx + 1]);
    } else {
      // Sibling is on the left
      proof.push(layer[currIdx - 1]);
    }

    currIdx = Math.floor(currIdx / 2);
  }

  return proof;
}

export function verifyInclusion(
  rootHex: string,
  leafCount: number,
  traceHashHex: string,
  index: number,
  proofHex: string[],
): boolean {
  if (leafCount <= 0 || leafCount > MAX_LEAVES) return false;
  if (index < 0 || index >= leafCount) return false;
  if (proofHex.length > MAX_PROOF_LEN) return false;

  let current = hashLeaf(traceHashHex);
  let currIdx = index;
  let currLen = leafCount;
  let proofIdx = 0;

  while (currLen > 1) {
    if (currLen % 2 === 1 && currIdx === currLen - 1) {
      // Lone odd node promoted without sibling
    } else {
      if (proofIdx >= proofHex.length) return false;
      const sibling = proofHex[proofIdx++];
      if (currIdx % 2 === 0) {
        current = hashNode(current, sibling);
      } else {
        current = hashNode(sibling, current);
      }
    }

    currIdx = Math.floor(currIdx / 2);
    currLen = Math.floor((currLen + 1) / 2);
  }

  return proofIdx === proofHex.length && cleanHex(current) === cleanHex(rootHex);
}

export interface QueuedBatchTrace {
  trace: ReasoningTrace;
  traceHash: string;
  cid: string;
}

export interface BatchManifest {
  version: "oracledesk.batch.manifest.v1";
  root: string;
  leafCount: number;
  publishedAt: number;
  traces: Array<{
    index: number;
    traceHash: string;
    cid: string;
    marketId: number | null;
    action: string;
  }>;
}

/**
 * Validate a content reference (CID) before it is accepted into a batch.
 * Rejects empty, oversized, or malformed references so that a rejected
 * write never leaves a partial record in the collector queue.
 */
export function validateContentRef(cid: string): void {
  if (typeof cid !== "string" || cid.length === 0) {
    throw new Error("content reference must be a non-empty string");
  }
  if (cid.length > MAX_CID_LEN) {
    throw new Error(`content reference exceeds maximum length ${MAX_CID_LEN}`);
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(cid)) {
    throw new Error("content reference contains invalid characters");
  }
}

/**
 * Deterministic archive manifest for a published batch (#331).
 *
 * Captures everything needed to restore and re-verify a batch when the
 * content gateway is unavailable: the anchored root, per-leaf hashes and
 * CIDs, and event-derived indexes (marketId/action). The manifest hash is
 * deterministic over the canonical JSON of the manifest body so it can be
 * compared against an on-chain anchor.
 */
export interface ArchiveManifest {
  version: typeof ARCHIVE_MANIFEST_VERSION;
  root: string;
  leafCount: number;
  publishedAt: number;
  traces: Array<{
    index: number;
    traceHash: string;
    cid: string;
    marketId: number | null;
    action: string;
  }>;
  /** sha256 over the canonical manifest body (excluding this field). */
  manifestHash: string;
}

function canonicalManifestBody(
  manifest: Omit<ArchiveManifest, "manifestHash">,
): string {
  return JSON.stringify({
    version: manifest.version,
    root: cleanHex(manifest.root),
    leafCount: manifest.leafCount,
    publishedAt: manifest.publishedAt,
    traces: manifest.traces.map((t) => ({
      index: t.index,
      traceHash: cleanHex(t.traceHash),
      cid: t.cid,
      marketId: t.marketId,
      action: t.action,
    })),
  });
}

export function computeManifestHash(
  manifest: Omit<ArchiveManifest, "manifestHash">,
): string {
  return createHash("sha256")
    .update(canonicalManifestBody(manifest))
    .digest("hex");
}

/**
 * Build a verifiable archive manifest from a flushed batch manifest.
 * Recomputes the Merkle root from the recorded trace hashes so the archive
 * is self-verifying and cannot drift from the anchored root.
 */
export function buildArchiveManifest(batch: BatchManifest): ArchiveManifest {
  if (batch.traces.length !== batch.leafCount) {
    throw new Error("batch manifest trace count does not match leafCount");
  }
  const recomputed = buildTree(batch.traces.map((t) => t.traceHash));
  if (cleanHex(recomputed.root) !== cleanHex(batch.root)) {
    throw new Error("batch manifest root does not match recomputed Merkle root");
  }
  const body: Omit<ArchiveManifest, "manifestHash"> = {
    version: ARCHIVE_MANIFEST_VERSION,
    root: cleanHex(batch.root),
    leafCount: batch.leafCount,
    publishedAt: batch.publishedAt,
    traces: batch.traces.map((t) => ({
      index: t.index,
      traceHash: cleanHex(t.traceHash),
      cid: t.cid,
      marketId: t.marketId,
      action: t.action,
    })),
  };
  return { ...body, manifestHash: computeManifestHash(body) };
}

/**
 * Verify an archive manifest against an expected anchored root and
 * manifest hash. Returns false on any mismatch, malformed reference, or
 * inconsistent index so restore paths can fail closed.
 */
export function verifyArchiveManifest(
  manifest: ArchiveManifest,
  expectedRootHex: string,
  expectedManifestHash?: string,
): boolean {
  if (manifest.version !== ARCHIVE_MANIFEST_VERSION) return false;
  if (manifest.traces.length !== manifest.leafCount) return false;
  if (manifest.leafCount <= 0 || manifest.leafCount > MAX_LEAVES) return false;

  for (let i = 0; i < manifest.traces.length; i++) {
    const t = manifest.traces[i];
    if (t.index !== i) return false;
    try {
      validateContentRef(t.cid);
    } catch {
      return false;
    }
  }

  let recomputed: MerkleTree;
  try {
    recomputed = buildTree(manifest.traces.map((t) => t.traceHash));
  } catch {
    return false;
  }
  if (cleanHex(recomputed.root) !== cleanHex(expectedRootHex)) return false;
  if (cleanHex(manifest.root) !== cleanHex(expectedRootHex)) return false;

  const body: Omit<ArchiveManifest, "manifestHash"> = {
    version: manifest.version,
    root: manifest.root,
    leafCount: manifest.leafCount,
    publishedAt: manifest.publishedAt,
    traces: manifest.traces,
  };
  const expectedHash = computeManifestHash(body);
  if (cleanHex(manifest.manifestHash) !== expectedHash) return false;
  if (expectedManifestHash && cleanHex(expectedManifestHash) !== expectedHash) {
    return false;
  }
  return true;
}

export class BatchCollector {
  private queue: QueuedBatchTrace[] = [];

  constructor(public readonly maxLeaves: number = MAX_LEAVES) {}

  add(item: QueuedBatchTrace): void {
    if (this.queue.length >= this.maxLeaves) {
      throw new Error(`batch is full (${this.maxLeaves} leaves)`);
    }
    // Validate before mutating the queue so rejected writes leave no partial record.
    validateContentRef(item.cid);
    hashLeaf(item.traceHash);
    this.queue.push(item);
  }

  get size(): number {
    return this.queue.length;
  }

  flush(): {
    tree: MerkleTree;
    manifest: BatchManifest;
    traces: QueuedBatchTrace[];
  } {
    if (this.queue.length === 0) {
      throw new Error("cannot flush empty batch");
    }

    const traces = [...this.queue];
    this.queue = [];

    const traceHashes = traces.map((t) => t.traceHash);
    const tree = buildTree(traceHashes);

    const manifest: BatchManifest = {
      version: "oracledesk.batch.manifest.v1",
      root: tree.root,
      leafCount: tree.leafCount,
      publishedAt: Math.floor(Date.now() / 1000),
      traces: traces.map((t, idx) => ({
        index: idx,
        traceHash: t.traceHash,
        cid: t.cid,
        marketId: t.trace.marketId,
        action: t.trace.action,
      })),
    };

    return { tree, manifest, traces };
  }
}
