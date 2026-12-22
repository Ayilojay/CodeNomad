//! Trace metadata limits: canonical CIDs and bounded actions on every publish
//! path, no partial records after a rejection, and known-answer fixtures.
//!
//! Fixtures live in `docs/vectors/` and were computed outside this crate.

use super::{
    test::{bytes_to_vec, cid, register_market_core, setup},
    *,
};
use ed25519_dalek::Signer;
use serde_json::Value;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    xdr, Event as _,
};
use std::{collections::BTreeMap, vec::Vec as StdVec};

const MARKET: u64 = 7;

fn fixture(json: &str) -> Value {
    serde_json::from_str(json).unwrap()
}

fn metadata_fixture() -> Value {
    fixture(include_str!("../../../docs/vectors/trace-metadata-v1.json"))
}

fn unhex(value: &Value) -> StdVec<u8> {
    let text = value.as_str().unwrap();
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

fn hash(env: &Env, value: &Value) -> BytesN<32> {
    BytesN::from_array(env, &unhex(value).try_into().unwrap())
}

fn signature(env: &Env, value: &Value) -> BytesN<64> {
    BytesN::from_array(env, &unhex(value).try_into().unwrap())
}

fn hash_of(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

/// Every ledger entry with its TTL, so equality means nothing was written.
fn ledger(env: &Env) -> impl PartialEq + core::fmt::Debug {
    env.to_ledger_snapshot().ledger_entries
}

struct Key {
    secret: ed25519_dalek::SigningKey,
    public: BytesN<32>,
}

impl Key {
    fn new(env: &Env, seed: u8) -> Self {
        let secret = ed25519_dalek::SigningKey::from_bytes(&[seed; 32]);
        let public = BytesN::from_array(env, &secret.verifying_key().to_bytes());
        Self { secret, public }
    }

    fn sign(&self, env: &Env, message: &Bytes) -> BytesN<64> {
        BytesN::from_array(env, &self.secret.sign(&bytes_to_vec(message)).to_bytes())
    }

    fn bind_proof(&self, client: &ReasoningRegistryClient, agent: &Address) -> BytesN<64> {
        let env = &client.env;
        let message = env.as_contract(&client.address, || {
            ReasoningRegistry::key_bind_message(env, agent, &self.public)
        });
        self.sign(env, &message)
    }

    fn attest(
        &self,
        client: &ReasoningRegistryClient,
        agent: &Address,
        action: &TraceAction,
        trace_hash: &BytesN<32>,
    ) -> BytesN<64> {
        let env = &client.env;
        let message = env.as_contract(&client.address, || {
            ReasoningRegistry::trace_attestation_message(env, agent, MARKET, action, trace_hash)
        });
        self.sign(env, &message)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Path {
    Plain,
    Chained,
    Signed,
    ChainedSigned,
}

const PATHS: [Path; 4] = [
    Path::Plain,
    Path::Chained,
    Path::Signed,
    Path::ChainedSigned,
];

/// Registry with one active agent holding one signing key.
struct Fixture {
    env: Env,
    client: ReasoningRegistryClient<'static>,
    agent: Address,
    key: Key,
}

impl Fixture {
    fn new() -> Self {
        let (env, client, _, agent) = setup();
        client.register_agent(&agent);
        let key = Key::new(&env, 1);
        client.add_signing_key(&agent, &key.public, &key.bind_proof(&client, &agent));
        Self {
            env,
            client,
            agent,
            key,
        }
    }

    /// Publishes through `path`, extending the current chain head if chained.
    /// `Err(None)` is a host-level rejection such as missing authorization.
    fn publish(
        &self,
        path: Path,
        action: &TraceAction,
        trace_hash: &BytesN<32>,
        ipfs_cid: &String,
    ) -> Result<u64, Option<Error>> {
        let head = self.client.agent_chain_head(&self.agent);
        let (seq, prev) = (head.seq + 1, head.head_hash);
        let (c, agent, key) = (&self.client, &self.agent, &self.key);
        let sig = key.attest(c, agent, action, trace_hash);
        let result = match path {
            Path::Plain => c.try_publish_trace(agent, &MARKET, action, trace_hash, ipfs_cid),
            Path::Chained => c.try_publish_chained_trace(
                agent, &MARKET, action, trace_hash, ipfs_cid, &seq, &prev,
            ),
            Path::Signed => c.try_publish_trace_signed(
                agent,
                &MARKET,
                action,
                trace_hash,
                ipfs_cid,
                &key.public,
                &sig,
            ),
            Path::ChainedSigned => c.try_publish_chained_trace_signed(
                agent,
                &MARKET,
                action,
                trace_hash,
                ipfs_cid,
                &seq,
                &prev,
                &key.public,
                &sig,
            ),
        };
        match result {
            Ok(id) => Ok(id.unwrap()),
            Err(e) => Err(e.ok()),
        }
    }

    fn publish_batch(&self, manifest_cid: &String) -> Result<u64, Option<Error>> {
        match self.client.try_publish_trace_batch(
            &self.agent,
            &hash_of(&self.env, 1),
            &3,
            manifest_cid,
        ) {
            Ok(id) => Ok(id.unwrap()),
            Err(e) => Err(e.ok()),
        }
    }
}

// ── content references ───────────────────────────────────────────────────

#[test]
fn canonical_cids_are_stored_verbatim_on_every_path() {
    let vectors = metadata_fixture();
    for case in vectors["cid"]["valid"].as_array().unwrap() {
        let text = case["cid"].as_str().unwrap();
        assert_eq!(text.len(), MAX_CID_LEN as usize);
        for path in PATHS {
            let f = Fixture::new();
            let reference = String::from_str(&f.env, text);
            let id = f
                .publish(path, &TraceAction::Buy, &hash_of(&f.env, 1), &reference)
                .unwrap();
            assert_eq!(f.client.get_trace(&id).ipfs_cid, reference, "{path:?}");
        }
        let f = Fixture::new();
        let reference = String::from_str(&f.env, text);
        let id = f.publish_batch(&reference).unwrap();
        assert_eq!(f.client.get_batch(&id).manifest_cid, reference);
    }
}

#[test]
fn raw_cid_digest_equals_trace_hash() {
    let env = Env::default();
    let vectors = metadata_fixture();
    let content = vectors["cid"]["content"].as_str().unwrap();
    let digest: BytesN<32> = env
        .crypto()
        .sha256(&Bytes::from_slice(&env, content.as_bytes()))
        .into();
    assert_eq!(digest, hash(&env, &vectors["cid"]["trace_hash"]));
    assert_eq!(
        cid(&env, content),
        String::from_str(&env, vectors["cid"]["valid"][0]["cid"].as_str().unwrap())
    );
}

#[test]
fn malformed_or_oversized_cids_leave_no_records_on_any_path() {
    let f = Fixture::new();
    let vectors = metadata_fixture();
    let before = ledger(&f.env);
    for case in vectors["cid"]["invalid"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let expected = match case["error"].as_str().unwrap() {
            "EmptyCid" => Error::EmptyCid,
            "CidTooLong" => Error::CidTooLong,
            "InvalidCid" => Error::InvalidCid,
            other => panic!("unknown error {other}"),
        };
        let reference = String::from_str(&f.env, case["cid"].as_str().unwrap());
        for path in PATHS {
            assert_eq!(
                f.publish(path, &TraceAction::Buy, &hash_of(&f.env, 1), &reference),
                Err(Some(expected)),
                "{path:?}: {name}"
            );
            assert!(f.env.events().all().events().is_empty(), "{path:?}: {name}");
        }
        // An empty manifest keeps its original batch error.
        let expected = if expected == Error::EmptyCid {
            Error::InvalidBatch
        } else {
            expected
        };
        assert_eq!(
            f.publish_batch(&reference),
            Err(Some(expected)),
            "batch: {name}"
        );
        assert!(f.env.events().all().events().is_empty(), "batch: {name}");
    }
    assert_eq!(ledger(&f.env), before);
    assert_eq!(f.client.trace_count(), 0);
    assert_eq!(f.client.batch_count(), 0);
}

#[test]
fn non_utf8_cid_is_rejected() {
    let f = Fixture::new();
    let reference = String::from_bytes(&f.env, &[0xff; MAX_CID_LEN as usize]);
    assert_eq!(
        f.publish(
            Path::Plain,
            &TraceAction::Buy,
            &hash_of(&f.env, 1),
            &reference
        ),
        Err(Some(Error::InvalidCid))
    );
}

// ── actions ──────────────────────────────────────────────────────────────

#[test]
fn longest_action_is_accepted_and_indexed_on_every_path() {
    let name = "a".repeat(MAX_ACTION_LEN as usize);
    for path in PATHS {
        let f = Fixture::new();
        let action = TraceAction::Other(Symbol::new(&f.env, &name));
        let id = f
            .publish(path, &action, &hash_of(&f.env, 1), &cid(&f.env, "t"))
            .unwrap();
        assert_eq!(f.client.get_trace(&id).action, action);
        let page =
            f.client
                .traces_by_market_action(&MARKET, &String::from_str(&f.env, &name), &0, &1);
        assert_eq!(page.entries.get(0).unwrap().trace_id, id, "{path:?}");
    }
}

/// An over-long action has no encoding, so no transaction can carry one.
#[test]
fn action_over_the_limit_cannot_be_encoded() {
    let limit = MAX_ACTION_LEN as usize;
    assert!(xdr::ScSymbol::try_from("a".repeat(limit)).is_ok());
    assert!(xdr::ScSymbol::try_from("a".repeat(limit + 1)).is_err());
}

#[test]
fn empty_or_shadowing_actions_leave_no_records_on_any_path() {
    let f = Fixture::new();
    let reference = cid(&f.env, "t");
    let before = ledger(&f.env);
    for (name, expected) in [
        ("", Error::EmptyAction),
        ("buy", Error::UseCanonicalAction),
        ("claim_remainder", Error::UseCanonicalAction),
    ] {
        let action = TraceAction::Other(Symbol::new(&f.env, name));
        for path in PATHS {
            assert_eq!(
                f.publish(path, &action, &hash_of(&f.env, 1), &reference),
                Err(Some(expected)),
                "{path:?}: {name:?}"
            );
        }
    }
    assert_eq!(ledger(&f.env), before);
}

// ── authorization ────────────────────────────────────────────────────────

#[test]
fn unauthorized_writes_leave_no_records() {
    let f = Fixture::new();
    let (env, client, agent) = (&f.env, &f.client, &f.agent);
    let reference = cid(env, "t");
    let consumer = Address::generate(env);
    client.register_consumer(&consumer);
    let id = f
        .publish(Path::Plain, &TraceAction::Buy, &hash_of(env, 1), &reference)
        .unwrap();
    let new_key = Key::new(env, 2);
    let proof = new_key.bind_proof(client, agent);

    env.set_auths(&[]);
    let before = ledger(env);
    for path in PATHS {
        // `None`: refused by the host's auth check, not a contract error.
        assert_eq!(
            f.publish(path, &TraceAction::Buy, &hash_of(env, 2), &reference),
            Err(None),
            "{path:?}"
        );
    }
    assert_eq!(f.publish_batch(&reference), Err(None));
    assert!(client.try_consume_trace(&consumer, &id).is_err());
    assert!(client
        .try_add_signing_key(agent, &new_key.public, &proof)
        .is_err());
    assert!(client.try_retire_signing_key(agent, &f.key.public).is_err());
    assert_eq!(ledger(env), before);
    assert!(!client.is_consumed(&id));
}

#[test]
fn unregistered_agents_and_consumers_leave_no_records() {
    let mut f = Fixture::new();
    let reference = cid(&f.env, "t");
    let id = f
        .publish(
            Path::Plain,
            &TraceAction::Buy,
            &hash_of(&f.env, 1),
            &reference,
        )
        .unwrap();
    f.agent = Address::generate(&f.env);
    let new_key = Key::new(&f.env, 2);

    let before = ledger(&f.env);
    for path in PATHS {
        assert_eq!(
            f.publish(path, &TraceAction::Buy, &hash_of(&f.env, 2), &reference),
            Err(Some(Error::AgentNotRegistered)),
            "{path:?}"
        );
    }
    assert_eq!(
        f.publish_batch(&reference),
        Err(Some(Error::AgentNotRegistered))
    );
    assert_eq!(
        f.client.try_add_signing_key(
            &f.agent,
            &new_key.public,
            &new_key.bind_proof(&f.client, &f.agent)
        ),
        Err(Ok(Error::AgentNotRegistered))
    );
    assert_eq!(
        f.client.try_consume_trace(&f.agent, &id),
        Err(Ok(Error::Unauthorized))
    );
    assert_eq!(ledger(&f.env), before);
}

#[test]
fn bad_signatures_leave_no_records() {
    let f = Fixture::new();
    let (env, client, agent) = (&f.env, &f.client, &f.agent);
    let (signed, other) = (hash_of(env, 1), hash_of(env, 2));
    let action = TraceAction::Buy;
    let sig = f.key.attest(client, agent, &action, &signed);
    let stranger = Key::new(env, 9);
    let reference = cid(env, "t");
    let genesis = hash_of(env, 0);

    let before = ledger(env);
    // Valid signature over a different trace.
    assert!(client
        .try_publish_trace_signed(
            agent,
            &MARKET,
            &action,
            &other,
            &reference,
            &f.key.public,
            &sig
        )
        .is_err());
    assert!(client
        .try_publish_chained_trace_signed(
            agent,
            &MARKET,
            &action,
            &other,
            &reference,
            &1,
            &genesis,
            &f.key.public,
            &sig
        )
        .is_err());
    // Correctly signed, but by a key that is not bound to the agent.
    let sig = stranger.attest(client, agent, &action, &signed);
    assert_eq!(
        client.try_publish_trace_signed(
            agent,
            &MARKET,
            &action,
            &signed,
            &reference,
            &stranger.public,
            &sig
        ),
        Err(Ok(Error::InvalidKey))
    );
    // Proof of possession made with another key.
    assert!(client
        .try_add_signing_key(agent, &stranger.public, &f.key.bind_proof(client, agent))
        .is_err());
    assert_eq!(ledger(env), before);
}

// ── duplicates ───────────────────────────────────────────────────────────

/// Unchained traces and batches are an append-only log: a resubmission gets
/// its own id and never touches the earlier record.
#[test]
fn unchained_resubmission_appends_and_keeps_the_original() {
    let f = Fixture::new();
    let reference = cid(&f.env, "t");
    let trace_hash = hash_of(&f.env, 1);
    let first = f
        .publish(Path::Plain, &TraceAction::Buy, &trace_hash, &reference)
        .unwrap();
    let original = f.client.get_trace(&first);
    f.env.ledger().with_mut(|l| l.timestamp += 5);
    let second = f
        .publish(Path::Signed, &TraceAction::Buy, &trace_hash, &reference)
        .unwrap();
    assert_eq!((first, second), (0, 1));
    assert_eq!(f.client.get_trace(&first), original);

    assert_eq!(f.publish_batch(&reference), Ok(0));
    assert_eq!(f.publish_batch(&reference), Ok(1));
    assert_eq!(f.client.agent_batch_count(&f.agent), 2);
}

#[test]
fn replayed_chain_consume_and_key_writes_leave_no_records() {
    let f = Fixture::new();
    let (env, client, agent) = (&f.env, &f.client, &f.agent);
    let action = TraceAction::Buy;
    let (trace_hash, genesis) = (hash_of(env, 1), hash_of(env, 0));
    let reference = cid(env, "t");
    let id = f
        .publish(Path::ChainedSigned, &action, &trace_hash, &reference)
        .unwrap();
    let consumer = Address::generate(env);
    client.register_consumer(&consumer);
    client.consume_trace(&consumer, &id);
    let retired = Key::new(env, 2);
    let proof = retired.bind_proof(client, agent);
    client.add_signing_key(agent, &retired.public, &proof);
    client.retire_signing_key(agent, &retired.public);

    let before = ledger(env);
    assert_eq!(
        client.try_publish_chained_trace(
            agent,
            &MARKET,
            &action,
            &trace_hash,
            &reference,
            &1,
            &genesis
        ),
        Err(Ok(Error::ChainHeadMismatch))
    );
    assert_eq!(
        client.try_publish_chained_trace_signed(
            agent,
            &MARKET,
            &action,
            &trace_hash,
            &reference,
            &1,
            &genesis,
            &f.key.public,
            &f.key.attest(client, agent, &action, &trace_hash)
        ),
        Err(Ok(Error::ChainHeadMismatch))
    );
    // Neither unchained path can sidestep a started chain.
    for path in [Path::Plain, Path::Signed] {
        assert_eq!(
            f.publish(path, &action, &trace_hash, &reference),
            Err(Some(Error::ChainedAgentMustChain))
        );
    }
    assert_eq!(
        client.try_consume_trace(&consumer, &id),
        Err(Ok(Error::TraceAlreadyConsumed))
    );
    assert_eq!(
        client.try_add_signing_key(agent, &retired.public, &proof),
        Err(Ok(Error::KeyAlreadyBound))
    );
    assert_eq!(
        client.try_retire_signing_key(agent, &retired.public),
        Err(Ok(Error::InvalidKey))
    );
    assert_eq!(ledger(env), before);
}

// ── known answers ────────────────────────────────────────────────────────

#[test]
fn batches_verify_against_every_merkle_vector() {
    let f = Fixture::new();
    let vectors = fixture(include_str!("../../../docs/vectors/merkle-v1.json"));
    let manifest = cid(&f.env, "manifest");
    for (size, tree) in vectors.as_object().unwrap() {
        let leaves = tree["leaf_count"].as_u64().unwrap() as u32;
        let root = hash(&f.env, &tree["root"]);
        let batch = f
            .client
            .publish_trace_batch(&f.agent, &root, &leaves, &manifest);
        let cases = tree["cases"].as_array().unwrap();
        assert_eq!(cases.len() as u32, leaves);
        for case in cases {
            let index = case["index"].as_u64().unwrap() as u32;
            let leaf = hash(&f.env, &case["trace_hash"]);
            let mut proof = Vec::new(&f.env);
            for node in case["proof"].as_array().unwrap() {
                proof.push_back(hash(&f.env, node));
            }
            assert_eq!(
                f.client.compute_merkle_root(&leaves, &leaf, &index, &proof),
                root,
                "size {size}, index {index}"
            );
            let verify = |leaf: &BytesN<32>, index: u32, proof: &Vec<BytesN<32>>| {
                f.client.verify_trace_inclusion(&batch, leaf, &index, proof)
            };
            assert!(verify(&leaf, index, &proof));
            assert!(!verify(&hash_of(&f.env, 0xee), index, &proof));
            assert!(!verify(&leaf, leaves, &proof));
            proof.push_back(hash_of(&f.env, 0));
            assert!(!verify(&leaf, index, &proof), "surplus proof node");
        }
    }
}

/// Fixed network, registry, agent and key: the signed bytes and signatures
/// must match values produced by an independent Ed25519 implementation.
#[test]
fn attestations_match_known_answers() {
    let vectors = metadata_fixture();
    let v = &vectors["attestation"];
    let env = Env::default();
    env.ledger()
        .with_mut(|l| l.network_id = unhex(&v["network_id"]).try_into().unwrap());
    let admin = Address::generate(&env);
    let (market_core_id, _) = register_market_core(&env, &admin);
    env.mock_all_auths();
    let registry = Address::from_str(&env, v["registry"].as_str().unwrap());
    env.register_at(
        &registry,
        ReasoningRegistry,
        ReasoningRegistryArgs::__constructor(&admin, &market_core_id),
    );
    let client = ReasoningRegistryClient::new(&env, &registry);
    let agent = Address::from_str(&env, v["agent"].as_str().unwrap());
    client.register_agent(&agent);

    let key = Key::new(&env, unhex(&v["secret_seed"])[0]);
    assert_eq!(key.public, hash(&env, &v["public_key"]));
    let message = env.as_contract(&registry, || {
        ReasoningRegistry::key_bind_message(&env, &agent, &key.public)
    });
    assert_eq!(bytes_to_vec(&message), unhex(&v["key_binding"]["message"]));
    let proof = signature(&env, &v["key_binding"]["signature"]);
    client.add_signing_key(&agent, &key.public, &proof);

    let trace_hash = hash(&env, &v["trace_hash"]);
    let reference = String::from_str(&env, vectors["cid"]["valid"][0]["cid"].as_str().unwrap());
    for case in v["traces"].as_array().unwrap() {
        let market = case["market_id"].as_u64().unwrap();
        let action = match case["action"].as_str().unwrap() {
            "buy" => TraceAction::Buy,
            other => TraceAction::Other(Symbol::new(&env, other)),
        };
        let message = env.as_contract(&registry, || {
            ReasoningRegistry::trace_attestation_message(&env, &agent, market, &action, &trace_hash)
        });
        assert_eq!(bytes_to_vec(&message), unhex(&case["message"]));
        let sig = signature(&env, &case["signature"]);
        let id = client.publish_trace_signed(
            &agent,
            &market,
            &action,
            &trace_hash,
            &reference,
            &key.public,
            &sig,
        );
        assert_eq!(
            client.get_trace_signature(&id),
            Some((key.public.clone(), sig))
        );
        assert!(client.verify_trace_signature(&id));
    }
}

/// Replays only the emitted events, as an indexer would, and requires the
/// result to equal every on-chain index and chain link.
#[test]
fn indexes_rebuilt_from_events_match_storage() {
    let f = Fixture::new();
    let (env, client) = (&f.env, &f.client);
    let custom = TraceAction::Other(Symbol::new(env, "rebalance"));
    let plan = [
        (Path::Plain, TraceAction::Buy, "buy"),
        (Path::Signed, TraceAction::ClaimRemainder, "claim_remainder"),
        (Path::Chained, custom, "rebalance"),
        (Path::ChainedSigned, TraceAction::Buy, "buy"),
    ];

    let mut by_market = StdVec::new();
    let mut by_action: BTreeMap<&str, StdVec<u64>> = BTreeMap::new();
    let mut prev = hash_of(env, 0);
    let mut seq = 0;
    for (i, (path, action, name)) in plan.iter().enumerate() {
        let trace_hash = hash_of(env, i as u8 + 1);
        let reference = cid(env, &std::format!("trace {i}"));
        let id = f.publish(*path, action, &trace_hash, &reference).unwrap();
        let emitted = env
            .events()
            .all()
            .filter_by_contract(&client.address)
            .events()
            .to_vec();

        let mut expected = std::vec![TracePublished {
            trace_id: i as u64,
            market_id: MARKET,
            agent: f.agent.clone(),
            action: action.clone(),
            trace_hash: trace_hash.clone(),
            ipfs_cid: reference,
            published_at: env.ledger().timestamp(),
        }
        .to_xdr(env, &client.address)];
        let chained = matches!(path, Path::Chained | Path::ChainedSigned);
        if chained {
            seq += 1;
            expected.push(
                TraceChained {
                    agent: f.agent.clone(),
                    seq,
                    trace_id: id,
                    prev_trace_hash: prev.clone(),
                    trace_hash: trace_hash.clone(),
                }
                .to_xdr(env, &client.address),
            );
        }
        if matches!(path, Path::Signed | Path::ChainedSigned) {
            expected.push(
                TraceSigned {
                    trace_id: id,
                    agent: f.agent.clone(),
                    signing_key: f.key.public.clone(),
                }
                .to_xdr(env, &client.address),
            );
        }
        assert_eq!(emitted, expected, "{path:?}");

        let link = client.get_trace_link(&id);
        if chained {
            assert_eq!(
                link,
                Some(ChainLink {
                    seq,
                    prev_trace_hash: prev
                })
            );
            assert_eq!(client.agent_trace_at(&f.agent, &seq), id);
            prev = trace_hash;
        } else {
            assert_eq!(link, None);
        }
        by_market.push(id);
        by_action.entry(name).or_default().push(id);
    }

    let ids = |page: TracePage| -> StdVec<u64> {
        assert_eq!(
            (page.next, page.total),
            (page.entries.len() as u64, page.next)
        );
        page.entries.iter().map(|e| e.trace_id).collect()
    };
    let max = &MAX_PAGE_SIZE;
    assert_eq!(ids(client.traces_by_market(&MARKET, &0, max)), by_market);
    assert_eq!(ids(client.traces_by_agent(&f.agent, &0, max)), by_market);
    for (name, expected) in by_action {
        let name = String::from_str(env, name);
        assert_eq!(
            ids(client.traces_by_market_action(&MARKET, &name, &0, max)),
            expected
        );
    }
    assert_eq!(
        client.agent_chain_head(&f.agent),
        ChainHead {
            seq: 2,
            head_hash: prev,
            head_trace_id: Some(3)
        }
    );
}

// ── compatibility ────────────────────────────────────────────────────────

#[test]
fn traces_stay_verifiable_after_key_rotation() {
    let mut f = Fixture::new();
    let action = TraceAction::Buy;
    let (first, second) = (hash_of(&f.env, 1), hash_of(&f.env, 2));
    let reference = cid(&f.env, "t");
    let old = f
        .publish(Path::ChainedSigned, &action, &first, &reference)
        .unwrap();

    let next = Key::new(&f.env, 2);
    let proof = next.bind_proof(&f.client, &f.agent);
    f.client.add_signing_key(&f.agent, &next.public, &proof);
    f.client.retire_signing_key(&f.agent, &f.key.public);

    assert_eq!(
        f.publish(Path::ChainedSigned, &action, &second, &reference),
        Err(Some(Error::InvalidKey)),
        "retired key can no longer publish"
    );
    f.key = next;
    let new = f
        .publish(Path::ChainedSigned, &action, &second, &reference)
        .unwrap();

    assert!(f.client.verify_trace_signature(&old));
    assert!(f.client.verify_trace_signature(&new));
    assert!(f.client.verify_trace(&old, &first));
    assert_eq!(
        f.client.get_trace_link(&new).unwrap().prev_trace_hash,
        first
    );
}

/// Only publication validates references. A record stored under the earlier,
/// looser rules must still read, verify and back an action.
#[test]
fn records_with_noncanonical_cids_remain_usable() {
    let f = Fixture::new();
    let (env, client) = (&f.env, &f.client);
    let trace_hash = hash_of(env, 1);
    let id = f
        .publish(Path::Signed, &TraceAction::Buy, &trace_hash, &cid(env, "t"))
        .unwrap();
    let mut legacy = client.get_trace(&id);
    legacy.ipfs_cid = String::from_str(env, &"c".repeat(128));
    env.as_contract(&client.address, || {
        env.storage().persistent().set(&DataKey::Trace(id), &legacy)
    });

    assert_eq!(client.get_trace(&id), legacy);
    assert!(client.verify_trace(&id, &trace_hash));
    assert!(client.verify_trace_signature(&id));
    assert_eq!(client.traces_by_market(&MARKET, &0, &1).entries.len(), 1);
    let consumer = Address::generate(env);
    client.register_consumer(&consumer);
    assert_eq!(client.consume_trace(&consumer, &id), legacy);
}
