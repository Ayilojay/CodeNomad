//! Stateful system model.
//!
//!     cargo test -p integration-tests --test system_model
//!
//! `capital` is a reference model of the treasury's two capital measures:
//! lifetime spend per market (`max_market`, never freed) and current net
//! exposure (`max_net_exposure`, freed by sells and settlement). It rebuilds
//! both from canonical contract events alone and is compared, after every
//! operation, with what the contracts stored on chain. See
//! `docs/system-model.md`, "Capital reconciliation".

mod capital;

/// Market-level wasm/Python trace harness; see the `market-trace` feature.
#[cfg(feature = "market-trace")]
mod market_trace;
