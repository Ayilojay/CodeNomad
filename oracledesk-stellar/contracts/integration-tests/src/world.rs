//! One deployed world used by every auth-matrix test.
//!
//! All four production contracts are registered from their wasm (the same
//! artifacts `make build` produces) and wired exactly as the deploy scripts
//! wire them: market-core knows the resolver and treasury addresses, the
//! resolver knows market-core, and the treasury knows both. The Stellar Asset
//! Contract is the collateral.
//!
//! Setup uses *targeted* `mock_auths`; this crate never calls
//! `mock_all_auths`. The grep guard in `scripts/check-no-mock-all-auths.sh`
//! enforces that.

#![allow(dead_code)]

use crate::{market_core, reasoning_registry, resolver, treasury};
use resolver_contract as resolver_native;
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, IntoVal, Symbol,
};

pub const USDC: i128 = 10_000_000;
pub const SEED: i128 = 100 * USDC;
pub const MARKET_CLOSE: u64 = 2_000;
pub const START_TIME: u64 = 1_000;

/// A native test oracle shaped like the resolver's `ReflectorPrice`
/// interface. It exists only in the integration-test process; the deployable
/// local-network oracle lives in `contracts/test-oracle`.
#[contract]
pub struct MockOracle;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OracleAsset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractimpl]
impl MockOracle {
    pub fn set_price(env: Env, _asset: OracleAsset, timestamp: u64, price: i128) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "p"), &price);
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "t"), &timestamp);
    }

    pub fn price(env: Env, _asset: OracleAsset, timestamp: u64) -> Option<PriceData> {
        let stored: u64 = env
            .storage()
            .instance()
            .get(&Symbol::new(&env, "t"))
            .unwrap_or(0);
        if stored != timestamp {
            return None;
        }
        Some(PriceData {
            price: env
                .storage()
                .instance()
                .get(&Symbol::new(&env, "p"))
                .unwrap_or(0),
            timestamp: stored,
        })
    }
}

pub struct World {
    pub env: Env,
    pub admin: Address,
    pub agent: Address,
    pub creator: Address,
    pub trader: Address,
    pub signer_a: Address,
    pub signer_b: Address,
    pub random: Address,

    pub core_id: Address,
    pub core: market_core::Client<'static>,
    pub resolver_id: Address,
    pub resolver: resolver::Client<'static>,
    pub treasury_id: Address,
    pub treasury: treasury::Client<'static>,
    pub registry_id: Address,
    pub registry: reasoning_registry::Client<'static>,
    pub collateral: Address,
    pub token: TokenClient<'static>,
    pub oracle_id: Address,

    /// Price-mode market with two signers configured as a fallback? It is
    /// price-only so `resolve_price` exercises the resolver → market-core path.
    pub price_market: u64,
    /// Signer-mode market committed to `signer_a`/`signer_b` with threshold 2.
    pub signer_market: u64,
    /// Hybrid-mode market combining the price and signer components above.
    pub hybrid_market: u64,
}

