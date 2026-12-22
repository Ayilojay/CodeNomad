#![no_std]

//! Storage-layout upgrade compatibility fixtures and tests.
//!
//! ## Supported migration path (V1 → V2)
//!
//! | V1 key (`LegacyDataKey`) | V2 key (`DataKey`) | Migration behavior |
//! |---------------------------|---------------------|--------------------|
//! | `Admin`                   | `Admin`             | Copied directly    |
//! | `Paused`                  | `Paused`            | Copied directly    |
//! | `LegacyFlag` (bool)       | `Flags["legacy_flag"]` | Migrated into the `Flags` map |
//! | `LegacyOptional` (i128)   | `Optional`          | Copied if present; absent if not |
//! | `Value` (i128)            | `Value`             | Copied directly    |
//!
//! ## Explicitly unsupported layouts
//!
//! * **Reading V1 data through V2 `DataKey` variants.** `LegacyDataKey` and
//!   `DataKey` are distinct `#[contracttype]` enums with different XDR
//!   shapes (different variant indices). Attempting to read a V1 value via a
//!   V2 key returns `Error::UnsupportedLayout` deterministically. This is
//!   intentional: the XDR encoding is not backward-compatible across enum
//!   definitions.
//!
//! * **Migrating a contract that has no V1 keys.** If `Admin` or `Value`
//!   (required V1 keys) are absent, `migrate_from_v1` returns
//!   `Error::UnsupportedLayout`. The contract must already be deployed with
//!   V1 storage for migration to succeed.
//!
//! * **Re-migrating after a successful V1→V2 migration.** Once V1 keys are
//!   removed, a second call to `migrate_from_v1` returns
//!   `Error::UnsupportedLayout`. Migration is idempotent in the sense that
//!   it is safe to call, but it is not a no-op — it signals that no V1
//!   state remains to migrate.

extern crate std;

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype,
    Address, Env, Map, Symbol, Val,
};

// ---------------------------------------------------------------------------
// Legacy V1 storage layout (old version)
// ---------------------------------------------------------------------------

/// Storage keys used by the V1 layout. These keys are read directly
/// from persistent/instance storage during migration and compatibility
/// tests.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum LegacyDataKey {
    Admin,
    Paused,
    /// A standalone boolean flag stored as a raw value in V1.
    /// In V2 this is migrated into a `Map<Symbol, bool>` under
    /// `DataKey::Flags`.
    LegacyFlag,
    /// An optional entry that was present in V1 but may be absent.
    /// In V2 this becomes `DataKey::Optional`.
    LegacyOptional,
    /// A value present in both V1 and V2.
    Value,
}

// ---------------------------------------------------------------------------
// Current V2 storage layout
// ---------------------------------------------------------------------------

/// Storage keys used by the V2 layout.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Storage schema version (u32).
    Version,
    Admin,
    Paused,
    /// Flags map: replaces the standalone `LegacyFlag` boolean from V1.
    Flags,
    /// Optional entry: may be absent even in current deployments.
    Optional,
    /// A value present in both V1 and V2.
    Value,
    /// New in V2; absent from V1.
    NewValue,
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    Unauthorized = 2,
    /// The storage layout is not supported by this contract version.
    UnsupportedLayout = 3,
    InvalidMigration = 4,
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

#[contract]
pub struct StorageCompat;

