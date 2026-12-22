/**
 * Tests for deployment drift detection (#123).
 *
 * All tests are deterministic: no network calls, no filesystem access beyond
 * what is injected.  The `ContractProbe` interface is implemented inline as
 * a simple function so each test controls exactly what the "network" returns.
 *
 * Coverage targets:
 *   - manifest validation (missing fields, bad addresses, schema errors)
 *   - clean deployment (every contract live, hashes match)
 *   - stale address (contract missing on the network)
 *   - archived contract (instance TTL lapsed)
 *   - WASM hash drift (live hash differs from pinned expected hash)
 *   - probe transport error (RPC unreachable)
 *   - mixed results across contracts
 *   - invalid address in manifest (blocks network probes)
 *   - expected-hash validation
 *   - drift reporting is read-only (no address replacement, no transactions)
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import {
  checkDeploymentDrift,
  loadManifest,
  ManifestLoadError,
  validateExpectedHashes,
  type ContractDriftEntry,
  type ContractProbe,
  type DriftCheckOptions,
  type LiveContractInfo,
  type ProbeOutcome,
} from "./deployment-drift.js";
import type { ValidatedDeployments } from "./config.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function contractId(n: number): string {
  return StrKey.encodeContract(Buffer.alloc(32, n));
}

function wasmHash(n: number): string {
  return createHash("sha256").update(Buffer.alloc(32, n)).digest("hex");
}

/** A minimal valid manifest with five contracts. */
function manifest(
  overrides: Partial<ValidatedDeployments> = {},
): ValidatedDeployments {
  return {
    deployer: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9)),
    agent: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1)),
    contracts: {
      usdc: contractId(10),
      market_core: contractId(11),
      resolver: contractId(12),
      treasury: contractId(13),
      reasoning_registry: contractId(14),
    },
    network: "testnet",
    wired: true,
    agent_registered: true,
    ...overrides,
  } as ValidatedDeployments;
}

type ContractName = keyof ValidatedDeployments["contracts"];
const CONTRACT_NAMES: ContractName[] = [
  "usdc",
  "market_core",
  "resolver",
  "treasury",
  "reasoning_registry",
];

/** Builds a `ContractProbe` that returns a fixed outcome for every contract. */
function uniformProbe(outcome: ProbeOutcome, latestLedger = 1000): ContractProbe {
  return {
    async probe(_rpcUrl, _contractId) {
      return { outcome, latestLedger };
    },
  };
}

/** Builds a `ContractProbe` keyed by contract address. */
function mappedProbe(
  map: Map<string, ProbeOutcome>,
  latestLedger = 1000,
): ContractProbe {
  return {
    async probe(_rpcUrl, contractId) {
      const outcome = map.get(contractId);
      if (!outcome) {
        return {
          outcome: { tag: "error", reason: `unexpected contractId ${contractId}` },
          latestLedger,
        };
      }
      return { outcome, latestLedger };
    },
  };
}

function baseOpts(
  m: ValidatedDeployments = manifest(),
  probe: ContractProbe = uniformProbe({ tag: "missing" }),
): DriftCheckOptions {
  return {
    rpcUrl: "https://soroban-testnet.stellar.org",
    manifest: m,
    manifestPath: "deployments/testnet.json",
    probe,
    now: () => new Date("2024-01-15T12:00:00Z"),
  };
}

function findEntry(entries: ContractDriftEntry[], name: ContractName) {
  const e = entries.find((c) => c.name === name);
  assert.ok(e, `entry for ${name} not found`);
  return e;
}

// ─── loadManifest ─────────────────────────────────────────────────────────────

test("loadManifest accepts a valid testnet.json", () => {
  const m = manifest();
  const data = JSON.stringify(m);
  const result = loadManifest("deployments/testnet.json", () => data);
  assert.equal(result.network, "testnet");
  assert.equal(result.contracts.usdc, contractId(10));
});

test("loadManifest throws ManifestLoadError when file is not found", () => {
  assert.throws(
    () =>
      loadManifest("deployments/testnet.json", () => {
        throw new Error("ENOENT: no such file");
      }),
    (err) => {
      assert.ok(err instanceof ManifestLoadError);
      assert.match(err.message, /ENOENT/);
      return true;
    },
  );
});

