import assert from "node:assert/strict";
import test from "node:test";
import {
  assertNoSubmit,
  filterMarket,
  filterMarkets,
  traceFilterResults,
  DEFAULT_FILTER_POLICY,
  type FilterReason,
  type FilterRejected,
  type FilterResult,
  type MarketCandidate,
  type MarketFilterPolicy,
} from "./market-filter.js";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

/** A fixed "current time" (unix seconds) used in every deterministic test. */
const FIXED_NOW = 1_700_000_000;

/** A base candidate that passes all DEFAULT_FILTER_POLICY checks when
 *  combined with a clock returning FIXED_NOW. */
const BASE_CANDIDATE: MarketCandidate = {
  marketId: 1,
  closeTime: FIXED_NOW + 7_200, // 2 hours from now — passes default 1-hour minimum
  reserveYes: 500_000_000n,
  reserveNo: 500_000_000n,
  yesBps: 5_000,
  feeBps: 100,
  impactBreakerBps: 200,
  resolutionMode: "signers",
  metaUri: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
  metadata: { title: "Test market", category: "Crypto" },
};

/** A clock that always returns FIXED_NOW (unix seconds). */
function fixedClock(): number {
  return FIXED_NOW;
}

/** Merge partial candidate overrides on top of BASE_CANDIDATE. */
function candidate(overrides: Partial<MarketCandidate> = {}): MarketCandidate {
  return { ...BASE_CANDIDATE, ...overrides };
}

/** Merge partial policy overrides on top of DEFAULT_FILTER_POLICY, always
 *  injecting the fixed clock so tests are deterministic. */
function policy(overrides: Partial<MarketFilterPolicy> = {}): MarketFilterPolicy {
  return { ...DEFAULT_FILTER_POLICY, now: fixedClock, ...overrides };
}

// ─── Table-driven tests for filterMarket ─────────────────────────────────────

interface FilterMarketCase {
  name: string;
  candidate: Partial<MarketCandidate>;
  policy: Partial<MarketFilterPolicy>;
  expectedAccepted: boolean;
  expectedReason?: FilterReason;
}