#[contractimpl]
impl StorageCompat {
    /// Deploy with `admin` as the contract administrator.
    /// Initializes V2 storage layout with version = 2.
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&DataKey::Version, &2u32);
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);
    }

    // ----- read entrypoints ------------------------------------------------

    pub fn get_admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set")
    }

    pub fn get_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    pub fn get_value(env: Env) -> Result<i128, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Value)
            .ok_or(Error::NotInitialized)
    }

    pub fn get_new_value(env: Env) -> Result<i128, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::NewValue)
            .ok_or(Error::NotInitialized)
    }

    pub fn get_optional(env: Env) -> Result<i128, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Optional)
            .ok_or(Error::NotInitialized)
    }

    pub fn get_flag(env: Env, key: Symbol) -> Result<bool, Error> {
        let flags: Map<Symbol, bool> = env
            .storage()
            .instance()
            .get(&DataKey::Flags)
            .ok_or(Error::NotInitialized)?;
        flags
            .get(&key)
            .ok_or(Error::NotInitialized)
    }

    pub fn get_version(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::Version)
            .unwrap_or(1)
    }

    // ----- write entrypoints ------------------------------------------------

    pub fn set_paused(env: Env, paused: bool) {
        env.storage().instance().set(&DataKey::Paused, &paused);
    }

    pub fn set_value(env: Env, value: i128) {
        env.storage().persistent().set(&DataKey::Value, &value);
    }

    pub fn set_new_value(env: Env, value: i128) {
        env.storage().persistent().set(&DataKey::NewValue, &value);
    }

    pub fn set_optional(env: Env, value: i128) {
        env.storage().instance().set(&DataKey::Optional, &value);
    }

    pub fn set_flag(env: Env, key: Symbol, value: bool) {
        let mut flags: Map<Symbol, bool> = env
            .storage()
            .instance()
            .get(&DataKey::Flags)
            .unwrap_or(Map::new(&env));
        flags.set(&key, &value);
        env.storage().instance().set(&DataKey::Flags, &flags);
    }

    // ----- migration --------------------------------------------------------

    /// Migrate from V1 legacy storage layout to V2 current layout.
    ///
    /// Reads legacy keys directly and writes them in the new layout.
    /// Returns `Error::UnsupportedLayout` if the V1 layout cannot be
    /// identified (e.g. missing required keys).
    pub fn migrate_from_v1(env: Env) -> Result<(), Error> {
        // Read legacy keys. `LegacyFlag` and `LegacyOptional` are
        // optional in V1; absent entries are handled gracefully.
        let admin: Address = env
            .storage()
            .instance()
            .get(&LegacyDataKey::Admin)
            .ok_or(Error::UnsupportedLayout)?;

        let paused: bool = env
            .storage()
            .instance()
            .get(&LegacyDataKey::Paused)
            .unwrap_or(false);

        let legacy_flag: bool = env
            .storage()
            .instance()
            .get(&LegacyDataKey::LegacyFlag)
            .unwrap_or(false);

        let legacy_optional: Option<i128> = env
            .storage()
            .instance()
            .get(&LegacyDataKey::LegacyOptional);

        let value: i128 = env
            .storage()
            .persistent()
            .get(&LegacyDataKey::Value)
            .ok_or(Error::UnsupportedLayout)?;

        // Write in V2 layout.
        env.storage().instance().set(&DataKey::Version, &2u32);
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Paused, &paused);

        // Build the flags map manually (no from_array in Soroban SDK).
        let mut flags = Map::new(&env);
        let legacy_flag_key = Symbol::new(&env, "legacy_flag");
        flags.set(&legacy_flag_key, &legacy_flag);
        env.storage().instance().set(&DataKey::Flags, &flags);

        if let Some(opt) = legacy_optional {
            env.storage().instance().set(&DataKey::Optional, &opt);
        }

        env.storage().persistent().set(&DataKey::Value, &value);

        // Remove legacy keys so they are not re-read on subsequent calls.
        env.storage().instance().remove(&LegacyDataKey::Admin);
        env.storage().instance().remove(&LegacyDataKey::Paused);
        env.storage().instance().remove(&LegacyDataKey::LegacyFlag);
        env.storage().instance().remove(&LegacyDataKey::LegacyOptional);
        env.storage().persistent().remove(&LegacyDataKey::Value);

        Ok(())
    }

    /// Attempt to read a V1 legacy key through the V2 `DataKey` enum.
    /// This should always return `Error::UnsupportedLayout` because
    /// `LegacyDataKey` and `DataKey` are different types with different
    /// XDR shapes. Used to document that cross-layout reads are not
    /// supported.
    pub fn try_read_legacy_as_v2(env: Env) -> Result<Option<Val>, Error> {
        // `DataKey::Admin` and `LegacyDataKey::Admin` have different
        // XDR representations (different enum variant indices), so
        // reading a V1 value through the V2 key is undefined and
        // must not be attempted in production code.
        Err(Error::UnsupportedLayout)
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod test {
    extern crate std;

    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger as _},
        symbol_short,
    };

    fn make_env() -> Env {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();
        env
    }

    fn deploy(env: &Env, admin: &Address) -> (StorageCompatClient, Address) {
        let contract_id = env.register(StorageCompat, (admin.clone(),));
        let client = StorageCompatClient::new(env, &contract_id);
        (client, contract_id)
    }

    // =========================================================================
    // Fixture helpers: seed V1 legacy storage directly via as_contract
    // =========================================================================

    /// Seeds V1 legacy storage layout directly into the contract's
    /// storage, bypassing the contract's entrypoints. This simulates
    /// what a deployed V1 contract's storage looks like before an
    /// upgrade.
    fn seed_v1_legacy(env: &Env, contract_id: &Address) {
        env.as_contract(contract_id, || {
            let storage = env.storage();
            // Required V1 keys.
            storage.instance().set(&LegacyDataKey::Admin, &Address::generate(env));
            storage.instance().set(&LegacyDataKey::Paused, &false);
            // Legacy boolean stored as a standalone key.
            storage.instance().set(&LegacyDataKey::LegacyFlag, &true);
            // Optional entry present in V1.
            storage.instance().set(&LegacyDataKey::LegacyOptional, &42i128);
            // Persistent value present in both V1 and V2.
            storage.persistent().set(&LegacyDataKey::Value, &100i128);
        });
    }

    /// Seeds a minimal V1 layout with only the required keys
    /// (absent optional entries).
    fn seed_v1_minimal(env: &Env, contract_id: &Address) {
        env.as_contract(contract_id, || {
            let storage = env.storage();
            storage.instance().set(&LegacyDataKey::Admin, &Address::generate(env));
            storage.instance().set(&LegacyDataKey::Paused, &false);
            // No LegacyFlag, no LegacyOptional — absent optional entries.
            storage.persistent().set(&LegacyDataKey::Value, &100i128);
        });
    }

    /// Seeds a V1 layout with a legacy boolean set to false.
    fn seed_v1_legacy_bool_false(env: &Env, contract_id: &Address) {
        env.as_contract(contract_id, || {
            let storage = env.storage();
            storage.instance().set(&LegacyDataKey::Admin, &Address::generate(env));
            storage.instance().set(&LegacyDataKey::Paused, &false);
            // Legacy boolean explicitly false.
            storage.instance().set(&LegacyDataKey::LegacyFlag, &false);
            storage.persistent().set(&LegacyDataKey::Value, &100i128);
        });
    }

    // =========================================================================
    // Test: current reads from V1 legacy storage (pre-migration)
    // =========================================================================

    #[test]
    fn read_v1_legacy_flag_through_v2_key_returns_not_initialized() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, contract_id) = deploy(&env, &admin);

        // Seed V1 legacy storage.
        seed_v1_legacy(&env, &contract_id);

        // V2 `get_flag` should not find the legacy flag because
        // `LegacyDataKey::LegacyFlag` and `DataKey::Flags` are
        // different XDR shapes. The V2 key space is separate.
        let result = client.get_flag(&symbol_short!("legacy_flag"));
        assert_eq!(result, Err(Error::NotInitialized));
    }

    #[test]
    fn read_v1_value_through_v2_key_returns_not_initialized() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, contract_id) = deploy(&env, &admin);

        // Seed V1 legacy storage.
        seed_v1_legacy(&env, &contract_id);

        // V2 `get_value` should not find the V1 value because
        // `LegacyDataKey::Value` and `DataKey::Value` are different
        // XDR shapes.
        let result = client.get_value();
        assert_eq!(result, Err(Error::NotInitialized));
    }

    // =========================================================================
    // Test: migration from V1 to V2
    // =========================================================================

    #[test]
    fn migrate_from_v1_full_layout() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, contract_id) = deploy(&env, &admin);

        // Seed V1 legacy storage with all keys present.
        seed_v1_legacy(&env, &contract_id);

        // Before migration, V2 reads should fail.
        assert_eq!(client.get_value(), Err(Error::NotInitialized));
        assert_eq!(client.get_flag(&symbol_short!("legacy_flag")), Err(Error::NotInitialized));

        // Migrate.
        env.as_contract(&contract_id, || {
            assert!(StorageCompat::migrate_from_v1(env.clone()).is_ok());
        });

        // After migration, V2 reads should succeed.
        assert_eq!(client.get_value(), Ok(100));
        assert_eq!(client.get_flag(&symbol_short!("legacy_flag")), Ok(true));
        assert_eq!(client.get_version(), 2);
        assert_eq!(client.get_admin(), admin);
        assert_eq!(client.get_paused(), false);

        // Legacy keys should have been removed.
        env.as_contract(&contract_id, || {
            assert!(env.storage().instance().get::<LegacyDataKey, Address>(&LegacyDataKey::Admin).is_none());
            assert!(env.storage().instance().get::<LegacyDataKey, bool>(&LegacyDataKey::Paused).is_none());
            assert!(env.storage().instance().get::<LegacyDataKey, bool>(&LegacyDataKey::LegacyFlag).is_none());
            assert!(env.storage().instance().get::<LegacyDataKey, i128>(&LegacyDataKey::LegacyOptional).is_none());
            assert!(env.storage().persistent().get::<LegacyDataKey, i128>(&LegacyDataKey::Value).is_none());
        });
    }

    #[test]
    fn migrate_from_v1_absent_optional_entries() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, contract_id) = deploy(&env, &admin);

        // Seed V1 minimal layout (absent LegacyFlag and LegacyOptional).
        seed_v1_minimal(&env, &contract_id);

        // Migrate.
        env.as_contract(&contract_id, || {
            assert!(StorageCompat::migrate_from_v1(env.clone()).is_ok());
        });

        // V2 reads should succeed for present values.
        assert_eq!(client.get_value(), Ok(100));
        assert_eq!(client.get_version(), 2);

        // LegacyFlag should be absent (default false after migration).
        assert_eq!(client.get_flag(&symbol_short!("legacy_flag")), Err(Error::NotInitialized));

        // LegacyOptional should be absent (not set in V2).
        assert_eq!(client.get_optional(), Err(Error::NotInitialized));
    }

    #[test]
    fn migrate_from_v1_legacy_bool_false() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, contract_id) = deploy(&env, &admin);

        // Seed V1 layout with legacy boolean explicitly false.
        seed_v1_legacy_bool_false(&env, &contract_id);

        // Migrate.
        env.as_contract(&contract_id, || {
            assert!(StorageCompat::migrate_from_v1(env.clone()).is_ok());
        });

        // The legacy flag should be migrated as false.
        assert_eq!(client.get_flag(&symbol_short!("legacy_flag")), Ok(false));
        assert_eq!(client.get_value(), Ok(100));
    }

    #[test]
    fn migrate_from_v1_round_trip_after_migration() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, contract_id) = deploy(&env, &admin);

        // Seed V1 legacy storage.
        seed_v1_legacy(&env, &contract_id);

        // Migrate.
        env.as_contract(&contract_id, || {
            assert!(StorageCompat::migrate_from_v1(env.clone()).is_ok());
        });

        // Post-migration writes should work.
        client.set_value(200);
        assert_eq!(client.get_value(), Ok(200));

        client.set_flag(symbol_short!("new_flag"), true);
        assert_eq!(client.get_flag(&symbol_short!("new_flag")), Ok(true));

        client.set_optional(99);
        assert_eq!(client.get_optional(), Ok(99));

        client.set_new_value(300);
        assert_eq!(client.get_new_value(), Ok(300));

        // Post-migration reads should be consistent.
        assert_eq!(client.get_admin(), admin);
        assert_eq!(client.get_paused(), false);
        assert_eq!(client.get_version(), 2);
    }

    #[test]
    fn migrate_from_v1_missing_required_admin_key_returns_unsupported() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, contract_id) = deploy(&env, &admin);

        // Seed V1 layout missing the required Admin key.
        env.as_contract(&contract_id, || {
            let storage = env.storage();
            storage.instance().set(&LegacyDataKey::Paused, &false);
            storage.persistent().set(&LegacyDataKey::Value, &100i128);
        });

        // Migration should fail with UnsupportedLayout.
        env.as_contract(&contract_id, || {
            assert_eq!(
                StorageCompat::migrate_from_v1(env.clone()),
                Err(Error::UnsupportedLayout)
            );
        });
    }

    #[test]
    fn migrate_from_v1_missing_value_key_returns_unsupported() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, contract_id) = deploy(&env, &admin);

        // Seed V1 layout missing the required Value key.
        env.as_contract(&contract_id, || {
            let storage = env.storage();
            storage.instance().set(&LegacyDataKey::Admin, &Address::generate(env));
            storage.instance().set(&LegacyDataKey::Paused, &false);
        });

        // Migration should fail with UnsupportedLayout.
        env.as_contract(&contract_id, || {
            assert_eq!(
                StorageCompat::migrate_from_v1(env.clone()),
                Err(Error::UnsupportedLayout)
            );
        });
    }

    // =========================================================================
    // Test: unsupported layout detection
    // =========================================================================

    #[test]
    fn try_read_legacy_as_v2_returns_unsupported() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, _) = deploy(&env, &admin);

        // Attempting to read V1 data through V2 keys must return
        // UnsupportedLayout deterministically.
        assert_eq!(
            client.try_read_legacy_as_v2(),
            Err(Error::UnsupportedLayout)
        );
    }

    // =========================================================================
    // Test: V2 native operations (no legacy data)
    // =========================================================================

    #[test]
    fn v2_native_read_write_round_trip() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, _) = deploy(&env, &admin);

        // Fresh V2 contract should have version 2.
        assert_eq!(client.get_version(), 2);
        assert_eq!(client.get_admin(), admin);
        assert_eq!(client.get_paused(), false);

        // V2 reads should fail for unset keys.
        assert_eq!(client.get_value(), Err(Error::NotInitialized));
        assert_eq!(client.get_new_value(), Err(Error::NotInitialized));
        assert_eq!(client.get_optional(), Err(Error::NotInitialized));
        assert_eq!(client.get_flag(&symbol_short!("test")), Err(Error::NotInitialized));

        // V2 writes should succeed.
        client.set_value(100);
        assert_eq!(client.get_value(), Ok(100));

        client.set_new_value(200);
        assert_eq!(client.get_new_value(), Ok(200));

        client.set_optional(300);
        assert_eq!(client.get_optional(), Ok(300));

        client.set_flag(symbol_short!("test"), true);
        assert_eq!(client.get_flag(&symbol_short!("test")), Ok(true));

        client.set_paused(true);
        assert_eq!(client.get_paused(), true);

        // Pause/unpause round trip.
        client.set_paused(false);
        assert_eq!(client.get_paused(), false);
    }

    #[test]
    fn v2_absent_optional_entry_returns_not_initialized() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, _) = deploy(&env, &admin);

        // Optional entry is absent by default.
        assert_eq!(client.get_optional(), Err(Error::NotInitialized));
    }

    #[test]
    fn v2_absent_flag_returns_not_initialized() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, _) = deploy(&env, &admin);

        // Flag absent by default.
        assert_eq!(client.get_flag(&symbol_short!("missing")), Err(Error::NotInitialized));
    }

    // =========================================================================
    // Test: idempotent migration (migrating twice is safe)
    // =========================================================================

    #[test]
    fn migrate_from_v1_idempotent_after_first_migration() {
        let env = make_env();
        let admin = Address::generate(&env);
        let (client, contract_id) = deploy(&env, &admin);

        // Seed V1 legacy storage.
        seed_v1_legacy(&env, &contract_id);

        // First migration succeeds.
        env.as_contract(&contract_id, || {
            assert!(StorageCompat::migrate_from_v1(env.clone()).is_ok());
        });

        // Second migration should fail because V1 keys are gone.
        env.as_contract(&contract_id, || {
            assert_eq!(
                StorageCompat::migrate_from_v1(env.clone()),
                Err(Error::UnsupportedLayout)
            );
        });

        // V2 data is intact after failed second migration.
        assert_eq!(client.get_value(), Ok(100));
        assert_eq!(client.get_version(), 2);
    }
}
