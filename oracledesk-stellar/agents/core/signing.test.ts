import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  actionToAttestationBytes,
  buildKeyBindMessage,
  buildTraceAttestationMessage,
  createMultisigEnvelope,
  signKeyBind,
  signTraceAttestation,
  verifyKeyBind,
  verifyTraceAttestation,
  type KeyBindContext,
  type TraceAttestationContext,
} from "./signing.js";
import { hashTrace, type ReasoningTrace } from "./trace.js";
import {
  generateSignerPolicy,
  renderSignerPolicyDiff,
  type DeploymentManifest,
} from "./signer-policy.js";

const SEED = Uint8Array.from({ length: 32 }, (_, i) => i);
const keypair = () => Keypair.fromRawEd25519Seed(Buffer.from(SEED));

const REGISTRY_ID = "CC3KU5TWAATOBXLWIV4ZTXNEM44VIOY3ZTR7KTJTBOOBP7YIXMCDSWDJ";
const AGENT_ADDRESS = "GBAKBHXK7SV7C3HGY3DDYB4QWUEGL52SEF6OO77LAD672JVXD4QCYJLF";
const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";

test("actionToAttestationBytes handles canonical actions and custom Other", () => {
  assert.deepEqual(actionToAttestationBytes("create_market"), Buffer.from([0]));
  assert.deepEqual(actionToAttestationBytes("propose_market"), Buffer.from([1]));
  assert.deepEqual(actionToAttestationBytes("buy"), Buffer.from([2]));
  assert.deepEqual(actionToAttestationBytes("sell"), Buffer.from([3]));
  assert.deepEqual(actionToAttestationBytes("skip"), Buffer.from([4]));
  assert.deepEqual(actionToAttestationBytes("redeem"), Buffer.from([5]));
  assert.deepEqual(actionToAttestationBytes("claim_remainder"), Buffer.from([6]));
  assert.deepEqual(actionToAttestationBytes("resolve"), Buffer.from([7]));

  const customBytes = actionToAttestationBytes("other:custom_strategy");
  assert.equal(customBytes[0], 8);
  assert.ok(customBytes.length > 1);
});

test("key binding signing and verification cycle", () => {
  const kp = keypair();
  const ctx: Omit<KeyBindContext, "publicKey"> = {
    networkPassphrase: NETWORK_PASSPHRASE,
    registryId: REGISTRY_ID,
    agent: AGENT_ADDRESS,
  };

  const { publicKey, signature } = signKeyBind(kp, ctx);
  assert.equal(publicKey.length, 32);
  assert.equal(signature.length, 64);

  assert.equal(verifyKeyBind(publicKey, signature, ctx), true);

  // Tampered agent address rejects
  assert.equal(
    verifyKeyBind(publicKey, signature, {
      ...ctx,
      agent: "GCKBJQ6633JFYSFV6HHF2FQUN4QUX5PVE63PODYIKO2CE3RCXAF5NZCW",
    }),
    false,
  );

  // Tampered network passphrase rejects
  assert.equal(
    verifyKeyBind(publicKey, signature, {
      ...ctx,
      networkPassphrase: "Public Global Stellar Network ; September 2015",
    }),
    false,
  );

  // Tampered signature rejects
  const badSig = new Uint8Array(signature);
  badSig[0] ^= 0xff;
  assert.equal(verifyKeyBind(publicKey, badSig, ctx), false);
});

test("trace attestation signing and verification cycle", () => {
  const kp = keypair();
  const traceHash = Uint8Array.from({ length: 32 }, (_, i) => 0xb0 + i);
  const ctx: TraceAttestationContext = {
    networkPassphrase: NETWORK_PASSPHRASE,
    registryId: REGISTRY_ID,
    agent: AGENT_ADDRESS,
    marketId: 42n,
    action: "buy",
    traceHash,
  };

  const { publicKey, signature } = signTraceAttestation(kp, ctx);
  assert.equal(publicKey.length, 32);
  assert.equal(signature.length, 64);

  assert.equal(verifyTraceAttestation(publicKey, signature, ctx), true);

  // Tampered fields reject
  assert.equal(verifyTraceAttestation(publicKey, signature, { ...ctx, marketId: 43n }), false);
  assert.equal(verifyTraceAttestation(publicKey, signature, { ...ctx, action: "sell" }), false);
  assert.equal(
    verifyTraceAttestation(publicKey, signature, {
      ...ctx,
      traceHash: Uint8Array.from({ length: 32 }, () => 0),
    }),
    false,
  );
  assert.equal(
    verifyTraceAttestation(publicKey, signature, {
      ...ctx,
      agent: "GCKBJQ6633JFYSFV6HHF2FQUN4QUX5PVE63PODYIKO2CE3RCXAF5NZCW",
    }),
    false,
  );
});

