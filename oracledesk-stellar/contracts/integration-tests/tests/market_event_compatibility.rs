use market_core as core_contract;
use soroban_sdk::{
    xdr::{ContractId, Hash, Limits, ScAddress, WriteXdr},
    Address, Env, Event, TryFromVal,
};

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
