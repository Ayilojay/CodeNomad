//! Drives the compiled treasury and market-core and records what they emit.
//!
//! Uses the vendored wasm, so this runs without building either contract.
//! Every call authorizes exactly the signer it expects.

use super::journal::{Event, Journal, Record, Resolution, Side, Tx, SCHEMA_VERSION};
use super::replay::market_key;
use super::report::{ChainMarket, Snapshot};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Events as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::TokenClient,
    xdr::{ContractEventBody, ScAddress, ScMap, ScVal},
    Address, BytesN, Env, Error, IntoVal, Map, String as SString, Symbol, TryFromVal, Val,
    Vec as SVec,
};
use std::collections::BTreeMap;

#[allow(clippy::too_many_arguments)]
mod market_core {
    soroban_sdk::contractimport!(file = "wasm/market_core.wasm");
}
#[allow(clippy::too_many_arguments)]
mod treasury {
    soroban_sdk::contractimport!(file = "wasm/treasury.wasm");
}

pub const USDC: i128 = 10_000_000;
const START: u64 = 1_000;
const CLOSE: u64 = 1_000_000;
const CONFIG_DELAY: u64 = 86_400;

pub struct Chain {
    pub env: Env,
    admin: Address,
    agent: Address,
    trader: Address,
    resolver: Address,
    token: Address,
    pub treasury: Address,
    pub successor: Address,
    cores: Vec<(String, Address)>,
    labels: BTreeMap<ScAddress, String>,
    pub journal: Journal,
}

fn outcome(side: Side) -> market_core::Outcome {
    match side {
        Side::Yes => market_core::Outcome::Yes,
        Side::No => market_core::Outcome::No,
    }
}

impl Chain {
    pub fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(START);
        let [admin, agent, trader, resolver, treasury, successor] =
            std::array::from_fn(|_| Address::generate(&env));
        let token = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();

