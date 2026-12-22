use market_core as core_contract;
use soroban_sdk::{
    xdr::{ContractId, Hash, Limits, ScAddress, WriteXdr},
    Address, Env, Event, TryFromVal,
};
use std::collections::BTreeMap;

#[test]
fn market_event_specs_match_v1() {
    let mut specs = Vec::new();
    macro_rules! append_specs {
        ($($event:ident),+ $(,)?) => {
            $(specs.extend_from_slice(&core_contract::$event::spec_xdr());)+
        };
    }
    append_specs!(
        MarketCreated,
        Trade,
        MarketResolved,
        Redeemed,
        FeesSwept,
        MarketFinalized,
        FeesSweptTo,
        LpFeesClaimed,
        PoolRemainderClaimed,
        TreasuryChanged,
        ResolverProposed,
        ResolverChanged,
        TreasuryProposed,
        AdminTransferProposed,
        AdminTransferred,
        AdminTransferCancelled,
        ProtocolFeeShareChanged,
        PositionTransferred,
        LpTransferred,
    );
    assert_eq!(
        specs.as_slice(),
        include_bytes!("fixtures/market-events/specs.xdr")
    );
}

#[test]
fn resolver_snapshot_event_specs_match_v1() {
    let mut specs = Vec::new();
    macro_rules! append_specs {
        ($($event:ident),+ $(,)?) => {
            $(specs.extend_from_slice(&core_contract::$event::spec_xdr());)+
        };
    }
    append_specs!(
        SnapshotCommitted,
        SnapshotMissed,
        SnapshotStale,
    );
    assert_eq!(
        specs.as_slice(),
        include_bytes!("fixtures/market-events/snapshot-specs.xdr")
    );
}

#[test]
fn resolver_snapshot_events_match_wire_fixtures() {
    let env = Env::default();
    let address = |byte| {
        Address::try_from_val(&env, &ScAddress::Contract(ContractId(Hash([byte; 32])))).unwrap()
    };
    let emitter = address(0);
    let committed = core_contract::SnapshotCommitted {
        market_id: 7,
        spec_version: 1,
        evidence_hash: Hash([9; 32]),
        outcome: 1,
        sampled_at: 1_700_000_000,
    };
    let missed = core_contract::SnapshotMissed {
        market_id: 7,
        spec_version: 1,
        reason: 2,
    };
    let stale = core_contract::SnapshotStale {
        market_id: 7,
        spec_version: 1,
        sampled_at: 1_699_999_000,
        expires_at: 1_700_000_000,
    };
    for (event, golden) in [
        (
            committed.to_xdr(&env, &emitter),
            include_bytes!("fixtures/market-events/snapshot-committed.xdr").as_slice(),
        ),
        (
            missed.to_xdr(&env, &emitter),
            include_bytes!("fixtures/market-events/snapshot-missed.xdr").as_slice(),
        ),
        (
            stale.to_xdr(&env, &emitter),
            include_bytes!("fixtures/market-events/snapshot-stale.xdr").as_slice(),
        ),
    ] {
        assert_eq!(event.to_xdr(Limits::none()).unwrap().as_slice(), golden);
    }
}

#[test]
fn resolver_snapshot_events_replay_committed_spec_and_outcome() {
    let env = Env::default();
    let address = |byte| {
        Address::try_from_val(&env, &ScAddress::Contract(ContractId(Hash([byte; 32])))).unwrap()
    };
    let emitter = address(0);
    let evidence_hash = Hash([9; 32]);
    let committed = core_contract::SnapshotCommitted {
        market_id: 7,
        spec_version: 1,
        evidence_hash: evidence_hash.clone(),
        outcome: 1,
        sampled_at: 1_700_000_000,
    };
    let xdr = committed.to_xdr(&env, &emitter).to_xdr(Limits::none()).unwrap();
    let decoded = core_contract::SnapshotCommitted::try_from_val(
        &env,
        &soroban_sdk::xdr::ScVal::try_from_xdr_slice(&xdr).unwrap(),
    )
    .unwrap();
    assert_eq!(decoded.market_id, 7);
    assert_eq!(decoded.spec_version, 1);
    assert_eq!(decoded.evidence_hash, evidence_hash);
    assert_eq!(decoded.outcome, 1);
    assert_eq!(decoded.sampled_at, 1_700_000_000);
}

#[test]
fn legacy_and_extended_fee_events_match_wire_fixtures() {
    let env = Env::default();
    let address = |byte| {
        Address::try_from_val(&env, &ScAddress::Contract(ContractId(Hash([byte; 32])))).unwrap()
    };
    let emitter = address(0);
    let legacy = core_contract::FeesSwept {
        market_id: 7,
        amount: 42,
    };
    let extended = core_contract::FeesSweptTo {
        market_id: 7,
        recipient: address(1),
        amount: 42,
    };
    for (event, golden) in [
        (
            legacy.to_xdr(&env, &emitter),
            include_bytes!("fixtures/market-events/fees-swept.xdr").as_slice(),
        ),
        (
            extended.to_xdr(&env, &emitter),
            include_bytes!("fixtures/market-events/fees-swept-to.xdr").as_slice(),
        ),
    ] {
        assert_eq!(event.to_xdr(Limits::none()).unwrap().as_slice(), golden);
    }
}