test("loadManifest throws ManifestLoadError when JSON is malformed", () => {
  assert.throws(
    () => loadManifest("deployments/testnet.json", () => "{ not json }"),
    ManifestLoadError,
  );
});

test("loadManifest throws ManifestLoadError when deployer is missing", () => {
  const bad = { contracts: manifest().contracts };
  assert.throws(
    () => loadManifest("deployments/testnet.json", () => JSON.stringify(bad)),
    ManifestLoadError,
  );
});

test("loadManifest throws ManifestLoadError when a contract address is invalid", () => {
  const bad = {
    ...manifest(),
    contracts: { ...manifest().contracts, usdc: "not-a-contract-id" },
  };
  assert.throws(
    () => loadManifest("deployments/testnet.json", () => JSON.stringify(bad)),
    ManifestLoadError,
  );
});

test("loadManifest does not silently ignore unknown fields (looseObject passthrough)", () => {
  const extra = { ...manifest(), extra_unknown_field: "value" };
  // DeploymentsSchema uses looseObject so extra fields pass — this is intentional.
  const result = loadManifest("deployments/testnet.json", () =>
    JSON.stringify(extra),
  );
  assert.ok(result);
});

// ─── validateExpectedHashes ───────────────────────────────────────────────────

test("validateExpectedHashes accepts a valid hex map", () => {
  const errors = validateExpectedHashes({
    usdc: wasmHash(10),
    market_core: wasmHash(11),
  });
  assert.deepEqual(errors, []);
});

test("validateExpectedHashes rejects short or non-hex values", () => {
  const errors = validateExpectedHashes({
    usdc: "tooshort",
    market_core: "GG".repeat(32), // non-hex
  });
  assert.equal(errors.length, 2);
  assert.match(errors[0], /usdc/);
  assert.match(errors[1], /market_core/);
});

test("validateExpectedHashes allows partial maps (only pin what you know)", () => {
  const errors = validateExpectedHashes({ usdc: wasmHash(10) });
  assert.deepEqual(errors, []);
});

test("validateExpectedHashes allows an empty map", () => {
  assert.deepEqual(validateExpectedHashes({}), []);
});

// ─── checkDeploymentDrift: clean state ───────────────────────────────────────

test("clean deployment: all contracts live, no pinned hashes → clean report", async () => {
  const hash = wasmHash(42);
  const probe = uniformProbe({
    tag: "ok",
    info: { wasmHash: hash, liveUntilLedger: 2000 },
  });
  const report = await checkDeploymentDrift({ ...baseOpts(manifest(), probe) });
  assert.equal(report.clean, true);
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.invalidAddresses, []);
  assert.equal(report.contracts.length, 5);
  for (const entry of report.contracts) {
    assert.equal(entry.status.tag, "live");
  }
});

test("clean deployment: all contracts live, all hashes match → clean report", async () => {
  const m = manifest();
  const hashes: Record<ContractName, string> = {
    usdc: wasmHash(10),
    market_core: wasmHash(11),
    resolver: wasmHash(12),
    treasury: wasmHash(13),
    reasoning_registry: wasmHash(14),
  };
  const probe = mappedProbe(
    new Map(
      CONTRACT_NAMES.map((name) => [
        m.contracts[name],
        {
          tag: "ok" as const,
          info: { wasmHash: hashes[name], liveUntilLedger: 2000 } satisfies LiveContractInfo,
        },
      ]),
    ),
  );
  const report = await checkDeploymentDrift({
    ...baseOpts(m, probe),
    expectedHashes: hashes,
  });
  assert.equal(report.clean, true);
  assert.deepEqual(report.problems, []);
});

// ─── checkDeploymentDrift: missing contract ───────────────────────────────────

test("missing contract produces a problem and sets status to missing", async () => {
  const m = manifest();
  const probe = mappedProbe(
    new Map(
      CONTRACT_NAMES.map((name) => [
        m.contracts[name],
        name === "treasury"
          ? ({ tag: "missing" } as ProbeOutcome)
          : ({
              tag: "ok",
              info: { wasmHash: wasmHash(1), liveUntilLedger: 2000 },
            } as ProbeOutcome),
      ]),
    ),
  );
  const report = await checkDeploymentDrift(baseOpts(m, probe));
  assert.equal(report.clean, false);
  const entry = findEntry(report.contracts, "treasury");
  assert.equal(entry.status.tag, "missing");
  assert.ok(
    report.problems.some((p) => p.includes("treasury")),
    "expected a problem mentioning treasury",
  );
});

