//! The treasury's accounting trail (docs/treasury-accounting.md).
//!
//! Every operation that moves collateral, yield principal, shares or queued
//! withdrawals emits exactly one [`AccountingRecord`]. Records are numbered
//! `1, 2, 3, ...` without gaps, so `(treasury contract id, op_id)` identifies
//! an operation forever and a missing record is always visible as a hole.
//!
//! Each record carries both the operation's own `delta` and the `booked`
//! totals after it. An indexer can therefore replay the deltas and check every
//! step, and [`AccountingCheckpoint`] lets it compare the end of the replay
//! with the contract's real balances in one atomic read.
//!
//! The booked totals are never quietly corrected. Collateral that moved
//! without a treasury operation (a direct token transfer, or market-core's
//! permissionless `sweep_fees`) gets its own `unattributed` record, emitted
//! just before the next operation.

use soroban_sdk::{contractevent, contracttype, symbol_short, token, Address, Env, Symbol, Vec};

use crate::{BlendPoolClient, DataKey, Error, GlobalConfig, Treasury, YieldVenue};

/// Version of the record layout, carried by every record.
pub const ACCOUNTING_VERSION: u32 = 1;

const STATE: Symbol = symbol_short!("ACCT");

/// The four quantities the trail accounts for. Used both as signed deltas and
/// as totals.
#[contracttype]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Balances {
    /// Collateral held by the treasury contract itself.
    pub liquid: i128,
    /// Principal supplied to the Blend venue, before any interest.
    pub yield_principal: i128,
    /// Total share supply, including the dead shares of the first mint.
    pub shares: i128,
    /// Collateral owed to queued withdrawals (part of `liquid`, not extra).
    pub queue_reserved: i128,
}

impl Balances {
    fn add(&self, o: &Balances) -> Result<Balances, Error> {
        let add = |a: i128, b: i128| a.checked_add(b).ok_or(Error::InvalidAmount);
        Ok(Balances {
            liquid: add(self.liquid, o.liquid)?,
            yield_principal: add(self.yield_principal, o.yield_principal)?,
            shares: add(self.shares, o.shares)?,
            queue_reserved: add(self.queue_reserved, o.queue_reserved)?,
        })
    }

    fn sub(&self, o: &Balances) -> Result<Balances, Error> {
        let sub = |a: i128, b: i128| a.checked_sub(b).ok_or(Error::InvalidAmount);
        Ok(Balances {
            liquid: sub(self.liquid, o.liquid)?,
            yield_principal: sub(self.yield_principal, o.yield_principal)?,
            shares: sub(self.shares, o.shares)?,
            queue_reserved: sub(self.queue_reserved, o.queue_reserved)?,
        })
    }

    /// Only collateral moved.
    pub(crate) fn liquid(amount: i128) -> Balances {
        Balances {
            liquid: amount,
            ..Balances::default()
        }
    }
}

/// Stored head of the trail.
#[contracttype]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct AccountingState {
    pub version: u32,
    /// `op_id` of the newest record. 0 means the trail is not open yet: an
    /// upgraded treasury opens it with its first operation.
    pub last_op_id: u64,
    pub booked: Balances,
    /// Sum of all realized PnL recorded since the trail was opened.
    pub realized_pnl: i128,
}

/// Booked totals next to actual balances, read in one invocation so they
/// belong to the same ledger.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountingCheckpoint {
    pub ledger: u32,
    pub timestamp: u64,
    pub collateral: Address,
    pub state: AccountingState,
    pub actual: Balances,
    /// What the Blend venue reports for the treasury. `None` when no venue is
    /// set or it could not be read; never replaced by a guess.
    pub yield_value: Option<i128>,
}