const TABLE: FilterMarketCase[] = [
  // ── Accept cases ──────────────────────────────────────────────────────────
  {
    name: "accepted: all checks pass with default policy",
    candidate: {},
    policy: {},
    expectedAccepted: true,
  },
  {
    name: "accepted: impactBreakerBps=0 with minImpactBreakerBps=0 (check disabled)",
    candidate: { impactBreakerBps: 0 },
    policy: { minImpactBreakerBps: 0 },
    expectedAccepted: true,
  },
  {
    name: "accepted: resolution mode 'unconfigured' when it IS in acceptedResolutionModes",
    candidate: { resolutionMode: "unconfigured" },
    policy: { acceptedResolutionModes: ["signers", "price", "unconfigured"] },
    expectedAccepted: true,
  },
  {
    name: "accepted: empty metaUri when requireMetaUri=false",
    candidate: { metaUri: "" },
    policy: { requireMetaUri: false },
    expectedAccepted: true,
  },
  {
    name: "accepted: category 'Crypto' in allowedCategories=['Crypto','Politics']",
    candidate: { metadata: { category: "Crypto" } },
    policy: { allowedCategories: ["Crypto", "Politics"] },
    expectedAccepted: true,
  },
  {
    name: "accepted: allowedCategories=[] means accept any category",
    candidate: { metadata: { category: "Sports" } },
    policy: { allowedCategories: [] },
    expectedAccepted: true,
  },
  {
    name: "accepted: market NOT in blockedMarketIds",
    candidate: { marketId: 42 },
    policy: { blockedMarketIds: [99, 100] },
    expectedAccepted: true,
  },

  // ── Reject cases ──────────────────────────────────────────────────────────
  {
    name: "rejected: horizon too short — closes in 1800s, min 3600s",
    candidate: { closeTime: FIXED_NOW + 1_800 },
    policy: {},
    expectedAccepted: false,
    expectedReason: "horizon_too_short",
  },
  {
    name: "rejected: horizon too long — maxHorizonSecs=86400, closes in 200000s",
    candidate: { closeTime: FIXED_NOW + 200_000 },
    policy: { maxHorizonSecs: 86_400 },
    expectedAccepted: false,
    expectedReason: "horizon_too_long",
  },
  {
    name: "rejected: insufficient liquidity — reserves below minLiquidityStroops",
    candidate: { reserveYes: 100n, reserveNo: 100n },
    policy: { minLiquidityStroops: 1_000_000_000n },
    expectedAccepted: false,
    expectedReason: "insufficient_liquidity",
  },
  {
    name: "rejected: breaker too tight — impactBreakerBps=50, minImpactBreakerBps=100",
    candidate: { impactBreakerBps: 50 },
    policy: { minImpactBreakerBps: 100 },
    expectedAccepted: false,
    expectedReason: "breaker_too_tight",
  },
  {
    name: "rejected: impactBreakerBps=0 with minImpactBreakerBps=1 (zero treated as disabled = too tight)",
    candidate: { impactBreakerBps: 0 },
    policy: { minImpactBreakerBps: 1 },
    expectedAccepted: false,
    expectedReason: "breaker_too_tight",
  },
  {
    name: "rejected: resolution mode 'unconfigured' when not in acceptedResolutionModes",
    candidate: { resolutionMode: "unconfigured" },
    policy: { acceptedResolutionModes: ["signers", "price"] },
    expectedAccepted: false,
    expectedReason: "resolution_mode_rejected",
  },
  {
    name: "rejected: missing metaUri when requireMetaUri=true",
    candidate: { metaUri: "" },
    policy: { requireMetaUri: true },
    expectedAccepted: false,
    expectedReason: "missing_metadata",
  },
  {
    name: "rejected: category 'Sports' not in allowedCategories=['Crypto','Politics']",
    candidate: { metadata: { category: "Sports" } },
    policy: { allowedCategories: ["Crypto", "Politics"] },
    expectedAccepted: false,
    expectedReason: "category_not_allowed",
  },
  {
    name: "rejected: market in blockedMarketIds",
    candidate: { marketId: 7 },
    policy: { blockedMarketIds: [7, 8, 9] },
    expectedAccepted: false,
    expectedReason: "market_blocked",
  },
  {
    name: "rejected: blocklist check before horizon — blocklist takes priority",
    // This candidate also has a too-short horizon, but the blocklist fires first.
    candidate: { marketId: 55, closeTime: FIXED_NOW + 60 },
    policy: { blockedMarketIds: [55] },
    expectedAccepted: false,
    expectedReason: "market_blocked",
  },
];

for (const tc of TABLE) {
  test(tc.name, () => {
    const result = filterMarket(candidate(tc.candidate), policy(tc.policy));
    assert.equal(result.accepted, tc.expectedAccepted, `accepted mismatch — trace: ${result.trace}`);
    if (!result.accepted && tc.expectedReason !== undefined) {
      assert.equal(
        result.reason,
        tc.expectedReason,
        `reason mismatch — got "${result.reason}", expected "${tc.expectedReason}" — trace: ${result.trace}`,
      );
    }
    // Every result must carry marketId and a non-empty trace string.
    assert.equal(result.marketId, (tc.candidate.marketId ?? BASE_CANDIDATE.marketId));
    assert.ok(result.trace.length > 0, "trace must be non-empty");
    assert.ok(result.trace.includes(String(result.marketId)), "trace must include marketId");
  });
}

// ─── filterMarkets batch ──────────────────────────────────────────────────────

