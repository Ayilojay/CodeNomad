//! The canonical event journal: what an indexer stores and the model replays.
//!
//! Amounts are integers in the collateral's smallest unit and are written as
//! decimal strings, so no JSON reader can round them.

use serde::{Deserialize, Serialize};

pub const SCHEMA_VERSION: u32 = 1;

/// `i128` as a decimal string.
pub mod amount {
    use serde::{de::Error, Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(v: &i128, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(v)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<i128, D::Error> {
        String::deserialize(d)?.parse().map_err(D::Error::custom)
    }
}

/// Exact decimal rendering with 7 places.
pub fn units(v: i128) -> String {
    let abs = v.unsigned_abs();
    format!(
        "{}{}.{:07}",
        if v < 0 { "-" } else { "" },
        abs / 10_000_000,
        abs % 10_000_000
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Side {
    Yes,
    No,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Resolution {
    Yes,
    No,
    Void,
}

/// One contract event. `core` is the market-core that emitted it and
/// `treasury` the treasury that did. Treasury events carry no core address, so
/// the replay takes it from the market-core event they follow.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case", deny_unknown_fields)]
pub enum Event {
    // --- collateral token -------------------------------------------------
    Transfer {
        from: String,
        to: String,
        #[serde(with = "amount")]
        amount: i128,
    },
    // --- market-core ------------------------------------------------------
    MarketCreated {
        core: String,
        market: u64,
        creator: String,
        #[serde(with = "amount")]
        seed: i128,
        yes_bps: u32,
    },
    Trade {
        core: String,
        market: u64,
        trader: String,
        side: Side,
        is_buy: bool,
        #[serde(with = "amount")]
        collateral: i128,
        #[serde(with = "amount")]
        shares: i128,
    },
    MarketResolved {
        core: String,
        market: u64,
        resolution: Resolution,
    },
    Redeemed {
        core: String,
        market: u64,
        holder: String,
        #[serde(with = "amount")]
        payout: i128,
    },
    PoolRemainderClaimed {
        core: String,
        market: u64,
        creator: String,
        #[serde(with = "amount")]
        payout: i128,
    },
    LpFeesClaimed {
        core: String,
        market: u64,
        creator: String,
        #[serde(with = "amount")]
        amount: i128,
    },
    FeesSweptTo {
        core: String,
        market: u64,
        recipient: String,
        #[serde(with = "amount")]
        amount: i128,
    },
    PositionTransferred {
        core: String,
        market: u64,
        from: String,
        to: String,
        side: Side,
        #[serde(with = "amount")]
        amount: i128,
    },
    LpTransferred {
        core: String,
        market: u64,
        from: String,
        to: String,
    },
    // --- treasury ---------------------------------------------------------
    TradeAuthorized {
        treasury: String,
        market: u64,
        #[serde(with = "amount")]
        amount: i128,
        #[serde(with = "amount")]
        market_total: i128,
    },
    NetExposureUpdated {
        treasury: String,
        market: u64,
        #[serde(with = "amount")]
        net_market: i128,
        #[serde(with = "amount")]
        net_total: i128,
    },
    MarketMigrated {
        treasury: String,
        market: u64,
        successor: String,
    },
    /// `ConfigExecuted`: the market-core in force from here on.
    ConfigExecuted { treasury: String, core: String },
    /// Moves no treasury capital. Kept so event indexes stay contiguous.
    Other { contract: String, name: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    pub index: u32,
    #[serde(flatten)]
    pub event: Event,
}

/// Every event of one successful transaction. `event_count` is the number the
/// ledger reports, so a dropped event is detectable without other evidence.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Tx {
    pub ledger: u32,
    pub tx_index: u32,
    pub tx_hash: String,
    pub event_count: u32,
    pub events: Vec<Record>,
}

impl Tx {
    /// Identity of the operation recorded by event `index`. Derived only from
    /// ledger coordinates, so every indexer names it the same way.
    pub fn op_id(&self, index: u32) -> String {
        format!("{}/{}/{}", self.ledger, self.tx_hash, index)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Journal {
    pub schema_version: u32,
    /// Last ledger the journal covers, whether or not it held any events.
    pub through_ledger: u32,
    pub transactions: Vec<Tx>,
}

/// FNV-1a over the canonical JSON. Detects accidental corruption and changed
/// content; it is not a defence against a deliberate forger.
pub fn digest<T: Serialize>(value: &T) -> String {
    let bytes = serde_json::to_vec(value).expect("journal types serialize");
    let hash = bytes.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{hash:016x}")
}