/// One accounting record.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountingRecord {
    #[topic]
    pub op_id: u64,
    /// See [`OpKind`].
    #[topic]
    pub kind: Symbol,
    pub version: u32,
    /// Ledger close time (unix seconds) and sequence of the operation.
    pub timestamp: u64,
    pub ledger: u32,
    /// The other side: depositor, share owner, recipient, agent, successor
    /// treasury or Blend pool, depending on `kind`.
    pub party: Option<Address>,
    /// Market-core the `legs` refer to; market ids restart in every core.
    pub core: Option<Address>,
    /// `(market_id, amount)`: collateral received from (+) or sent to (-)
    /// each market. For `pnl` records, the PnL realized in that market.
    pub legs: Vec<(u64, i128)>,
    /// Withdrawal ticket, 0 when none is involved.
    pub ticket_id: u64,
    pub delta: Balances,
    /// PnL realized by this record; 0 for everything but `pnl`.
    pub realized_pnl: i128,
    /// Totals after this record.
    pub booked: Balances,
}

/// What an [`AccountingRecord`] describes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OpKind {
    /// Trail opened by the constructor; `delta` is the initial funding.
    Genesis,
    /// Trail opened on a treasury that already had history (after an
    /// upgrade); `delta` is everything it held before the next operation.
    Baseline,
    Deposit,
    /// `request_withdraw`: the part paid at once, plus what was queued.
    Withdraw,
    /// `claim_withdraw`: payment of a queued ticket.
    Claim,
    EmergencyWithdraw,
    /// `withdraw`: collateral moved out by the admin, no shares burned.
    AdminWithdraw,
    /// Seed collateral of a market the treasury created.
    Seed,
    Buy,
    Sell,
    Redeem,
    LpClaim,
    RedeemBatch,
    LpClaimBatch,
    LpFee,
    ProtocolFee,
    YieldSupply,
    YieldRecall,
    Pnl,
    /// A market handed to the successor treasury; no collateral moves.
    MigrateOut,
    /// Balance change no treasury operation explains.
    Unattributed,
}

impl OpKind {
    fn symbol(self, env: &Env) -> Symbol {
        Symbol::new(
            env,
            match self {
                OpKind::Genesis => "genesis",
                OpKind::Baseline => "baseline",
                OpKind::Deposit => "deposit",
                OpKind::Withdraw => "withdraw",
                OpKind::Claim => "claim",
                OpKind::EmergencyWithdraw => "emergency_withdraw",
                OpKind::AdminWithdraw => "admin_withdraw",
                OpKind::Seed => "seed",
                OpKind::Buy => "buy",
                OpKind::Sell => "sell",
                OpKind::Redeem => "redeem",
                OpKind::LpClaim => "lp_claim",
                OpKind::RedeemBatch => "redeem_batch",
                OpKind::LpClaimBatch => "lp_claim_batch",
                OpKind::LpFee => "lp_fee",
                OpKind::ProtocolFee => "protocol_fee",
                OpKind::YieldSupply => "yield_supply",
                OpKind::YieldRecall => "yield_recall",
                OpKind::Pnl => "pnl",
                OpKind::MigrateOut => "migrate_out",
                OpKind::Unattributed => "unattributed",
            },
        )
    }
}

/// An operation about to be recorded. Build with [`Op::new`].
pub(crate) struct Op {
    kind: OpKind,
    party: Option<Address>,
    core: Option<Address>,
    legs: Vec<(u64, i128)>,
    ticket_id: u64,
    delta: Balances,
    realized_pnl: i128,
}

impl Op {
    pub(crate) fn new(env: &Env, kind: OpKind, delta: Balances) -> Op {
        Op {
            kind,
            party: None,
            core: None,
            legs: Vec::new(env),
            ticket_id: 0,
            delta,
            realized_pnl: 0,
        }
    }

    pub(crate) fn party(mut self, party: &Address) -> Op {
        self.party = Some(party.clone());
        self
    }

    pub(crate) fn market(mut self, core: &Address, market_id: u64, amount: i128) -> Op {
        self.core = Some(core.clone());
        self.legs.push_back((market_id, amount));
        self
    }

    pub(crate) fn legs(mut self, core: &Address, legs: Vec<(u64, i128)>) -> Op {
        self.core = Some(core.clone());
        self.legs = legs;
        self
    }

    pub(crate) fn ticket(mut self, ticket_id: u64) -> Op {
        self.ticket_id = ticket_id;
        self
    }