impl World {
    pub fn new() -> Self {
        let env = Env::default();
        env.ledger().set_timestamp(START_TIME);
        env.ledger().set_network_id([7u8; 32]);

        let admin = Address::generate(&env);
        let agent = Address::generate(&env);
        let creator = Address::generate(&env);
        let trader = Address::generate(&env);
        let signer_a = Address::generate(&env);
        let signer_b = Address::generate(&env);
        let random = Address::generate(&env);

        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let collateral = sac.address();
        let token = TokenClient::new(&env, &collateral);
        fund(&env, &collateral, &admin, &admin, 2_000 * USDC);
        fund(&env, &collateral, &admin, &creator, 1_000 * USDC);
        fund(&env, &collateral, &admin, &trader, 1_000 * USDC);

        let oracle_id = env.register(MockOracle, ());

        let resolver_id = Address::generate(&env);
        let treasury_id = Address::generate(&env);
        let core_id = env.register(
            market_core::WASM,
            (
                admin.clone(),
                collateral.clone(),
                treasury_id.clone(),
                resolver_id.clone(),
                100u32,
                10_000u32,
            ),
        );
        env.register_at(
            &resolver_id,
            resolver::WASM,
            resolver::Args::__constructor(&admin, &core_id),
        );
        let policy = treasury::CreationPolicy {
            max_seed: 200 * USDC,
            max_markets_per_window: 100,
            creation_window_secs: 86_400,
            min_close_horizon: 60,
            max_close_horizon: 10_000_000,
            allowed_categories: 0x3F,
        };
        env.register_at(
            &treasury_id,
            treasury::WASM,
            treasury::Args::__constructor(
                &admin,
                &agent,
                &collateral,
                &core_id,
                &(200 * USDC),
                &(1_000 * USDC),
                &(2_000 * USDC),
                &(1_000 * USDC),
                &86_400u64,
                &(10_000 * USDC),
                &7u32,
                &policy,
            ),
        );
        let registry_id = env.register(reasoning_registry::WASM, (admin.clone(),));

        let core = market_core::Client::new(&env, &core_id);
        let resolver = resolver::Client::new(&env, &resolver_id);
        let treasury = treasury::Client::new(&env, &treasury_id);
        let registry = reasoning_registry::Client::new(&env, &registry_id);

        // Seed vault shares through the real deposit path. Minting straight to
        // the treasury would leave supply at zero and make NAV per share
        // nonsensical; the auth matrix must exercise the deployable path.
        let deposit_args: soroban_sdk::Vec<soroban_sdk::Val> =
            (admin.clone(), 1_000 * USDC).into_val(&env);
        let deposit_transfer = MockAuthInvoke {
            contract: &collateral,
            fn_name: "transfer",
            args: (admin.clone(), treasury_id.clone(), 1_000 * USDC).into_val(&env),
            sub_invokes: &[],
        };
        treasury
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &treasury_id,
                    fn_name: "deposit",
                    args: deposit_args,
                    sub_invokes: &[deposit_transfer],
                },
            }])
            .deposit(&admin, &(1_000 * USDC));
        env.set_auths(&[]);

        let price_spec = price_spec(&env, &oracle_id);
        let price_hash = resolver_native::legacy_spec_hash(
            &env,
            &resolver_native::ResolutionSpec::Price(price_spec.clone()),
        );
        let price_market = create_market(
            &env,
            &core,
            &collateral,
            &creator,
            price_hash,
            MARKET_CLOSE,
            5_000,
        );
        env.set_auths(&[]);
        resolver.register_price_spec(&price_market, &import_price_spec(&price_spec));

        let signer_spec = signer_spec(&env, &signer_a, &signer_b);
        let signer_hash = resolver_native::legacy_spec_hash(
            &env,
            &resolver_native::ResolutionSpec::Signers(signer_spec.clone()),
        );
        let signer_market = create_market(
            &env,
            &core,
            &collateral,
            &creator,
            signer_hash,
            MARKET_CLOSE,
            5_000,
        );
        env.set_auths(&[]);
        resolver.register_signer_spec(&signer_market, &import_signer_spec(&signer_spec));

        let hybrid_spec = hybrid_spec(&env, &oracle_id, &signer_a, &signer_b);
        let hybrid_hash = resolver_native::legacy_spec_hash(
            &env,
            &resolver_native::ResolutionSpec::Hybrid(hybrid_spec.clone()),
        );
        let hybrid_market = create_market(
            &env,
            &core,
            &collateral,
            &creator,
            hybrid_hash,
            MARKET_CLOSE,
            5_000,
        );
        env.set_auths(&[]);
        resolver.register_hybrid_spec(&hybrid_market, &import_hybrid_spec(&hybrid_spec));

        env.set_auths(&[]);
        Self {
            env,
            admin,
            agent,
            creator,
            trader,
            signer_a,
            signer_b,
            random,
            core_id,
            core,
            resolver_id,
            resolver,
            treasury_id,
            treasury,
            registry_id,
            registry,
            collateral,
            token,
            oracle_id,
            price_market,
            signer_market,
            hybrid_market,
        }
    }

    /// Register the treasury with a non-zero balance after construction so
    /// `deposit`/`agent_buy` have capital to move. Kept as a separate method
    /// so tests that care about empty-vault accounting can skip it.
    pub fn mint_to(&self, to: &Address, amount: i128) {
        fund(&self.env, &self.collateral, &self.admin, to, amount);
        self.env.set_auths(&[]);
    }

    pub fn set_time(&self, timestamp: u64) {
        self.env.ledger().set_timestamp(timestamp);
    }

    pub fn create_market(&self, close_time: u64, yes_bps: u32) -> u64 {
        self.create_market_with_hash(
            BytesN::from_array(&self.env, &[42u8; 32]),
            close_time,
            yes_bps,
        )
    }

    pub fn create_market_with_hash(
        &self,
        resolution_hash: BytesN<32>,
        close_time: u64,
        yes_bps: u32,
    ) -> u64 {
        self.env.set_auths(&[]);
        let id = create_market(
            &self.env,
            &self.core,
            &self.collateral,
            &self.creator,
            resolution_hash,
            close_time,
            yes_bps,
        );
        self.env.set_auths(&[]);
        id
    }

    pub fn set_oracle_price(&self, timestamp: u64, price: i128) {
        MockOracleClient::new(&self.env, &self.oracle_id).set_price(
            &OracleAsset::Other(Symbol::new(&self.env, "XLM")),
            &timestamp,
            &price,
        );
    }

    pub fn resolve_signer_market(&self) {
        self.attest_signer_market(&self.signer_market, resolver::AttestedOutcome::Yes);
        self.finalize_signer_market(&self.signer_market);
    }

    /// Create a signer-mode market committed to `signer_a`/`signer_b` with
    /// threshold 2. Used by fixtures that need a fresh market (e.g. invalid
    /// or void flows) without disturbing the shared `signer_market`.
    pub fn create_signer_market(&self, close_time: u64, yes_bps: u32) -> u64 {
        let spec = signer_spec(&self.env, &self.signer_a, &self.signer_b);
        let hash = resolver_native::legacy_spec_hash(
            &self.env,
            &resolver_native::ResolutionSpec::Signers(spec.clone()),
        );
        let id = self.create_market_with_hash(hash, close_time, yes_bps);
        self.env.set_auths(&[]);
        self.resolver
            .register_signer_spec(&id, &import_signer_spec(&spec));
        self.env.set_auths(&[]);
        id
    }

    /// Create a hybrid-mode market registering a spec with both a price
    /// component (the mock oracle) and a signer component (`signer_a`/
    /// `signer_b`, threshold 2).
    pub fn create_hybrid_market(&self, close_time: u64, yes_bps: u32) -> u64 {
        let spec = hybrid_spec(&self.env, &self.oracle_id, &self.signer_a, &self.signer_b);
        let hash = resolver_native::legacy_spec_hash(
            &self.env,
            &resolver_native::ResolutionSpec::Hybrid(spec.clone()),
        );
        let id = self.create_market_with_hash(hash, close_time, yes_bps);
        self.env.set_auths(&[]);
        self.resolver
            .register_hybrid_spec(&id, &import_hybrid_spec(&spec));
        self.env.set_auths(&[]);
        id
    }

    /// Submit one targeted attestation for `market` from `signer`.
    pub fn attest(&self, market: u64, signer: &Address, outcome: resolver::AttestedOutcome) {
        self.env.set_auths(&[]);
        let invoke = MockAuthInvoke {
            contract: &self.resolver_id,
            fn_name: "attest",
            args: (market, signer.clone(), outcome.clone()).into_val(&self.env),
            sub_invokes: &[],
        };
        self.resolver
            .mock_auths(&[MockAuth {
                address: signer,
                invoke: &invoke,
            }])
            .attest(&market, signer, &outcome);
        self.env.set_auths(&[]);
    }

    /// Attest `market` from both configured signers with `outcome`.
    pub fn attest_signer_market(&self, market: &u64, outcome: resolver::AttestedOutcome) {
        self.set_time(MARKET_CLOSE + 1);
        self.attest(market, &self.signer_a, outcome.clone());
        self.attest(market, &self.signer_b, outcome);
    }

    /// Advance past the dispute window and finalize a signer market.
    pub fn finalize_signer_market(&self, market: &u64) {
        self.set_time(MARKET_CLOSE + 1 + 101);
        self.env.set_auths(&[]);
        self.resolver.finalize_signers(market);
        self.env.set_auths(&[]);
    }

    /// Drive the guardian fallback for `market` with `reason` at the grace
    /// timestamp the resolver expects for that reason. Returns the timestamp
    /// used so fixtures can record it deterministically.
    pub fn guardian_void_market(&self, market: u64, reason: resolver::GuardianReason) -> u64 {
        let grace = self.resolver.guardian_grace();
        let at = MARKET_CLOSE + grace + 1;
        self.set_time(at);
        self.env.set_auths(&[]);
        let invoke = MockAuthInvoke {
            contract: &self.resolver_id,
            fn_name: "guardian_void",
            args: (market, self.admin.clone(), reason.clone()).into_val(&self.env),
            sub_invokes: &[],
        };
        self.resolver
            .mock_auths(&[MockAuth {
                address: &self.admin,
                invoke: &invoke,
            }])
            .guardian_void(&market, &self.admin, &reason);
        self.env.set_auths(&[]);
        at
    }

    /// Create a fresh price-mode market committed to the mock oracle spec and
    /// register that spec with the resolver. Used by fixtures that need an
    /// isolated market (e.g. invalid or void flows) without disturbing the
    /// shared `price_market`.
    pub fn create_price_market(&self, close_time: u64, yes_bps: u32) -> u64 {
        let spec = price_spec(&self.env, &self.oracle_id);
        let hash = resolver_native::legacy_spec_hash(
            &self.env,
            &resolver_native::ResolutionSpec::Price(spec.clone()),
        );
        let id = self.create_market_with_hash(hash, close_time, yes_bps);
        self.env.set_auths(&[]);
        self.resolver
            .register_price_spec(&id, &import_price_spec(&spec));
        self.env.set_auths(&[]);
        id
    }

    /// Create a fresh market with an arbitrary resolution hash and no
    /// registered spec. Useful for fixtures that only exercise market-core
    /// state transitions.
    pub fn create_fresh_market(&self, close_time: u64, yes_bps: u32) -> u64 {
        self.create_market_with_hash(
            BytesN::from_array(&self.env, &[42u8; 32]),
            close_time,
            yes_bps,
        )
    }

    /// A fresh address that holds no role in the world. Used to assert that
    /// privileged entrypoints reject unrelated callers.
    pub fn stranger(&self) -> Address {
        Address::generate(&self.env)
    }

    /// Assert that `caller` is rejected by a privileged entrypoint. The
    /// closure must perform the call with targeted auth for `caller`; the
    /// helper clears auth afterwards so failures cannot leak into later
    /// assertions.
    pub fn assert_unauthorized<F, R>(&self, caller: &Address, call: F)
    where
        F: FnOnce() -> R,
    {
        self.env.set_auths(&[]);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(call));
        self.env.set_auths(&[]);
        assert!(
            result.is_err(),
            "expected unauthorized caller {} to be rejected",
            caller
        );
    }

    /// Snapshot the market-core state for `market` so tests can assert that a
    /// rejected call did not mutate persisted state.
    pub fn market_state(&self, market: u64) -> market_core::Market {
        self.core.get_market(&market)
    }

    /// Snapshot the resolver's stored spec for `market`, if any.
    pub fn resolver_spec(&self, market: u64) -> Option<resolver::ResolutionSpec> {
        self.resolver.get_spec(&market)
    }

    /// Snapshot the treasury's total assets under management.
    pub fn treasury_tvl(&self) -> i128 {
        self.treasury.total_assets()
    }

    /// Snapshot the treasury's share supply.
    pub fn treasury_shares(&self) -> i128 {
        self.treasury.total_shares()
    }

    /// Drain the events emitted by `contract` since the last call, returning
    /// them in emission order. Tests use this to assert emitted outputs
    /// deterministically without relying on log formatting.
    pub fn drain_events(&self, contract: &Address) -> std::vec::Vec<(Symbol, soroban_sdk::Val)> {
        let events = self.env.events().all();
        let mut out = std::vec::Vec::new();
        for event in events.iter() {
            if &event.0 == contract {
                out.push((event.1.clone(), event.2.clone()));
            }
        }
        out
    }
}