        let mut chain = Chain {
            env,
            admin,
            agent,
            trader,
            resolver,
            token,
            treasury,
            successor,
            cores: Vec::new(),
            labels: BTreeMap::new(),
            journal: Journal {
                schema_version: SCHEMA_VERSION,
                through_ledger: 0,
                transactions: Vec::new(),
            },
        };
        for (name, address) in [
            ("admin", &chain.admin),
            ("agent", &chain.agent),
            ("trader", &chain.trader),
            ("resolver", &chain.resolver),
            ("token", &chain.token),
            ("treasury", &chain.treasury),
            ("successor", &chain.successor),
        ] {
            chain
                .labels
                .insert(ScAddress::from(address), name.to_string());
        }
        let core = chain.deploy_core("core");
        for vault in [chain.treasury.clone(), chain.successor.clone()] {
            chain.deploy_treasury(&vault, &core);
        }
        let (admin, trader) = (chain.admin.clone(), chain.trader.clone());
        for to in [&admin, &trader] {
            let args = (to, 100_000 * USDC).into_val(&chain.env);
            assert!(chain.call(&admin, &chain.token.clone(), "mint", args, None));
        }
        chain
    }

    fn deploy_core(&mut self, label: &str) -> Address {
        // Half of every fee goes to the LP, so LP fee claims are exercised.
        let id = self.env.register(
            market_core::WASM,
            (
                self.admin.clone(),
                self.token.clone(),
                self.treasury.clone(),
                self.resolver.clone(),
                100u32,
                5_000u32,
            ),
        );
        self.labels.insert(ScAddress::from(&id), label.to_string());
        self.cores.push((label.to_string(), id.clone()));
        id
    }

    fn deploy_treasury(&self, id: &Address, core: &Address) {
        let policy = treasury::CreationPolicy {
            max_seed: 1_000 * USDC,
            max_markets_per_window: 100,
            creation_window_secs: 86_400,
            min_close_horizon: 60,
            max_close_horizon: 10_000_000,
            allowed_categories: 0x3F,
        };
        self.env.register_at(
            id,
            treasury::WASM,
            treasury::Args::__constructor(
                &self.admin,
                &self.agent,
                &self.token,
                core,
                &(1_000 * USDC),
                &(5_000 * USDC),
                &(50_000 * USDC),
                &(20_000 * USDC),
                &CONFIG_DELAY,
                &(50_000 * USDC),
                &7u32,
                &policy,
            ),
        );
    }

    fn core(&self) -> Address {
        self.cores.last().expect("a core is deployed").1.clone()
    }

    /// Runs one transaction in its own ledger and journals its events. A
    /// failed transaction emits none and is not journalled.
    fn call(
        &mut self,
        who: &Address,
        contract: &Address,
        name: &str,
        args: SVec<Val>,
        pays: Option<(Address, i128)>,
    ) -> bool {
        let ledger = self.env.ledger().sequence() + 1;
        self.env.ledger().set_sequence_number(ledger);
        let transfer = pays.map(|(to, amount)| MockAuthInvoke {
            contract: &self.token,
            fn_name: "transfer",
            args: (who, to, amount).into_val(&self.env),
            sub_invokes: &[],
        });
        self.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract,
                fn_name: name,
                args: args.clone(),
                sub_invokes: transfer.as_slice(),
            },
        }]);
        let result = self.env.try_invoke_contract::<Val, Error>(
            contract,
            &Symbol::new(&self.env, name),
            args,
        );
        let ok = matches!(result, Ok(Ok(_)));
        let emitted = self.env.events().all();
        let events: Vec<Record> = emitted
            .events()
            .iter()
            .enumerate()
            .map(|(i, e)| Record {
                index: i as u32,
                event: self.decode(e),
            })
            .collect();
        self.journal.through_ledger = ledger;
        if !ok {
            assert!(events.is_empty(), "a failed call must not emit events");
        } else if !events.is_empty() {
            self.journal.transactions.push(Tx {
                ledger,
                tx_index: 0,
                tx_hash: format!("tx{ledger:04}"),
                event_count: events.len() as u32,
                events,
            });
        }
        ok
    }

    fn agent_call(&mut self, name: &str, args: SVec<Val>) -> bool {
        self.call(
            &self.agent.clone(),
            &self.treasury.clone(),
            name,
            args,
            None,
        )
    }

    // ----- operations -------------------------------------------------------

    pub fn deposit(&mut self, amount: i128) -> bool {
        let (admin, vault) = (self.admin.clone(), self.treasury.clone());
        let args = (&admin, amount).into_val(&self.env);
        self.call(
            &admin,
            &vault,
            "deposit",
            args,
            Some((vault.clone(), amount)),
        )
    }

    pub fn withdraw(&mut self, amount: i128) -> bool {
        let admin = self.admin.clone();
        let args = (&admin, amount).into_val(&self.env);
        self.call(&admin, &self.treasury.clone(), "withdraw", args, None)
    }

    pub fn seed(&mut self, seed: i128, yes_bps: u32) -> bool {
        let hash = BytesN::from_array(&self.env, &[1; 32]);
        let args = (
            &self.agent,
            &hash,
            &hash,
            SString::from_str(&self.env, "ipfs://capital"),
            market_core::Category::Crypto,
            self.close_time(),
            seed,
            yes_bps,
        )
            .into_val(&self.env);
        self.agent_call("agent_create_market", args)
    }

    /// `CLOSE`, or a day out once the clock has passed it.
    fn close_time(&self) -> u64 {
        CLOSE.max(self.env.ledger().timestamp() + 86_400)
    }

    /// An outside trader seeds a market on the active core and returns its id.
    pub fn outsider_market(&mut self) -> u64 {
        let (trader, core) = (self.trader.clone(), self.core());
        let hash = BytesN::from_array(&self.env, &[2; 32]);
        let args = (
            &trader,
            &hash,
            &hash,
            SString::from_str(&self.env, "ipfs://outside"),
            market_core::Category::Crypto,
            self.close_time(),
            500 * USDC,
            5_000u32,
        )
            .into_val(&self.env);
        assert!(self.call(
            &trader,
            &core,
            "create_market",
            args,
            Some((core.clone(), 500 * USDC))
        ));
        market_core::Client::new(&self.env, &core).market_count() - 1
    }

    pub fn buy(&mut self, market: u64, side: Side, amount: i128) -> bool {
        let args = (&self.agent, market, outcome(side), amount, 0i128).into_val(&self.env);
        self.agent_call("agent_buy", args)
    }

    pub fn sell(&mut self, market: u64, side: Side, amount: i128) -> bool {
        let args = (&self.agent, market, outcome(side), amount, i128::MAX).into_val(&self.env);
        self.agent_call("agent_sell", args)
    }

    pub fn close_trade(&mut self, market: u64) -> bool {
        let args = (&self.agent, market).into_val(&self.env);
        self.agent_call("close_trade", args)
    }

    pub fn redeem(&mut self, market: u64) -> bool {
        let args = (&self.agent, market).into_val(&self.env);
        self.agent_call("redeem", args)
    }

    pub fn claim(&mut self, market: u64) -> bool {
        let args = (&self.agent, market).into_val(&self.env);
        self.agent_call("claim_pool_remainder", args)
    }

    pub fn legacy_redeem(&mut self, core: &str, market: u64) -> bool {
        let core = self.core_id(core);
        let args = (&self.agent, core, market).into_val(&self.env);
        self.agent_call("legacy_redeem", args)
    }

    pub fn claim_lp_fees(&mut self, market: u64) -> bool {
        let args = (&self.agent, market).into_val(&self.env);
        self.agent_call("agent_claim_lp_fees", args)
    }

    /// Permissionless settlement of `vault`'s holdings.
    pub fn settle(&mut self, vault: &Address, market: u64) -> bool {
        let trader = self.trader.clone();
        let args = (&trader, market).into_val(&self.env);
        self.call(&trader, vault, "settle_market", args, None)
    }

    pub fn migrate(&mut self, market: u64) -> bool {
        let (admin, vault) = (self.admin.clone(), self.treasury.clone());
        let args = (self.successor.clone(),).into_val(&self.env);
        assert!(self.call(&admin, &vault, "set_successor", args, None));
        let args = (market,).into_val(&self.env);
        self.call(&admin, &vault, "migrate_market", args, None)
    }

    pub fn sweep_fees(&mut self, market: u64) -> bool {
        let args = (market,).into_val(&self.env);
        self.call(&self.trader.clone(), &self.core(), "sweep_fees", args, None)
    }

    /// An outside trader buys, generating fees.
    pub fn outsider_buy(&mut self, market: u64, side: Side, amount: i128) -> bool {
        let (trader, core) = (self.trader.clone(), self.core());
        let args = (&trader, market, outcome(side), amount, 0i128).into_val(&self.env);
        self.call(&trader, &core, "buy", args, Some((core.clone(), amount)))
    }

    /// An outside trader hands shares to the treasury.
    pub fn gift(&mut self, market: u64, side: Side, shares: i128) -> bool {
        let trader = self.trader.clone();
        let args = (&trader, &self.treasury, market, outcome(side), shares).into_val(&self.env);
        self.call(&trader, &self.core(), "transfer_position", args, None)
    }

    pub fn resolve(&mut self, market: u64, resolution: Resolution) -> bool {
        self.env.ledger().set_timestamp(CLOSE);
        let (name, args) = match resolution {
            Resolution::Yes => ("resolve", (market, outcome(Side::Yes)).into_val(&self.env)),
            Resolution::No => ("resolve", (market, outcome(Side::No)).into_val(&self.env)),
            Resolution::Void => ("void_market", (market,).into_val(&self.env)),
        };
        self.call(&self.resolver.clone(), &self.core(), name, args, None)
    }

    /// Points the treasury at a freshly deployed market-core.
    pub fn switch_core(&mut self, label: &str) {
        let vault = self.treasury.clone();
        let mut config = treasury::Client::new(&self.env, &vault).get_global();
        config.market_core = self.deploy_core(label);
        let admin = self.admin.clone();
        let args = (config,).into_val(&self.env);
        assert!(self.call(&admin, &vault, "propose_config", args, None));
        let now = self.env.ledger().timestamp();
        self.env.ledger().set_timestamp(now + CONFIG_DELAY);
        let args = SVec::new(&self.env);
        assert!(self.call(&admin, &vault, "execute_config", args, None));
    }

    /// Rewrites storage to what a treasury looks like when it traded before
    /// net accounting shipped: lifetime entries, but no `Net` entries.
    pub fn forget_net_accounting(&self, markets: &[u64]) {
        self.env.as_contract(&self.treasury, || {
            for id in markets {
                let key = (Symbol::new(&self.env, "Net"), *id);
                self.env.storage().persistent().remove(&key);
            }
            let total = (Symbol::new(&self.env, "NetTotal"),);
            assert!(self.env.storage().instance().has(&total));
            self.env.storage().instance().remove(&total);
        });
    }

    // ----- views ------------------------------------------------------------

    fn core_id(&self, label: &str) -> Address {
        let found = self.cores.iter().find(|(l, _)| l == label);
        found.expect("known core").1.clone()
    }

    /// Reads stored state directly: the views only cover the active core, and
    /// none returns lifetime spend.
    pub fn snapshot(&self, vault: &Address) -> Snapshot {
        let env = &self.env;
        let mut markets = BTreeMap::new();
        for (n, (label, core)) in self.cores.iter().enumerate() {
            let client = market_core::Client::new(env, core);
            for id in 0..client.market_count() {
                let entry = |name: &str| -> Map<Symbol, Val> {
                    let key: Val = if n == 0 {
                        (Symbol::new(env, name), id).into_val(env)
                    } else {
                        let v2 = format!("{name}V2");
                        (Symbol::new(env, &v2), core.clone(), id).into_val(env)
                    };
                    env.as_contract(vault, || env.storage().persistent().get(&key))
                        .unwrap_or(Map::new(env))
                };
                let amount = |map: &Map<Symbol, Val>, field: &str| -> i128 {
                    map.get(Symbol::new(env, field))
                        .map_or(0, |v| i128::try_from_val(env, &v).expect("i128 field"))
                };
                let (exposure, net) = (entry("Market"), entry("Net"));
                let position = client.get_position(&id, vault);
                let market = client.get_market(&id);
                let row = ChainMarket {
                    lifetime_spend: amount(&exposure, "amount"),
                    collateral_in: amount(&net, "collateral_in"),
                    collateral_out: amount(&net, "collateral_out"),
                    yes: position.yes,
                    no: position.no,
                    lp: market.creator == *vault && !market.lp_claimed,
                };
                if row != ChainMarket::default() {
                    markets.insert(market_key(label, id), row);
                }
            }
        }
        Snapshot {
            ledger: env.ledger().sequence(),
            idle: TokenClient::new(env, &self.token).balance(vault),
            net_total: treasury::Client::new(env, vault).net_exposure(),
            markets,
        }
    }

    // ----- event decoding -----------------------------------------------------

    fn label(&self, v: &ScVal) -> String {
        match v {
            ScVal::Address(a) => self
                .labels
                .get(a)
                .cloned()
                .unwrap_or_else(|| format!("{a:?}")),
            other => panic!("expected an address, got {other:?}"),
        }
    }

    fn decode(&self, event: &soroban_sdk::xdr::ContractEvent) -> Event {
        let id = event.contract_id.clone().expect("contract event has an id");
        let contract = self.label(&ScVal::Address(ScAddress::Contract(id)));
        let ContractEventBody::V0(body) = &event.body;
        let topic = |i: usize| &body.topics[i];
        let name = symbol(topic(0));
        let data = |k: &str| field(&body.data, k);

        if contract == "token" {
            let amount = match &body.data {
                ScVal::Map(_) => int(data("amount")),
                v => int(v),
            };
            return match name.as_str() {
                "transfer" => Event::Transfer {
                    from: self.label(topic(1)),
                    to: self.label(topic(2)),
                    amount,
                },
                "mint" => Event::Transfer {
                    from: "issuer".into(),
                    to: self.label(topic(1)),
                    amount,
                },
                other => panic!("unhandled token event {other}"),
            };
        }
        let is_core = self.cores.iter().any(|(l, _)| *l == contract);
        let (core, treasury) = (contract.clone(), contract.clone());
        match (is_core, name.as_str()) {
            (true, "market_created") => Event::MarketCreated {
                core,
                market: id64(topic(1)),
                creator: self.label(data("creator")),
                seed: int(data("seed_amount")),
                yes_bps: match data("initial_yes_bps") {
                    ScVal::U32(v) => *v,
                    v => panic!("expected u32, got {v:?}"),
                },
            },
            (true, "trade") => Event::Trade {
                core,
                market: id64(topic(1)),
                trader: self.label(topic(2)),
                side: side(data("outcome")),
                is_buy: *data("is_buy") == ScVal::Bool(true),
                collateral: int(data("collateral")),
                shares: int(data("shares")),
            },
            (true, "market_resolved") => Event::MarketResolved {
                core,
                market: id64(topic(1)),
                resolution: match data("outcome") {
                    ScVal::Void => Resolution::Void,
                    v => match side(v) {
                        Side::Yes => Resolution::Yes,
                        Side::No => Resolution::No,
                    },
                },
            },
            (true, "redeemed") => Event::Redeemed {
                core,
                market: id64(topic(1)),
                holder: self.label(topic(2)),
                payout: int(data("payout")),
            },
            (true, "pool_remainder_claimed") => Event::PoolRemainderClaimed {
                core,
                market: id64(topic(1)),
                creator: self.label(topic(2)),
                payout: int(data("payout")),
            },
            (true, "lp_fees_claimed") => Event::LpFeesClaimed {
                core,
                market: id64(topic(1)),
                creator: self.label(topic(2)),
                amount: int(data("amount")),
            },
            (true, "fees_swept_to") => Event::FeesSweptTo {
                core,
                market: id64(topic(1)),
                recipient: self.label(data("recipient")),
                amount: int(data("amount")),
            },
            (true, "position_transferred") => Event::PositionTransferred {
                core,
                market: id64(topic(1)),
                from: self.label(topic(2)),
                to: self.label(data("to")),
                side: side(data("outcome")),
                amount: int(data("amount")),
            },
            (true, "lp_transferred") => Event::LpTransferred {
                core,
                market: id64(topic(1)),
                from: self.label(data("from")),
                to: self.label(data("to")),
            },
            (false, "trade_authorized") => Event::TradeAuthorized {
                treasury,
                market: id64(topic(1)),
                amount: int(data("amount")),
                market_total: int(data("market_total")),
            },
            (false, "net_exposure_updated") => Event::NetExposureUpdated {
                treasury,
                market: id64(topic(1)),
                net_market: int(data("net_market")),
                net_total: int(data("net_total")),
            },
            (false, "market_migrated") => Event::MarketMigrated {
                treasury,
                market: id64(topic(1)),
                successor: self.label(topic(2)),
            },
            (false, "config_executed") => Event::ConfigExecuted {
                treasury,
                core: self.label(field(data("new"), "market_core")),
            },
            _ => Event::Other { contract, name },
        }
    }
}

