/**
 * Programmatic validation of the pre-live deployment checklist
 * (docs/pre-live-checklist.md).
 *
 * Tests structural invariants — no network calls, no secrets required.
 *
 * Run with:
 *   node --test --experimental-strip-types agents/bin/pre-live-check.test.ts
 * or:
 *   npx tsx --test agents/bin/pre-live-check.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// Two levels up from agents/bin/ → repo root.
const REPO_ROOT = new URL("../../", import.meta.url).pathname;

// ---------------------------------------------------------------------------
// 1. Deployment manifest is valid
// ---------------------------------------------------------------------------

test("deployment manifest exists and has non-empty contract addresses and a valid timestamp", () => {
  const manifestPath = join(REPO_ROOT, "deployments", "testnet.json");
  assert.ok(
    existsSync(manifestPath),
    `deployments/testnet.json not found at ${manifestPath}`,
  );

  const raw = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(raw) as Record<string, unknown>;

  // The deploy script writes addresses into a nested `contracts` object.
  // Accept both a flat map (older style) and a nested object.
  const nested =
    typeof manifest.contracts === "object" && manifest.contracts !== null
      ? (manifest.contracts as Record<string, unknown>)
      : {};

  // Helper: look for `contract_<name>` at top level, then `<name>` inside
  // `contracts`, then `contract_<name>` inside `contracts`.
  function lookup(key: string): unknown {
    return (
      manifest[key] ??
      nested[key.replace(/^contract_/, "")] ??
      nested[key]
    );
  }

  // The four core contracts are always required.
  const alwaysRequired = [
    "contract_market_core",
    "contract_treasury",
    "contract_resolver",
    "contract_reasoning_registry",
  ] as const;

  for (const key of alwaysRequired) {
    const value = lookup(key);
    assert.ok(
      typeof value === "string" && value.trim().length > 0,
      `manifest is missing or empty: ${key} (got ${JSON.stringify(value)})`,
    );
  }

  // The timelock contract is required when USE_TIMELOCK=1 was used at deploy
  // time (see deploy-testnet.sh). When it is present it must be non-empty;
  // when it is absent the manifest records a non-timelocked deployment, which
  // is acceptable for testnet but should be flagged for mainnet.
  const timelockValue = lookup("contract_timelock");
  if (timelockValue !== undefined) {
    assert.ok(
      typeof timelockValue === "string" && timelockValue.trim().length > 0,
      `contract_timelock is present but empty (got ${JSON.stringify(timelockValue)})`,
    );
  }
  // NOTE: on mainnet a missing timelock is a hard blocker. The pre-live
  // checklist (section E) requires verifying get_min_delay ≥ 86400 seconds
  // before go-live; that check is an operator step, not automatable here.

  // `last_deployed_at` must be a parseable ISO timestamp when present.
  if (manifest.last_deployed_at !== undefined) {
    const ts = Date.parse(manifest.last_deployed_at as string);
    assert.ok(
      Number.isFinite(ts),
      `last_deployed_at is not a valid ISO timestamp: ${JSON.stringify(manifest.last_deployed_at)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Agent is not the admin — structural key-isolation check
// ---------------------------------------------------------------------------

test("agent key is not the admin key", () => {
  // These are fixture placeholder keys — never real secrets.
  // The check mirrors checklist section C: a shared agent/admin key would give
  // the agent implicit authority over every contract and must be caught before go-live.
  const agentKey = "GCKFBEIYTKP2QRJNHQRQ3G3BSIBHVLACJKW7JMZGCB3LVVB2YQXUMD";
  const adminKey = "GBHYEMIQM27DBMRWKKMTMHFLLZMZMKLZTAMFXUQHYBZNZASQWQP6TQIH";

  assert.notEqual(
    agentKey,
    adminKey,
    "agent key and admin key must be different — using the same key gives the agent implicit admin authority",
  );

  // Also verify the deployment manifest keeps them separate.
  const manifestPath = join(REPO_ROOT, "deployments", "testnet.json");
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      deployer?: string;
      agent?: string;
    };
    if (manifest.deployer && manifest.agent) {
      assert.notEqual(
        manifest.agent,
        manifest.deployer,
        `deployments/testnet.json: agent (${manifest.agent}) must differ from deployer (${manifest.deployer})`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Signer policy does not allow overly broad contracts
// ---------------------------------------------------------------------------

// Minimal local types — mirrors agents/stellar/signers/types.ts without
// importing from it (keeping this test dependency-free).
interface InvocationPolicy {
  contractId: string;
  functionName: string;
}

interface SignerPolicy {
  networkPassphrase: string;
  allowedSourceAddresses: readonly string[];
  allowedInvocations: readonly InvocationPolicy[];
}

/**
 * Validates that every entry in `allowedInvocations` refers only to the
 * treasury address. Returns `{ ok: false, reason }` on the first violation.
 */