    pub(crate) fn pnl(mut self, pnl: i128) -> Op {
        self.realized_pnl = pnl;
        self
    }

    /// Books the operation. Call it *after* the money moved: the actual
    /// balances are compared with `booked + delta`, and any difference is
    /// recorded first as `unattributed`.
    pub(crate) fn record(self, env: &Env, global: &GlobalConfig) -> Result<(), Error> {
        let actual = actual(env, global);
        let mut state = match load(env) {
            Some(state) => state,
            None => open(env, OpKind::Baseline, actual.sub(&self.delta)?, None)?,
        };
        let drift = actual.sub(&state.booked.add(&self.delta)?)?;
        if drift != Balances::default() {
            append(env, &mut state, Op::new(env, OpKind::Unattributed, drift))?;
        }
        append(env, &mut state, self)?;
        env.storage().instance().set(&STATE, &state);
        Ok(())
    }
}

/// Opens the trail of a freshly constructed treasury.
pub(crate) fn genesis(env: &Env, global: &GlobalConfig, admin: &Address) -> Result<(), Error> {
    let state = open(env, OpKind::Genesis, actual(env, global), Some(admin))?;
    env.storage().instance().set(&STATE, &state);
    Ok(())
}

pub(crate) fn checkpoint(env: &Env, global: &GlobalConfig) -> AccountingCheckpoint {
    AccountingCheckpoint {
        ledger: env.ledger().sequence(),
        timestamp: env.ledger().timestamp(),
        collateral: global.collateral.clone(),
        state: load(env).unwrap_or_default(),
        actual: actual(env, global),
        yield_value: yield_value(env),
    }
}

fn load(env: &Env) -> Option<AccountingState> {
    env.storage().instance().get(&STATE)
}

fn open(
    env: &Env,
    kind: OpKind,
    opening: Balances,
    party: Option<&Address>,
) -> Result<AccountingState, Error> {
    let mut state = AccountingState {
        version: ACCOUNTING_VERSION,
        last_op_id: 0,
        booked: Balances::default(),
        realized_pnl: 0,
    };
    let mut op = Op::new(env, kind, opening);
    op.party = party.cloned();
    append(env, &mut state, op)?;
    Ok(state)
}

fn append(env: &Env, state: &mut AccountingState, op: Op) -> Result<(), Error> {
    state.last_op_id = state
        .last_op_id
        .checked_add(1)
        .ok_or(Error::InvalidAmount)?;
    state.booked = state.booked.add(&op.delta)?;
    state.realized_pnl = state
        .realized_pnl
        .checked_add(op.realized_pnl)
        .ok_or(Error::InvalidAmount)?;
    AccountingRecord {
        op_id: state.last_op_id,
        kind: op.kind.symbol(env),
        version: ACCOUNTING_VERSION,
        timestamp: env.ledger().timestamp(),
        ledger: env.ledger().sequence(),
        party: op.party,
        core: op.core,
        legs: op.legs,
        ticket_id: op.ticket_id,
        delta: op.delta,
        realized_pnl: op.realized_pnl,
        booked: state.booked,
    }
    .publish(env);
    Ok(())
}

fn actual(env: &Env, global: &GlobalConfig) -> Balances {
    let stored = |key: DataKey| env.storage().instance().get(&key).unwrap_or(0i128);
    Balances {
        liquid: token::TokenClient::new(env, &global.collateral)
            .balance(&env.current_contract_address()),
        yield_principal: stored(DataKey::YieldPrincipal),
        shares: Treasury::total_shares(env.clone()),
        queue_reserved: Treasury::queue_reserved(env.clone()),
    }
}

fn yield_value(env: &Env) -> Option<i128> {
    let venue: YieldVenue = env.storage().instance().get(&DataKey::YieldVenue)?;
    match BlendPoolClient::new(env, &venue.pool).try_get_positions(&env.current_contract_address())
    {
        Ok(Ok(positions)) => Some(positions.supply_shares),
        _ => None,
    }
}
