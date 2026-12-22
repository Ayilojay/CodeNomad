/**
 * Tests for the edge-after-uncertainty estimator.
 *
 * All tests use a fixed clock (now = 1_700_000_000 seconds) for byte-stable,
 * deterministic outputs. No wall-clock calls are made.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildEdgeReport,
  computeEdge,
  decideTradeWithEdge,
  estimateEdge,
  InvalidProbabilityError,
  StaleEstimateError,
  validateEstimateFreshness,
  type EdgePolicy,
  type EstimatedPrice,
  type FreshnessPolicy,
} from "./edge-estimator.js";

// ---------------------------------------------------------------------------
// Fixed-clock fixture
// ---------------------------------------------------------------------------

const NOW = 1_700_000_000; // seconds

function clock(): FreshnessPolicy {
  return { maxAgeSecs: 60, now: () => NOW };
}

function estimate(overrides: Partial<EstimatedPrice> = {}): EstimatedPrice {
  return {
    fairValueBps: 6000,
    uncertaintyBps: 200,
    estimatedAt: NOW - 30,
    source: "test:fixture",
    ...overrides,
  };
}

function edgePolicy(overrides: Partial<EdgePolicy> = {}): EdgePolicy {
  return {
    minNetEdgeBps: 500,
    effectiveFeeBps: 100,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// validateEstimateFreshness
// ---------------------------------------------------------------------------

test("validateEstimateFreshness: fresh estimate passes", () => {
  // 30 seconds old, within the 60-second window — must not throw.
  assert.doesNotThrow(() =>
    validateEstimateFreshness(estimate({ estimatedAt: NOW - 30 }), clock()),
  );
});

test("validateEstimateFreshness: stale estimate throws StaleEstimateError", () => {
  // 120 seconds old, exceeds the 60-second window.
  const policy: FreshnessPolicy = { maxAgeSecs: 60, now: () => NOW };
  let thrown: unknown;
  try {
    validateEstimateFreshness(estimate({ estimatedAt: NOW - 120 }), policy);
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof StaleEstimateError, "expected StaleEstimateError");
  assert.equal((thrown as StaleEstimateError).ageSecs, 120);
  assert.equal((thrown as StaleEstimateError).maxAgeSecs, 60);
});

test("validateEstimateFreshness: exactly at boundary is fresh", () => {
  // Age == maxAgeSecs: ageSecs (60) > maxAgeSecs (60) is false, so no throw.
  assert.doesNotThrow(() =>
    validateEstimateFreshness(estimate({ estimatedAt: NOW - 60 }), clock()),
  );
});

test("validateEstimateFreshness: future estimate (clock skew) is fresh", () => {
  // estimatedAt is 1 second in the future: ageSecs = -1, which is not > 60.
  assert.doesNotThrow(() =>
    validateEstimateFreshness(estimate({ estimatedAt: NOW + 1 }), clock()),
  );
});

test("validateEstimateFreshness: fairValueBps=0 is valid", () => {
  assert.doesNotThrow(() =>
    validateEstimateFreshness(estimate({ fairValueBps: 0 }), clock()),
  );
});

test("validateEstimateFreshness: fairValueBps=10000 is valid", () => {
  assert.doesNotThrow(() =>
    validateEstimateFreshness(estimate({ fairValueBps: 10000 }), clock()),
  );
});

test("validateEstimateFreshness: fairValueBps=-1 throws InvalidProbabilityError", () => {
  assert.throws(
    () => validateEstimateFreshness(estimate({ fairValueBps: -1 }), clock()),
    InvalidProbabilityError,
  );
});

test("validateEstimateFreshness: fairValueBps=10001 throws InvalidProbabilityError", () => {
  assert.throws(
    () => validateEstimateFreshness(estimate({ fairValueBps: 10001 }), clock()),
    InvalidProbabilityError,
  );
});

test("validateEstimateFreshness: uncertaintyBps=-1 throws InvalidProbabilityError", () => {
  assert.throws(
    () => validateEstimateFreshness(estimate({ uncertaintyBps: -1 }), clock()),
    InvalidProbabilityError,
  );
});

// ---------------------------------------------------------------------------
// computeEdge
// ---------------------------------------------------------------------------

test("computeEdge: sufficient YES edge", () => {
  // rawEdge = 6000 - 4500 = 1500; netEdge = 1500 - 200 - 100 = 1200 >= 500
  const e = computeEdge(
    estimate({ fairValueBps: 6000, uncertaintyBps: 200 }),
    4500,
    edgePolicy({ minNetEdgeBps: 500, effectiveFeeBps: 100 }),
  );
  assert.equal(e.rawEdgeBps, 1500);
  assert.equal(e.netEdgeBps, 1200);
  assert.equal(e.sufficient, true);
  assert.equal(e.direction, "Yes");
  assert.equal(e.uncertaintyBps, 200);
  assert.equal(e.feeCostBps, 100);
});

test("computeEdge: sufficient NO edge", () => {
  // rawEdge = 3000 - 4800 = -1800; absRaw = 1800; netEdge = 1800 - 100 - 100 = 1600 >= 500
  const e = computeEdge(
    estimate({ fairValueBps: 3000, uncertaintyBps: 100 }),
    4800,
    edgePolicy({ minNetEdgeBps: 500, effectiveFeeBps: 100 }),
  );
  assert.equal(e.rawEdgeBps, -1800);
  assert.equal(e.netEdgeBps, 1600);
  assert.equal(e.sufficient, true);
  assert.equal(e.direction, "No");
});

test("computeEdge: insufficient edge due to uncertainty", () => {
  // rawEdge = 5500 - 5000 = 500; netEdge = 500 - 400 - 100 = 0; 0 >= 100 is false
  const e = computeEdge(
    estimate({ fairValueBps: 5500, uncertaintyBps: 400 }),
    5000,
    edgePolicy({ minNetEdgeBps: 100, effectiveFeeBps: 100 }),
  );
  assert.equal(e.rawEdgeBps, 500);
  assert.equal(e.netEdgeBps, 0);
  assert.equal(e.sufficient, false);
  assert.equal(e.direction, undefined);
});

test("computeEdge: exactly at minNetEdgeBps threshold is sufficient", () => {
  // netEdge = 500 - 0 - 0 = 500; 500 >= 500 is true
  const e = computeEdge(
    estimate({ fairValueBps: 6000, uncertaintyBps: 0 }),
    5500,
    edgePolicy({ minNetEdgeBps: 500, effectiveFeeBps: 0 }),
  );
  assert.equal(e.netEdgeBps, 500);
  assert.equal(e.sufficient, true);
});

test("computeEdge: netEdge=0, minNetEdgeBps=0 → sufficient", () => {
  // netEdge = 100 - 50 - 50 = 0; 0 >= 0 is true
  const e = computeEdge(
    estimate({ fairValueBps: 5100, uncertaintyBps: 50 }),
    5000,
    edgePolicy({ minNetEdgeBps: 0, effectiveFeeBps: 50 }),
  );
  assert.equal(e.netEdgeBps, 0);
  assert.equal(e.sufficient, true);
});

test("computeEdge: adverse signal (netEdge negative) → not sufficient", () => {
  // netEdge = 50 - 300 - 100 = -350; -350 >= 500 is false
  const e = computeEdge(
    estimate({ fairValueBps: 5050, uncertaintyBps: 300 }),
    5000,
    edgePolicy({ minNetEdgeBps: 500, effectiveFeeBps: 100 }),
  );
  assert.ok(e.netEdgeBps < 0);
  assert.equal(e.sufficient, false);
});

// ---------------------------------------------------------------------------
// estimateEdge
// ---------------------------------------------------------------------------

test("estimateEdge: stale input throws before computing edge", () => {
  // 120 seconds old, exceeds the 60-second window — StaleEstimateError before edge math.
  assert.throws(
    () =>
      estimateEdge(
        estimate({ estimatedAt: NOW - 120 }),
        5000,
        clock(),
        edgePolicy(),
      ),
    StaleEstimateError,
  );
});

test("estimateEdge: confidence extreme uncertainty=0 bps", () => {
  // With zero uncertainty, netEdge = rawEdge - fee.
  // rawEdge = 6000 - 4000 = 2000; netEdge = 2000 - 0 - 100 = 1900.
  const e = estimateEdge(
    estimate({ fairValueBps: 6000, uncertaintyBps: 0, estimatedAt: NOW - 10 }),
    4000,
    { maxAgeSecs: 60, now: () => NOW },
    edgePolicy({ effectiveFeeBps: 100 }),
  );
  assert.equal(e.uncertaintyBps, 0);
  assert.equal(e.netEdgeBps, 1900);
});

test("estimateEdge: confidence extreme uncertainty=5000 bps", () => {
  // rawEdge = 6000 - 4000 = 2000; netEdge = 2000 - 5000 - 100 = -3100.
  const e = estimateEdge(
    estimate({ fairValueBps: 6000, uncertaintyBps: 5000, estimatedAt: NOW - 10 }),
    4000,
    { maxAgeSecs: 60, now: () => NOW },
    edgePolicy({ effectiveFeeBps: 100 }),
  );
  assert.equal(e.uncertaintyBps, 5000);
  assert.equal(e.netEdgeBps, 2000 - 5000 - 100);
});

// ---------------------------------------------------------------------------
// decideTradeWithEdge
// ---------------------------------------------------------------------------

test("decideTradeWithEdge: favorable signals produce buy", () => {
  // rawEdge = 6000 - 4000 = 2000; netEdge = 2000 - 200 - 100 = 1700 >= 500
  const decision = decideTradeWithEdge(
    { marketId: 1, question: "q", yesBps: 4000, closeTime: 0 },
    estimate({ fairValueBps: 6000, uncertaintyBps: 200, estimatedAt: NOW - 10 }),
    { maxAgeSecs: 60, now: () => NOW },
    edgePolicy({ minNetEdgeBps: 500, effectiveFeeBps: 100 }),
    10_000_000n,
  );
  assert.equal(decision.action, "buy");
  assert.equal(decision.outcome, "Yes");
  assert.equal(decision.collateralInStroops, 10_000_000n);
});

test("decideTradeWithEdge: adverse signals produce skip", () => {
  // rawEdge = 5100 - 5000 = 100; netEdge = 100 - 200 - 100 = -200 < 500
  const decision = decideTradeWithEdge(
    { marketId: 2, question: "q", yesBps: 5000, closeTime: 0 },
    estimate({ fairValueBps: 5100, uncertaintyBps: 200, estimatedAt: NOW - 10 }),
    { maxAgeSecs: 60, now: () => NOW },
    edgePolicy({ minNetEdgeBps: 500, effectiveFeeBps: 100 }),
    10_000_000n,
  );
  assert.equal(decision.action, "skip");
  assert.equal(decision.outcome, undefined);
});

test("decideTradeWithEdge: stale estimate throws StaleEstimateError", () => {
  // The function throws — callers must handle the error.
  assert.throws(
    () =>
      decideTradeWithEdge(
        { marketId: 3, question: "q", yesBps: 4000, closeTime: 0 },
        estimate({ estimatedAt: NOW - 120 }),
        { maxAgeSecs: 60, now: () => NOW },
        edgePolicy(),
        10_000_000n,
      ),
    StaleEstimateError,
  );
});

test("decideTradeWithEdge: insufficient edge produces skip with trace", () => {
  // rawEdge = 5200 - 5000 = 200; netEdge = 200 - 300 - 100 = -200 < 500
  const decision = decideTradeWithEdge(
    { marketId: 4, question: "q", yesBps: 5000, closeTime: 0 },
    estimate({ fairValueBps: 5200, uncertaintyBps: 300, estimatedAt: NOW - 5 }),
    { maxAgeSecs: 60, now: () => NOW },
    edgePolicy({ minNetEdgeBps: 500, effectiveFeeBps: 100 }),
    10_000_000n,
  );
  assert.equal(decision.action, "skip");
  // The trace must be embedded in the reasoning.
  assert.ok(
    decision.reasoning.includes("netEdge="),
    `expected trace in reasoning, got: ${decision.reasoning}`,
  );
});

test("decideTradeWithEdge: liquidity condition (zero tradeSizeStroops) produces skip", () => {
  // Even with a good edge, tradeSizeStroops=0n must produce skip.
  const decision = decideTradeWithEdge(
    { marketId: 5, question: "q", yesBps: 4000, closeTime: 0 },
    estimate({ fairValueBps: 7000, uncertaintyBps: 100, estimatedAt: NOW - 5 }),
    { maxAgeSecs: 60, now: () => NOW },
    edgePolicy({ minNetEdgeBps: 500, effectiveFeeBps: 100 }),
    0n,
  );
  assert.equal(decision.action, "skip");
});

// ---------------------------------------------------------------------------
// buildEdgeReport
// ---------------------------------------------------------------------------

test("buildEdgeReport: risk dimensions are computed and all named", () => {
  const report = buildEdgeReport(
    10,
    estimate({ fairValueBps: 7000, uncertaintyBps: 400, estimatedAt: NOW - 20 }),
    5000,
    { maxAgeSecs: 120, now: () => NOW },
    edgePolicy({ minNetEdgeBps: 300, effectiveFeeBps: 150 }),
    5_000_000n,
  );
  const dims = report.riskDimensions;
  assert.ok("drawdownBps" in dims, "missing drawdownBps");
  assert.ok("exposureBps" in dims, "missing exposureBps");
  assert.ok("slippageBps" in dims, "missing slippageBps");
  assert.ok("calibrationScore" in dims, "missing calibrationScore");
  assert.ok("executionCostBps" in dims, "missing executionCostBps");
  assert.equal(dims.drawdownBps, 400);
  assert.equal(dims.slippageBps, 150);
  assert.equal(dims.executionCostBps, 150);
});

test("buildEdgeReport: calibrationScore is 1 at uncertainty=0", () => {
  const report = buildEdgeReport(
    11,
    estimate({ fairValueBps: 7000, uncertaintyBps: 0, estimatedAt: NOW - 10 }),
    5000,
    { maxAgeSecs: 120, now: () => NOW },
    edgePolicy(),
    1_000_000n,
  );
  assert.equal(report.riskDimensions.calibrationScore, 1);
});

test("buildEdgeReport: calibrationScore is 0 at uncertainty>=5000", () => {
  const report = buildEdgeReport(
    12,
    estimate({ fairValueBps: 7000, uncertaintyBps: 5000, estimatedAt: NOW - 10 }),
    5000,
    { maxAgeSecs: 120, now: () => NOW },
    edgePolicy(),
    1_000_000n,
  );
  assert.equal(report.riskDimensions.calibrationScore, 0);

  // Also at uncertainty > 5000 — clamped to 0.
  const report2 = buildEdgeReport(
    12,
    estimate({ fairValueBps: 7000, uncertaintyBps: 8000, estimatedAt: NOW - 10 }),
    5000,
    { maxAgeSecs: 120, now: () => NOW },
    edgePolicy(),
    1_000_000n,
  );
  assert.equal(report2.riskDimensions.calibrationScore, 0);
});

test("buildEdgeReport: byte-stable output with fixed seed fixture", () => {
  // Fixture from the spec:
  // marketId=42, fairValueBps=6500, uncertaintyBps=300, feeBps=150,
  // estimatedAt=1699999940 (60s before now=1700000000), maxAgeSecs=120,
  // marketPriceBps=5000, minNetEdgeBps=500, tradeSizeStroops=10000000n
  //
  // rawEdge = 6500 - 5000 = 1500
  // netEdge = 1500 - 300 - 150 = 1050
  // sufficient = 1050 >= 500 = true
  const report = buildEdgeReport(
    42,
    {
      fairValueBps: 6500,
      uncertaintyBps: 300,
      estimatedAt: 1_699_999_940,
      source: "test:fixture",
    },
    5000,
    { maxAgeSecs: 120, now: () => 1_700_000_000 },
    { minNetEdgeBps: 500, effectiveFeeBps: 150 },
    10_000_000n,
  );

  assert.equal(report.edge.netEdgeBps, 1050);
  assert.equal(report.edge.sufficient, true);
  assert.equal(report.decision.action, "buy");
});

test("repeated runs with same fixed seed produce identical decisions", () => {
  const inputs = {
    market: { marketId: 7, question: "stable", yesBps: 4500, closeTime: 0 },
    est: estimate({ fairValueBps: 6500, uncertaintyBps: 150, estimatedAt: NOW - 15 }),
    freshness: { maxAgeSecs: 60, now: () => NOW },
    policy: edgePolicy({ minNetEdgeBps: 400, effectiveFeeBps: 80 }),
    size: 20_000_000n,
  } as const;

  const d1 = decideTradeWithEdge(
    inputs.market,
    inputs.est,
    inputs.freshness,
    inputs.policy,
    inputs.size,
  );
  const d2 = decideTradeWithEdge(
    inputs.market,
    inputs.est,
    inputs.freshness,
    inputs.policy,
    inputs.size,
  );

  assert.deepEqual(d1, d2);
  assert.equal(d1.action, "buy");
});