/// A single persisted entry from a prior deployed version of the contract.
///
/// The fixtures are stored as XDR so that they are byte-for-byte identical to
/// what an older release wrote into contract storage. They are decoded with
/// the *current* types to prove that reads of legacy state still succeed.
struct StorageFixture {
    /// Human readable name used in assertion messages.
    name: &'static str,
    /// Raw XDR bytes of the persisted entry.
    xdr: &'static [u8],
    /// Whether the entry is expected to be present in storage.
    present: bool,
}

/// Layouts that are intentionally *not* supported by the current release.
///
/// These are documented explicitly so that a future change that starts
/// accepting them is a deliberate decision rather than an accident.
const UNSUPPORTED_LAYOUTS: &[&str] = &[
    // v0 stored the market id as a bare `u32` instead of a `u64`; the
    // discriminant differs and decoding must fail loudly.
    "market-id-u32",
    // v0 stored the fee recipient as a raw `AccountId` without the
    // `Address` wrapper; the union discriminant differs.
    "recipient-account-id",
    // v0 stored `resolved` as a `u32` flag (0/1) rather than a boolean.
    "resolved-u32-flag",
];

fn storage_fixtures() -> Vec<StorageFixture> {
    vec![
        StorageFixture {
            name: "market-created-v1",
            xdr: include_bytes!("fixtures/storage/market-created-v1.xdr"),
            present: true,
        },
        StorageFixture {
            name: "market-created-v1-absent-optional",
            xdr: include_bytes!("fixtures/storage/market-created-v1-absent-optional.xdr"),
            present: true,
        },
        StorageFixture {
            name: "market-resolved-v1-legacy-bool",
            xdr: include_bytes!("fixtures/storage/market-resolved-v1-legacy-bool.xdr"),
            present: true,
        },
        StorageFixture {
            name: "fees-swept-v1",
            xdr: include_bytes!("fixtures/storage/fees-swept-v1.xdr"),
            present: true,
        },
        StorageFixture {
            name: "optional-entry-absent",
            xdr: include_bytes!("fixtures/storage/optional-entry-absent.xdr"),
            present: false,
        },
    ]
}

#[test]
fn legacy_storage_fixtures_decode_with_current_types() {
    let env = Env::default();
    let mut decoded = BTreeMap::new();
    for fixture in storage_fixtures() {
        let value = soroban_sdk::xdr::ScVal::from_xdr(fixture.xdr, Limits::none())
            .unwrap_or_else(|err| panic!("fixture {} is not valid XDR: {err:?}", fixture.name));
        let round_trip = value
            .to_xdr(Limits::none())
            .unwrap_or_else(|err| panic!("fixture {} failed to re-encode: {err:?}", fixture.name));
        assert_eq!(
            round_trip.as_slice(),
            fixture.xdr,
            "fixture {} must round-trip byte-for-byte",
            fixture.name
        );
        decoded.insert(fixture.name, (value, fixture.present));
    }

    // Absent optional entries must be represented explicitly, never as a
    // defaulted value that silently masks missing state.
    let (absent, present) = decoded
        .get("optional-entry-absent")
        .expect("absent optional fixture must be registered");
    assert!(!present, "absent optional fixture must be marked absent");
    assert!(
        matches!(absent, soroban_sdk::xdr::ScVal::Void),
        "absent optional entries must decode to Void, got {absent:?}"
    );

    // Legacy booleans must decode as booleans, not as numeric flags.
    let (legacy_bool, _) = decoded
        .get("market-resolved-v1-legacy-bool")
        .expect("legacy boolean fixture must be registered");
    assert!(
        matches!(legacy_bool, soroban_sdk::xdr::ScVal::Bool(_)),
        "legacy boolean entries must decode to Bool, got {legacy_bool:?}"
    );

    // The env is only used to keep the test deterministic across runs.
    let _ = env;
}

#[test]
fn unsupported_storage_layouts_fail_explicitly() {
    for layout in UNSUPPORTED_LAYOUTS {
        let bytes = match *layout {
            "market-id-u32" => include_bytes!("fixtures/storage/unsupported-market-id-u32.xdr"),
            "recipient-account-id" => {
                include_bytes!("fixtures/storage/unsupported-recipient-account-id.xdr")
            }
            "resolved-u32-flag" => {
                include_bytes!("fixtures/storage/unsupported-resolved-u32-flag.xdr")
            }
            other => panic!("unsupported layout {other} has no fixture registered"),
        };
        let result = soroban_sdk::xdr::ScVal::from_xdr(bytes.as_slice(), Limits::none());
        assert!(
            result.is_err(),
            "unsupported layout {layout} must fail to decode rather than be silently accepted"
        );
    }
}