test("filterMarkets splits a mixed list into separate accepted and rejected arrays", () => {
  const p = policy();
  const candidates: MarketCandidate[] = [
    candidate({ marketId: 10 }),                                    // accepted
    candidate({ marketId: 11, closeTime: FIXED_NOW + 100 }),       // rejected: too short
    candidate({ marketId: 12 }),                                    // accepted
    candidate({ marketId: 13, resolutionMode: "unconfigured" }),   // rejected: mode
    candidate({ marketId: 14 }),                                    // accepted
  ];
  const { accepted, rejected } = filterMarkets(candidates, p);

  assert.equal(accepted.length, 3);
  assert.equal(rejected.length, 2);

  const acceptedIds = accepted.map((r) => r.marketId);
  assert.deepEqual(acceptedIds, [10, 12, 14]);
  assert.ok(accepted.every((r) => r.accepted === true));

  const rejectedIds = rejected.map((r) => r.marketId);
  assert.deepEqual(rejectedIds, [11, 13]);
  assert.ok(rejected.every((r) => r.accepted === false));

  assert.equal(rejected[0].reason, "horizon_too_short");
  assert.equal(rejected[1].reason, "resolution_mode_rejected");
});

test("filterMarkets returns empty arrays for an empty candidates list", () => {
  const { accepted, rejected } = filterMarkets([], policy());
  assert.deepEqual(accepted, []);
  assert.deepEqual(rejected, []);
});

// ─── assertNoSubmit ───────────────────────────────────────────────────────────

test("assertNoSubmit does not throw for an all-rejected array", () => {
  const { rejected } = filterMarkets(
    [
      candidate({ marketId: 20, closeTime: FIXED_NOW + 30 }),
      candidate({ marketId: 21, metaUri: "" }),
    ],
    policy(),
  );
  assert.ok(rejected.length > 0);
  assert.doesNotThrow(() => assertNoSubmit(rejected));
});

test("assertNoSubmit throws for a corrupted result with accepted:true in the rejected array", () => {
  // Manually forge an object that looks like FilterRejected but carries accepted:true,
  // simulating an unsafe cast or future refactor bug.
  const corrupted = [
    {
      accepted: true as unknown as false,
      marketId: 999,
      reason: "market_blocked" as FilterReason,
      trace: "market 999 REJECT [market_blocked]: forged",
    } satisfies FilterRejected,
  ];
  assert.throws(
    () => assertNoSubmit(corrupted),
    /assertNoSubmit.*corrupted.*999/,
    "assertNoSubmit must throw when it finds accepted:true in the rejected array",
  );
});

// ─── Invariant: rejected marketIds never appear in accepted list ──────────────

test("no-submit invariant: rejected markets never appear in the accepted list", () => {
  const candidates: MarketCandidate[] = [
    candidate({ marketId: 30 }),
    candidate({ marketId: 31, closeTime: FIXED_NOW + 10 }),  // rejected
    candidate({ marketId: 32 }),
    candidate({ marketId: 33, resolutionMode: "unconfigured" }), // rejected
    candidate({ marketId: 34, metaUri: "" }),                     // rejected
  ];
  const { accepted, rejected } = filterMarkets(candidates, policy());

  const acceptedIds = new Set(accepted.map((r) => r.marketId));
  for (const rej of rejected) {
    assert.ok(
      !acceptedIds.has(rej.marketId),
      `marketId ${rej.marketId} appears in both accepted and rejected`,
    );
  }
});

// ─── traceFilterResults ───────────────────────────────────────────────────────

test("trace includes reason for each rejection", () => {
  const candidates: MarketCandidate[] = [
    candidate({ marketId: 40 }),
    candidate({ marketId: 41, closeTime: FIXED_NOW + 100 }),
    candidate({ marketId: 42, resolutionMode: "unconfigured" }),
  ];
  const results: FilterResult[] = candidates.map((c) => filterMarket(c, policy()));
  const trace = traceFilterResults(results);

  // Accepted market appears.
  assert.ok(trace.includes("ACCEPT"), "trace must include ACCEPT");
  assert.ok(trace.includes("40"), "trace must include marketId 40");

  // Each rejection has its reason code and marketId in the trace output.
  assert.ok(trace.includes("horizon_too_short"), "trace must include horizon_too_short reason");
  assert.ok(trace.includes("41"), "trace must include marketId 41");
  assert.ok(trace.includes("resolution_mode_rejected"), "trace must include resolution_mode_rejected reason");
  assert.ok(trace.includes("42"), "trace must include marketId 42");
});

