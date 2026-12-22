//! Deployable Reflector-shaped oracle for the local end-to-end harness only.
//!
//! It exists so `scripts/e2e-local.sh` can exercise the resolver's price mode
//! on a hermetic network. It is deliberately *not* part of the testnet deploy
//! path: nobody should be able to commit a real market to a fake oracle.
//!
//! The layout of `OracleAsset` and `PriceData` matches
//! `contracts/resolver/src/lib.rs` (field order is part of the XDR contract).

#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env, Symbol};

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

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Price(OracleAsset, u64),
    /// Per-asset retention window in seconds. A price stored at `t` is only
    /// readable while `now <= t + retention`. Absent means "never expires".
    Retention(OracleAsset),
    /// Per-asset flag: when set, `price` traps instead of returning data.
    /// Used to model an oracle that is unavailable at read time.
    Trap(OracleAsset),
    /// Per-asset flag: when set, `price` returns `None` for every timestamp.
    /// Used to model an oracle whose history is not available at all.
    Unavailable(OracleAsset),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    Unauthorized = 2,
    InvalidPrice = 3,
    InvalidRetention = 4,
}

#[contract]
pub struct TestOracle;

#[contractimpl]
impl TestOracle {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
    }

    /// Admin-only because a local oracle that anyone can move is not a useful
    /// auth fixture. The E2E harness calls this with the deployer key.
    pub fn set_price(
        env: Env,
        asset: OracleAsset,
        timestamp: u64,
        price: i128,
    ) -> Result<(), Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();
        if price <= 0 {
            return Err(Error::InvalidPrice);
        }
        env.storage().persistent().set(
            &DataKey::Price(asset, timestamp),
            &PriceData { price, timestamp },
        );
        Ok(())
    }

    /// Admin-only. Sets the retention window (in seconds) for `asset`.
    /// A stored price at `t` is readable while `now <= t + retention`.
    /// `retention == 0` means prices expire immediately after their timestamp.
    pub fn set_retention(env: Env, asset: OracleAsset, retention: u64) -> Result<(), Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();
        env.storage()
            .persistent()
            .set(&DataKey::Retention(asset), &retention);
        Ok(())
    }

    pub fn retention(env: Env, asset: OracleAsset) -> Option<u64> {
        env.storage().persistent().get(&DataKey::Retention(asset))
    }

    /// Admin-only. When `trap` is true, `price` traps (panics) for `asset`,
    /// modelling an oracle that is unavailable at read time.
    pub fn set_trap(env: Env, asset: OracleAsset, trap: bool) -> Result<(), Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();
        env.storage().persistent().set(&DataKey::Trap(asset), &trap);
        Ok(())
    }

    /// Admin-only. When `unavailable` is true, `price` returns `None` for
    /// every timestamp of `asset`, modelling an oracle with no history.
    pub fn set_unavailable(
        env: Env,
        asset: OracleAsset,
        unavailable: bool,
    ) -> Result<(), Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();
        env.storage()
            .persistent()
            .set(&DataKey::Unavailable(asset), &unavailable);
        Ok(())
    }

    pub fn price(env: Env, asset: OracleAsset, timestamp: u64) -> Option<PriceData> {
        if env
            .storage()
            .persistent()
            .get::<_, bool>(&DataKey::Trap(asset.clone()))
            .unwrap_or(false)
        {
            panic!("oracle feed trapped");
        }
        if env
            .storage()
            .persistent()
            .get::<_, bool>(&DataKey::Unavailable(asset.clone()))
            .unwrap_or(false)
        {
            return None;
        }
        let data: PriceData = env
            .storage()
            .persistent()
            .get(&DataKey::Price(asset.clone(), timestamp))?;
        if let Some(retention) = env
            .storage()
            .persistent()
            .get::<_, u64>(&DataKey::Retention(asset))
        {
            let now = env.ledger().timestamp();
            let expires_at = data.timestamp.saturating_add(retention);
            if now > expires_at {
                return None;
            }
        }
        Some(data)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, MockAuth, MockAuthInvoke},
        Env, IntoVal,
    };

    fn setup() -> (Env, TestOracleClient<'static>, Address, Address) {
        let env = Env::default();
        let admin = Address::generate(&env);
        let id = env.register(TestOracle, (admin.clone(),));
        (env.clone(), TestOracleClient::new(&env, &id), id, admin)
    }

    #[test]
    fn price_lookup_round_trips() {
        let (env, client, id, admin) = setup();
        let asset = OracleAsset::Other(Symbol::new(&env, "XLM"));
        env.mock_all_auths();
        client.set_price(&asset, &123u64, &2_100_i128);
        assert_eq!(
            TestOracleClient::new(&env, &id).price(&asset, &123u64),
            Some(PriceData {
                price: 2_100,
                timestamp: 123
            })
        );
        assert_eq!(client.price(&asset, &124u64), None);
        let _ = admin;
    }

    #[test]
    fn retention_expires_historical_prices() {
        let (env, client, _id, _admin) = setup();
        let asset = OracleAsset::Other(Symbol::new(&env, "XLM"));
        env.mock_all_auths();
        client.set_retention(&asset, &100u64);
        client.set_price(&asset, &1_000u64, &2_100_i128);

        env.ledger().set_timestamp(1_050);
        assert_eq!(
            client.price(&asset, &1_000u64),
            Some(PriceData {
                price: 2_100,
                timestamp: 1_000
            })
        );

        // Exactly at the retention boundary the price is still readable.
        env.ledger().set_timestamp(1_100);
        assert!(client.price(&asset, &1_000u64).is_some());

        // One second past the boundary it is gone.
        env.ledger().set_timestamp(1_101);
        assert_eq!(client.price(&asset, &1_000u64), None);
    }

    #[test]
    fn zero_retention_expires_immediately_after_timestamp() {
        let (env, client, _id, _admin) = setup();
        let asset = OracleAsset::Other(Symbol::new(&env, "XLM"));
        env.mock_all_auths();
        client.set_retention(&asset, &0u64);
        client.set_price(&asset, &500u64, &1_000_i128);

        env.ledger().set_timestamp(500);
        assert!(client.price(&asset, &500u64).is_some());

        env.ledger().set_timestamp(501);
        assert_eq!(client.price(&asset, &500u64), None);
    }

    #[test]
    fn unavailable_feed_returns_none_for_any_timestamp() {
        let (env, client, _id, _admin) = setup();
        let asset = OracleAsset::Other(Symbol::new(&env, "XLM"));
        env.mock_all_auths();
        client.set_price(&asset, &123u64, &2_100_i128);
        client.set_unavailable(&asset, &true);
        assert_eq!(client.price(&asset, &123u64), None);
        client.set_unavailable(&asset, &false);
        assert!(client.price(&asset, &123u64).is_some());
    }

    #[test]
    fn trapped_feed_panics_on_read() {
        let (env, client, _id, _admin) = setup();
        let asset = OracleAsset::Other(Symbol::new(&env, "XLM"));
        env.mock_all_auths();
        client.set_price(&asset, &123u64, &2_100_i128);
        client.set_trap(&asset, &true);
        let result = client.try_price(&asset, &123u64);
        assert!(result.is_err());
        client.set_trap(&asset, &false);
        assert!(client.price(&asset, &123u64).is_some());
    }

    #[test]
    fn retention_and_feed_controls_require_admin() {
        let (env, client, id, admin) = setup();
        let attacker = Address::generate(&env);
        let asset = OracleAsset::Other(Symbol::new(&env, "XLM"));
        env.set_auths(&[]);
        let result = client
            .mock_auths(&[MockAuth {
                address: &attacker,
                invoke: &MockAuthInvoke {
                    contract: &id,
                    fn_name: "set_retention",
                    args: (asset.clone(), 100u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_set_retention(&asset, &100u64);
        assert!(result.is_err());
        env.set_auths(&[]);
        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &id,
                    fn_name: "set_retention",
                    args: (asset.clone(), 100u64).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_retention(&asset, &100u64);
        assert_eq!(client.retention(&asset), Some(100));
    }

    #[test]
    fn wrong_caller_cannot_set_price() {
        let (env, client, id, admin) = setup();
        let attacker = Address::generate(&env);
        let asset = OracleAsset::Other(Symbol::new(&env, "XLM"));
        env.set_auths(&[]);
        let result = client
            .mock_auths(&[MockAuth {
                address: &attacker,
                invoke: &MockAuthInvoke {
                    contract: &id,
                    fn_name: "set_price",
                    args: (asset.clone(), 123u64, 2_100_i128).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .try_set_price(&asset, &123u64, &2_100_i128);
        assert!(result.is_err());
        // The admin still can.
        env.set_auths(&[]);
        client
            .mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &id,
                    fn_name: "set_price",
                    args: (asset.clone(), 123u64, 2_100_i128).into_val(&env),
                    sub_invokes: &[],
                },
            }])
            .set_price(&asset, &123u64, &2_100_i128);
    }
}