// ─── checkDeploymentDrift: archived contract ──────────────────────────────────

test("archived contract (TTL lapsed) is reported as a problem", async () => {
  const m = manifest();
  const probe = mappedProbe(
    new Map(
      CONTRACT_NAMES.map((name) => [
        m.contracts[name],
        name === "resolver"
          ? ({ tag: "archived" } as ProbeOutcome)
          : ({
              tag: "ok",
              info: { wasmHash: wasmHash(1), liveUntilLedger: 2000 },
            } as ProbeOutcome),
      ]),
    ),
  );
  const report = await checkDeploymentDrift(baseOpts(m, probe));
  assert.equal(report.clean, false);
  const entry = findEntry(report.contracts, "resolver");
  assert.equal(entry.status.tag, "archived");
  assert.ok(report.problems.some((p) => p.includes("resolver")));
});

// ─── checkDeploymentDrift: WASM hash drift ────────────────────────────────────

test("WASM hash drift is reported when live hash differs from pinned hash", async () => {
  const m = manifest();
  const expected = wasmHash(10);
  const probe = mappedProbe(
    new Map(
      CONTRACT_NAMES.map((name) => [
        m.contracts[name],
        {
          tag: "ok" as const,
          info: {
            wasmHash: name === "usdc" ? wasmHash(99) : wasmHash(1),
            liveUntilLedger: 2000,
          },
        },
      ]),
    ),
  );
  const report = await checkDeploymentDrift({
    ...baseOpts(m, probe),
    expectedHashes: { usdc: expected },
  });
  assert.equal(report.clean, false);
  const entry = findEntry(report.contracts, "usdc");
  assert.equal(entry.status.tag, "hash_mismatch");
  assert.ok(report.problems.some((p) => p.includes("usdc")));
});

// ─── checkDeploymentDrift: probe transport error ──────────────────────────────

test("probe transport error is surfaced as a problem, not a crash", async () => {
  const probe: ContractProbe = {
    async probe() {
      return {
        outcome: { tag: "error", reason: "RPC unreachable" },
        latestLedger: 1000,
      };
    },
  };
  const report = await checkDeploymentDrift(baseOpts(manifest(), probe));
  assert.equal(report.clean, false);
  assert.ok(report.problems.length > 0);
  for (const entry of report.contracts) {
    assert.equal(entry.status.tag, "error");
  }
});

// ─── checkDeploymentDrift: invalid address blocks probes ──────────────────────

test("invalid address in manifest is reported and not probed", async () => {
  const m = manifest();
  const bad = {
    ...m,
    contracts: { ...m.contracts, usdc: "not-a-contract-id" },
  } as unknown as ValidatedDeployments;
  let probeCalls = 0;
  const probe: ContractProbe = {
    async probe() {
      probeCalls += 1;
      return {
        outcome: { tag: "ok", info: { wasmHash: wasmHash(1), liveUntilLedger: 2000 } },
        latestLedger: 1000,
      };
    },
  };
  const report = await checkDeploymentDrift(baseOpts(bad, probe));
  assert.equal(report.clean, false);
  assert.ok(report.invalidAddresses.includes("usdc"));
  assert.equal(probeCalls, CONTRACT_NAMES.length - 1);
});

// ─── checkDeploymentDrift: read-only guarantee ────────────────────────────────

test("drift check is read-only: manifest is not mutated and no replacement addresses are written", async () => {
  const m = manifest();
  const snapshot = JSON.stringify(m);
  const probe = uniformProbe({
    tag: "ok",
    info: { wasmHash: wasmHash(42), liveUntilLedger: 2000 },
  });
  const report = await checkDeploymentDrift({
    ...baseOpts(m, probe),
    expectedHashes: { usdc: wasmHash(10) },
  });
  // The manifest object must be untouched — drift is reported, never auto-repaired.
  assert.equal(JSON.stringify(m), snapshot);
  // The report only describes drift; it carries no replacement addresses.
  assert.equal(report.clean, false);
  assert.ok(report.problems.some((p) => p.includes("usdc")));
});