fn symbol(v: &ScVal) -> String {
    match v {
        ScVal::Symbol(s) => s.to_utf8_string_lossy(),
        other => panic!("expected a symbol, got {other:?}"),
    }
}

fn field<'a>(v: &'a ScVal, name: &str) -> &'a ScVal {
    let ScVal::Map(Some(ScMap(entries))) = v else {
        panic!("expected a map with {name}, got {v:?}");
    };
    let entry = entries.iter().find(|e| symbol(&e.key) == name);
    &entry.unwrap_or_else(|| panic!("no field {name}")).val
}

fn int(v: &ScVal) -> i128 {
    match v {
        ScVal::I128(p) => i128::from(p.hi) << 64 | i128::from(p.lo),
        other => panic!("expected an i128, got {other:?}"),
    }
}

fn id64(v: &ScVal) -> u64 {
    match v {
        ScVal::U64(v) => *v,
        other => panic!("expected a u64, got {other:?}"),
    }
}

fn side(v: &ScVal) -> Side {
    let ScVal::Vec(Some(items)) = v else {
        panic!("expected an outcome, got {v:?}");
    };
    match symbol(&items[0]).as_str() {
        "Yes" => Side::Yes,
        "No" => Side::No,
        other => panic!("unknown outcome {other}"),
    }
}
