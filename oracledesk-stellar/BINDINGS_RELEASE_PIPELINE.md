# Bindings Release Pipeline

This document describes how generated contract bindings are produced, checked in, and consumed by the browser-safe SDK package.

## Source of truth

- Generated bindings are the interface source of truth for the SDK.
- Generated types must stay aligned with the checked-in WASM specs. Do not hand-edit generated type definitions; regenerate them from the checked-in specs instead.
- Any change to a WASM spec requires regenerating bindings and updating the parity fixtures in the same change.

## Browser-safe SDK package

The SDK package is versioned and browser-compatible. It extracts typed quote, deadline, slippage, and outcome utilities while retaining generated bindings as the interface source of truth.

### Typed errors

Invalid inputs must surface typed errors rather than unsafe success defaults. Quote, deadline, slippage, and outcome helpers should reject invalid boundaries explicitly (for example, negative amounts, expired deadlines, or out-of-range slippage) instead of returning a default success value.

### Parity fixtures

Parity fixtures compare client quotes and serialization against the corresponding contract behavior, including:

- rounding behavior
- invalid-input boundaries

Fixtures must be deterministic and runnable without live network access.

## Minimal browser-safe usage example

```ts
import {
  quote,
  validateDeadline,
  applySlippage,
  resolveOutcome,
} from "@oracledesk/sdk";

// Quote using generated bindings as the interface source of truth.
const q = quote({ amountIn: 1_000n, reserveIn: 10_000n, reserveOut: 20_000n });

// Validate a deadline before submitting a transaction.
validateDeadline({ deadline: 1_700_000_000n, now: 1_699_999_000n });

// Apply slippage with explicit bounds.
const minOut = applySlippage({ amountOut: q.amountOut, slippageBps: 50 });

// Resolve an outcome without unsafe success defaults.
const outcome = resolveOutcome({ status: "success", amountOut: minOut });
```

## Build and test without live network access

Run the focused package build and tests locally; no live network access is required because parity fixtures are deterministic:

```sh
# Build the browser-safe SDK package
npm --workspace @oracledesk/sdk run build

# Run focused package tests (parity fixtures, rounding, invalid-input boundaries)
npm --workspace @oracledesk/sdk test
```

### External prerequisites

- Node.js and the package manager version pinned by the repository.
- Checked-in WASM specs present in the repository for binding regeneration.
- No live network access is required for build or tests.

## Validation

- Regenerate bindings from checked-in WASM specs and confirm generated types are aligned.
- Run the focused SDK package build and tests.
- Exercise quote, deadline, slippage, and outcome helpers against deterministic parity fixtures (or localnet when available).