pub fn fund(env: &Env, sac: &Address, admin: &Address, to: &Address, amount: i128) {
    env.set_auths(&[]);
    StellarAssetClient::new(env, sac)
        .mock_auths(&[MockAuth {
            address: admin,
            invoke: &MockAuthInvoke {
                contract: sac,
                fn_name: "mint",
                args: (to.clone(), amount).into_val(env),
                sub_invokes: &[],
            },
        }])
        .mint(to, &amount);
    env.set_auths(&[]);
}

fn create_market(
    env: &Env,
    core: &market_core::Client,
    collateral: &Address,
    creator: &Address,
    resolution_hash: BytesN<32>,
    close_time: u64,
    yes_bps: u32,
) -> u64 {
    let qh = BytesN::from_array(env, &[1u8; 32]);
    let uri = soroban_sdk::String::from_str(env, "ipfs://matrix");
    let args = (
        creator.clone(),
        qh.clone(),
        resolution_hash.clone(),
        uri.clone(),
        market_core::Category::Crypto,
        close_time,
        SEED,
        yes_bps,
    );
    let transfer = MockAuthInvoke {
        contract: collateral,
        fn_name: "transfer",
        args: (creator.clone(), core.address.clone(), SEED).into_val(env),
        sub_invokes: &[],
    };
    core.mock_auths(&[MockAuth {
        address: creator,
        invoke: &MockAuthInvoke {
            contract: &core.address,
            fn_name: "create_market",
            args: args.into_val(env),
            sub_invokes: &[transfer],
        },
    }])
    .create_market(
        creator,
        &qh,
        &resolution_hash,
        &uri,
        &market_core::Category::Crypto,
        &close_time,
        &SEED,
        &yes_bps,
    )
}