test("trace attestation verifies with real reasoning trace JSON hash offline", () => {
  const kp = keypair();
  const trace: ReasoningTrace = {
    agent: "trader",
    marketId: 10,
    action: "buy",
    reasoning: "Fair probability 0.65 exceeds market price 0.50 by 1500 bps",
    inputs: { p_fair: 0.65, p_market: 0.50 },
    timestamp: 1700000000,
  };

  const traceHash = hashTrace(trace);
  const ctx: TraceAttestationContext = {
    networkPassphrase: NETWORK_PASSPHRASE,
    registryId: REGISTRY_ID,
    agent: AGENT_ADDRESS,
    marketId: BigInt(trace.marketId!),
    action: trace.action,
    traceHash: Buffer.from(traceHash, "hex"),
  };

  const { publicKey, signature } = signTraceAttestation(kp, ctx);
  assert.equal(verifyTraceAttestation(publicKey, signature, ctx), true);

  // If trace JSON is modified, recomputed hash changes and verification fails
  const modifiedTrace = { ...trace, reasoning: "Fraudulent changed explanation" };
  const modifiedHash = hashTrace(modifiedTrace);
  assert.equal(
    verifyTraceAttestation(publicKey, signature, {
      ...ctx,
      traceHash: Buffer.from(modifiedHash, "hex"),
    }),
    false,
  );
});

test("multisig envelope collects signatures up to threshold", () => {
  const envelope = createMultisigEnvelope({
    payload: Buffer.from("transfer:100"),
    threshold: 2,
    expiresAt: 1_000,
  });

  const a = Keypair.random();
  const b = Keypair.random();

  assert.equal(envelope.status(500).collected, 0);
  assert.equal(envelope.status(500).ready, false);

  assert.equal(envelope.addSignature(a, 500), true);
  assert.equal(envelope.status(500).collected, 1);
  assert.equal(envelope.status(500).ready, false);

  assert.equal(envelope.addSignature(b, 500), true);
  const status = envelope.status(500);
  assert.equal(status.collected, 2);
  assert.equal(status.ready, true);
  assert.equal(status.threshold, 2);
});

test("multisig envelope rejects duplicate participant signatures", () => {
  const envelope = createMultisigEnvelope({
    payload: Buffer.from("transfer:100"),
    threshold: 2,
    expiresAt: 1_000,
  });
  const a = Keypair.random();

  assert.equal(envelope.addSignature(a, 500), true);
  assert.equal(envelope.addSignature(a, 500), false);
  assert.equal(envelope.status(500).collected, 1);
});

test("multisig envelope rejects expired envelopes", () => {
  const envelope = createMultisigEnvelope({
    payload: Buffer.from("transfer:100"),
    threshold: 1,
    expiresAt: 1_000,
  });
  const a = Keypair.random();

  assert.equal(envelope.addSignature(a, 1_001), false);
  assert.equal(envelope.status(1_001).expired, true);
  assert.equal(envelope.status(1_001).ready, false);
});

test("multisig envelope rejects altered payload envelopes", () => {
  const envelope = createMultisigEnvelope({
    payload: Buffer.from("transfer:100"),
    threshold: 1,
    expiresAt: 1_000,
  });
  const a = Keypair.random();
  assert.equal(envelope.addSignature(a, 500), true);

  // Altered payload no longer matches the bound payload hash
  assert.equal(
    envelope.verifyPayload(Buffer.from("transfer:999")),
    false,
  );
  assert.equal(envelope.verifyPayload(Buffer.from("transfer:100")), true);
});

test("multisig envelope status exposes counts without participant secrets", () => {
  const envelope = createMultisigEnvelope({
    payload: Buffer.from("transfer:100"),
    threshold: 2,
    expiresAt: 1_000,
  });
  const a = Keypair.random();
  assert.equal(envelope.addSignature(a, 500), true);

  const status = envelope.status(500);
  assert.equal(status.collected, 1);
  assert.equal(status.threshold, 2);
  assert.equal(status.ready, false);
  assert.equal(status.expired, false);

  // Status must not leak participant secrets or raw signature material
  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes(a.secret()), false);
  assert.equal(serialized.includes(a.publicKey()), false);
  assert.equal(serialized.includes("signature"), false);
});

const MANIFEST: DeploymentManifest = {
  networkPassphrase: NETWORK_PASSPHRASE,
  contracts: [
    {
      contractId: REGISTRY_ID,
      functions: [
        {
          name: "bind_key",
          args: [{ name: "public_key", type: "bytes" }],
        },
        {
          name: "submit_trace",
          args: [
            { name: "market_id", type: "u64" },
            { name: "action", type: "symbol" },
            { name: "trace_hash", type: "bytes" },
          ],
        },
      ],
    },
  ],
};

test("signer policy generation emits allowlist keyed by contract/function/arg hash", () => {
  const policy = generateSignerPolicy(MANIFEST);
  assert.equal(policy.entries.length, 2);

  const bind = policy.entries.find((e) => e.function === "bind_key");
  assert.ok(bind);
  assert.equal(bind!.contractId, REGISTRY_ID);
  assert.match(bind!.argHash, /^[0-9a-f]{64}$/);

  const submit = policy.entries.find((e) => e.function === "submit_trace");
  assert.ok(submit);
  assert.equal(submit!.contractId, REGISTRY_ID);
  assert.match(submit!.argHash, /^[0-9a-f]{64}$/);
  assert.notEqual(bind!.argHash, submit!.argHash);
});

test("signer policy diff renders added and removed entries deterministically", () => {
  const policy = generateSignerPolicy(MANIFEST);
  const diff = renderSignerPolicyDiff(policy, policy);
  assert.equal(diff.added.length, 0);
  assert.equal(diff.removed.length, 0);
});