test("traceFilterResults returns a placeholder for an empty input", () => {
  const trace = traceFilterResults([]);
  assert.ok(trace.length > 0);
  assert.ok(trace.includes("no markets"), "empty trace should indicate no markets were evaluated");
});

// ─── Deterministic clock injection ───────────────────────────────────────────

test("deterministic clock injection: horizon check uses injected clock not wall clock", () => {
  // Market closes 5000s after FIXED_NOW, which satisfies the default 3600s minimum.
  const c = candidate({ marketId: 50, closeTime: FIXED_NOW + 5_000 });

  // With the fixed clock, the horizon is 5000s — accepted.
  const withFixed = filterMarket(c, policy({ now: fixedClock }));
  assert.equal(withFixed.accepted, true, "should be accepted with fixed clock at FIXED_NOW");

  // With a clock 2000s later than FIXED_NOW, the horizon shrinks to 3000s — rejected.
  const laterClock = (): number => FIXED_NOW + 2_000;
  const withLater = filterMarket(c, policy({ now: laterClock }));
  assert.equal(withLater.accepted, false, "should be rejected when the clock advances past the horizon");
  if (!withLater.accepted) {
    assert.equal(withLater.reason, "horizon_too_short");
  }
});

// ─── Statelessness / restart safety ──────────────────────────────────────────

test("process restart: filter is stateless — same candidate produces same result on re-run", () => {
  const c = candidate({ marketId: 60 });
  const p = policy();

  const first = filterMarket(c, p);
  const second = filterMarket(c, p);

  assert.deepEqual(first, second, "repeated calls with identical inputs must produce identical results");
});

// ─── Trace content: marketId and reason code included ────────────────────────

test("every rejection trace includes the marketId and the reason code", () => {
  const reasons: Array<{ c: Partial<MarketCandidate>; p: Partial<MarketFilterPolicy>; reason: FilterReason }> = [
    { c: { closeTime: FIXED_NOW + 100 }, p: {}, reason: "horizon_too_short" },
    { c: { closeTime: FIXED_NOW + 200_000 }, p: { maxHorizonSecs: 86_400 }, reason: "horizon_too_long" },
    { c: { reserveYes: 1n, reserveNo: 1n }, p: { minLiquidityStroops: 1_000_000n }, reason: "insufficient_liquidity" },
    { c: { impactBreakerBps: 10 }, p: { minImpactBreakerBps: 100 }, reason: "breaker_too_tight" },
    { c: { resolutionMode: "unconfigured" }, p: {}, reason: "resolution_mode_rejected" },
    { c: { metaUri: "" }, p: {}, reason: "missing_metadata" },
    { c: { metadata: { category: "X" } }, p: { allowedCategories: ["A", "B"] }, reason: "category_not_allowed" },
    { c: { marketId: 77 }, p: { blockedMarketIds: [77] }, reason: "market_blocked" },
  ];

  for (const { c: cOverrides, p: pOverrides, reason } of reasons) {
    const c = candidate(cOverrides);
    const p = policy(pOverrides);
    const result = filterMarket(c, p);
    assert.equal(result.accepted, false, `expected rejection for reason ${reason}`);
    if (!result.accepted) {
      assert.equal(result.reason, reason);
      assert.ok(
        result.trace.includes(String(result.marketId)),
        `trace for "${reason}" must include marketId ${result.marketId}`,
      );
      assert.ok(
        result.trace.includes(reason),
        `trace for "${reason}" must include the reason code`,
      );
    }
  }
});

// ─── Credential redaction in acceptance traces ────────────────────────────────

test("acceptance trace does not leak credential-like metaUri patterns", () => {
  // A metaUri that embeds something resembling a credential value.
  const suspiciousUri = "ipfs://example?api_key=supersecrettoken123";
  const c = candidate({ metaUri: suspiciousUri });
  const result = filterMarket(c, policy());
  assert.equal(result.accepted, true);
  // The raw secret value must not appear verbatim in the trace.
  assert.ok(
    !result.trace.includes("supersecrettoken123"),
    "acceptance trace must not contain the raw credential value",
  );
});