fn price_spec(env: &Env, oracle: &Address) -> resolver_native::PriceConfig {
    resolver_native::PriceConfig {
        reflector: oracle.clone(),
        asset: resolver_native::OracleAsset::Other(Symbol::new(env, "XLM")),
        threshold: 2_000,
        direction: resolver_native::PriceDirection::Above,
        max_staleness: 10,
    }
}

fn signer_spec(env: &Env, a: &Address, b: &Address) -> resolver_native::SignerConfig {
    resolver_native::SignerConfig {
        signers: soroban_sdk::Vec::from_array(env, [a.clone(), b.clone()]),
        threshold: 2,
        dispute_window: 100,
    }
}

fn import_price_spec(spec: &resolver_native::PriceConfig) -> resolver::PriceConfig {
    resolver::PriceConfig {
        reflector: spec.reflector.clone(),
        asset: match &spec.asset {
            resolver_native::OracleAsset::Stellar(a) => resolver::OracleAsset::Stellar(a.clone()),
            resolver_native::OracleAsset::Other(s) => resolver::OracleAsset::Other(s.clone()),
        },
        threshold: spec.threshold,
        direction: match spec.direction {
            resolver_native::PriceDirection::Above => resolver::PriceDirection::Above,
            resolver_native::PriceDirection::AtOrAbove => resolver::PriceDirection::AtOrAbove,
            resolver_native::PriceDirection::Below => resolver::PriceDirection::Below,
            resolver_native::PriceDirection::AtOrBelow => resolver::PriceDirection::AtOrBelow,
        },
        max_staleness: spec.max_staleness,
    }
}

fn import_signer_spec(spec: &resolver_native::SignerConfig) -> resolver::SignerConfig {
    resolver::SignerConfig {
        signers: spec.signers.clone(),
        threshold: spec.threshold,
        dispute_window: spec.dispute_window,
    }
}

fn hybrid_spec(
    env: &Env,
    oracle: &Address,
    a: &Address,
    b: &Address,
) -> resolver_native::HybridConfig {
    resolver_native::HybridConfig {
        price: price_spec(env, oracle),
        signers: signer_spec(env, a, b),
    }
}

fn import_hybrid_spec(spec: &resolver_native::HybridConfig) -> resolver::HybridConfig {
    resolver::HybridConfig {
        price: import_price_spec(&spec.price),
        signers: import_signer_spec(&spec.signers),
    }
}

impl Default for World {
    fn default() -> Self {
        Self::new()
    }
}