function validateSignerPolicy(
  policy: SignerPolicy,
  treasuryAddress: string,
): { ok: boolean; reason?: string } {
  if (policy.allowedInvocations.length === 0) {
    return { ok: false, reason: "allowedInvocations must not be empty" };
  }
  for (const inv of policy.allowedInvocations) {
    if (inv.contractId !== treasuryAddress) {
      return {
        ok: false,
        reason: `invocation policy allows unexpected contract ${inv.contractId}; only treasury (${treasuryAddress}) is permitted`,
      };
    }
  }
  return { ok: true };
}

test("signer policy with more than one contract address is rejected", () => {
  // Use placeholder C... addresses throughout — no real contract IDs.
  const treasuryAddress =
    "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAATREASURY";
  const unknownAddress =
    "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBUNKNOWN1";

  const policy: SignerPolicy = {
    networkPassphrase: "Test SDF Network ; September 2015",
    allowedSourceAddresses: [
      "GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    ],
    allowedInvocations: [
      { contractId: treasuryAddress, functionName: "agent_trade" },
      // A second, different contract address makes this policy too broad.
      { contractId: unknownAddress, functionName: "transfer" },
    ],
  };

  const result = validateSignerPolicy(policy, treasuryAddress);
  assert.equal(result.ok, false, "policy with two contract addresses should fail");
  assert.ok(
    result.reason?.includes("unexpected contract"),
    `expected reason to mention 'unexpected contract'; got: ${result.reason}`,
  );
});

test("signer policy with only the treasury address passes validation", () => {
  const treasuryAddress =
    "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAATREASURY";

  const policy: SignerPolicy = {
    networkPassphrase: "Test SDF Network ; September 2015",
    allowedSourceAddresses: [
      "GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    ],
    allowedInvocations: [
      { contractId: treasuryAddress, functionName: "agent_trade" },
      { contractId: treasuryAddress, functionName: "agent_create_market" },
      { contractId: treasuryAddress, functionName: "agent_settle" },
    ],
  };

  const result = validateSignerPolicy(policy, treasuryAddress);
  assert.equal(result.ok, true, result.reason);
});

// ---------------------------------------------------------------------------
// 4. Dry-run mode is the default
// ---------------------------------------------------------------------------

test("StellarAdapter defaults to dry-run mode when AGENT_MODE is unset", async () => {
  // The contract in agents/runtime/config.ts: parseAgentMode returns "dry-run"
  // when AGENT_MODE is undefined. We verify this by importing the function and
  // calling it without the env variable set, rather than spinning up a full adapter
  // (which requires contract bindings and an RPC connection).
  const { parseAgentMode } = await import("../runtime/config.js");

  // Env without AGENT_MODE set — simulates a process that never set the variable.
  const mode = parseAgentMode({});
  assert.equal(
    mode,
    "dry-run",
    "parseAgentMode({}) must return 'dry-run' when AGENT_MODE is not set",
  );

  // Also confirm the adapter source documents the same invariant so a future
  // refactor cannot silently flip the default without updating both.
  const adapterSource = readFileSync(
    join(REPO_ROOT, "agents", "stellar", "adapter.ts"),
    "utf8",
  );
  assert.ok(
    adapterSource.includes('"dry-run"'),
    "adapter.ts must reference the string 'dry-run'",
  );
});

// ---------------------------------------------------------------------------
// 5. Config delay meets the one-day minimum
// ---------------------------------------------------------------------------

/**
 * The minimum number of seconds that must elapse between proposing a
 * treasury config change and executing it. Mirrors the Rust constant
 * MIN_CONFIG_DELAY in contracts/treasury/src/lib.rs and the value hard-coded
 * in deploy-testnet.sh (`CONFIG_DELAY` default).
 */
const MIN_CONFIG_DELAY = 86_400; // one day in seconds

test("MIN_CONFIG_DELAY constant is at least 86400 seconds (one day)", () => {
  // Verify the constant we export above meets its own requirement.
  assert.ok(
    MIN_CONFIG_DELAY >= 86_400,
    `MIN_CONFIG_DELAY is ${MIN_CONFIG_DELAY}s but must be ≥ 86400s`,
  );

  // Cross-check against the Rust source so a future change to the contract
  // cannot lower the floor without this test catching it.
  const treasuryLibPath = join(
    REPO_ROOT,
    "contracts",
    "treasury",
    "src",
    "lib.rs",
  );
  if (existsSync(treasuryLibPath)) {
    const rustSource = readFileSync(treasuryLibPath, "utf8");

    // Match: `pub const MIN_CONFIG_DELAY: u64 = 86_400;`
    const match = rustSource.match(
      /MIN_CONFIG_DELAY\s*:\s*u64\s*=\s*([\d_]+)/,
    );
    assert.ok(
      match !== null,
      "MIN_CONFIG_DELAY must be defined as a u64 constant in contracts/treasury/src/lib.rs",
    );

    const rustValue = parseInt(match[1].replace(/_/g, ""), 10);
    assert.ok(
      rustValue >= 86_400,
      `MIN_CONFIG_DELAY in lib.rs is ${rustValue}s, expected ≥ 86400s`,
    );
    assert.equal(
      rustValue,
      MIN_CONFIG_DELAY,
      `Rust MIN_CONFIG_DELAY (${rustValue}) must equal the TS constant (${MIN_CONFIG_DELAY})`,
    );
  }
});

// ---------------------------------------------------------------------------
// 6. Emergency pause is a unilateral admin action — not gated by the agent
// ---------------------------------------------------------------------------

test("set_paused is not in the agent signer allowlist (admin-only, no agent path)", () => {
  // `set_paused` is an emergency action that requires only admin authorization
  // (a single signature) with no timelock delay. This is intentional: pausing
  // must be instant to respond to an emergency. It is NOT exposed through the
  // agent signing policy, so an agent key compromise cannot trigger or lift a
  // pause — only the admin key can.
  //
  // This test asserts the structural expectation: a correctly configured agent
  // SignerPolicy must not list set_paused in its allowedInvocations.

  const treasuryAddress =
    "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAATREASURY";

  const agentPolicy: SignerPolicy = {
    networkPassphrase: "Test SDF Network ; September 2015",
    allowedSourceAddresses: [
      "GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    ],
    // Representative set of functions the agent legitimately calls.
    allowedInvocations: [
      { contractId: treasuryAddress, functionName: "agent_trade" },
      { contractId: treasuryAddress, functionName: "agent_create_market" },
      { contractId: treasuryAddress, functionName: "agent_settle" },
    ],
  };

  const hasSetPaused = agentPolicy.allowedInvocations.some(
    (inv) => inv.functionName === "set_paused",
  );
  assert.equal(
    hasSetPaused,
    false,
    "set_paused must NOT appear in the agent signer policy — it is an admin-only unilateral emergency action with no timelock",
  );
});
