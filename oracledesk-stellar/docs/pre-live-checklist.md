# Pre-live deployment checklist

Run every item in sections A–G before enabling live signing. Each item is a
checkbox. Do not proceed to the next section until every checkbox in the current
one is checked. The final gate (section G) must not be opened until all of A–F
are complete.

---

## Environment variables

Set these before running any command below. Required variables are marked (R);
optional variables are marked (O) — their absence causes the agent to use a
documented default.

| Variable | R/O | Purpose |
|---|---|---|
| `SOROBAN_RPC_URL` | R | Soroban RPC endpoint. No default; must be set explicitly. |
| `SOROBAN_NETWORK_PASSPHRASE` | O | Must equal the canonical passphrase for your network if set (see _Network IDs_ below). Omit to let the agent derive it from `STELLAR_NETWORK`. |
| `CONTRACT_TREASURY` | R | `C...` address of the deployed treasury contract. |
| `CONTRACT_MARKET_CORE` | R | `C...` address of the deployed market-core contract. |
| `CONTRACT_RESOLVER` | R | `C...` address of the deployed resolver contract. |
| `CONTRACT_TIMELOCK` | R | `C...` address of the deployed timelock contract. |
| `AGENT_PUBLIC_KEY` | R | `G...` address the agent acts as. Never the deployment key. |
| `AGENT_LEASE_PATH` | O | Path for the file-based lease lock. Defaults to `.agent-state/agent.lock` beside `AGENT_STATE_PATH`. Must not be `/tmp` in production. |
| `AGENT_STATE_PATH` | O | Path for the agent state file. Defaults to `.agent-state/state.json`. Must be on a durable volume. |

### Network IDs

Two networks are supported. RPC URLs are **not** hardcoded; set `SOROBAN_RPC_URL`
or pass `--rpc-url` on every command below.

| Network name | `STELLAR_NETWORK` value | Canonical passphrase |
|---|---|---|
| Testnet | `testnet` | `Test SDF Network ; September 2015` |
| Mainnet (pubnet) | `mainnet` | `Public Global Stellar Network ; September 2015` |

---

## A. Contract deployment addresses

- [ ] `deployments/testnet.json` (or the network-specific manifest) exists and
  is not empty.

  ```
  cat deployments/testnet.json | jq '{
    market_core: .contracts.market_core,
    resolver:    .contracts.resolver,
    treasury:    .contracts.treasury,
    reasoning_registry: .contracts.reasoning_registry,
    timelock:    .contracts.timelock
  }'
  ```

  **Expected**: all five fields are non-empty strings starting with `C`.
  Any `null` or empty value means the contract was not deployed; re-run
  `scripts/deploy-testnet.sh` for the missing contract before continuing.

- [ ] Treasury global config is readable and contains the expected fields.

  ```
  stellar contract invoke \
    --id $CONTRACT_TREASURY \
    --source-account $AGENT_PUBLIC_KEY \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- get_global
  ```

  **Expected**: the JSON response includes `collateral`, `market_core`, and
  `max_trade` fields with non-null values.

- [ ] Market-core market count is readable.

  ```
  stellar contract invoke \
    --id $CONTRACT_MARKET_CORE \
    --source-account $AGENT_PUBLIC_KEY \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- market_count
  ```

  **Expected**: a non-negative integer (zero is acceptable on a fresh
  deployment; a negative value or an error indicates a corrupted state).

---

## B. Treasury risk caps

- [ ] Global trade and exposure limits are within your operational plan.

  ```
  stellar contract invoke \
    --id $CONTRACT_TREASURY \
    --source-account $AGENT_PUBLIC_KEY \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- get_global
  ```

  **Verify manually**: `max_trade`, `max_market`, `max_daily`, and
  `max_net_exposure` are expressed in 7-decimal USDC stroops
  (e.g. `2000000000` = 200 USDC). Confirm each value fits your
  operational plan before proceeding. There is no programmatic threshold
  here: you are responsible for verifying the numbers make sense.

- [ ] Drawdown controls match your operational plan.

  ```
  stellar contract invoke \
    --id $CONTRACT_TREASURY \
    --source-account $AGENT_PUBLIC_KEY \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- get_drawdown_config
  ```

  **Verify manually**: `max_drawdown` (in stroops) and `window_days`
  are within acceptable limits for your operation.

- [ ] Market creation policy matches your operational plan.

  ```
  stellar contract invoke \
    --id $CONTRACT_TREASURY \
    --source-account $AGENT_PUBLIC_KEY \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- get_creation_policy
  ```

  **Verify manually**: `max_seed` (maximum USDC seeded per market) and
  `max_markets_per_window` are within your plan.

---

## C. Agent signer allowlist and key isolation

- [ ] The agent policy is registered in the treasury with correct roles and
  sub-budgets.

  ```
  stellar contract invoke \
    --id $CONTRACT_TREASURY \
    --source-account $AGENT_PUBLIC_KEY \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- get_agent --agent $AGENT_PUBLIC_KEY
  ```

  **Expected**: the response includes `roles` (non-zero bitmask), `max_trade`,
  `max_daily`, and `active: true`. An `active: false` or missing entry means
  the `execute_agent` call has not run yet (the timelock delay has not
  elapsed); re-run `scripts/deploy-testnet.sh` after the delay.

- [ ] The agent key is **not** the treasury admin key. Fetch the admin and
  compare it manually.

  ```
  stellar contract invoke \
    --id $CONTRACT_TREASURY \
    --source-account $AGENT_PUBLIC_KEY \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- get_admin
  ```

  **Expected**: the returned `G...` address is **different** from
  `$AGENT_PUBLIC_KEY`. If they are equal, the agent is operating as the
  treasury admin — stop and re-generate a dedicated agent keypair.

- [ ] The agent key is **not** the resolver admin key.

  ```
  stellar contract invoke \
    --id $CONTRACT_RESOLVER \
    --source-account $AGENT_PUBLIC_KEY \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- get_admin
  ```

  **Expected**: the returned address differs from `$AGENT_PUBLIC_KEY`.

- [ ] The agent key is **not** the deployment key. Compare `$AGENT_PUBLIC_KEY`
  against the `deployer` field in the deployment manifest:

  ```
  jq -r .deployer deployments/testnet.json
  ```

  These two addresses must differ. A shared deployer/agent key would give
  the agent implicit admin authority over every contract.

- [ ] The `SignerPolicy.allowedInvocations` in code lists only the treasury
  contract address and only the function names the agent actually needs
  (e.g. `agent_trade`, `agent_create_market`, `agent_settle`). Open
  `agents/stellar/signers/` and confirm no wildcard or placeholder contract
  address appears in any `InvocationPolicy` passed to `createLocalSigner` or
  `createRemoteSigner`.

---

## D. Lease and state persistence

- [ ] The file-based lease is configured. Either `AGENT_LEASE_PATH` is set to
  an explicit path on a durable volume, or the default path
  (`.agent-state/agent.lock`) is on a durable volume. The in-memory
  `NoLease` variant (`agents/runtime/wiring.ts`) is for testing only and
  must **not** be used in production — it allows concurrent agent
  processes to overwrite each other's state.

  ```
  echo "AGENT_LEASE_PATH = ${AGENT_LEASE_PATH:-(using default: .agent-state/agent.lock)}"
  ```

- [ ] The state store path is on a durable volume and is not under `/tmp`.
  Either `AGENT_STATE_PATH` is set, or confirm the default path
  `.agent-state/state.json` is on persistent storage.

  ```
  echo "AGENT_STATE_PATH = ${AGENT_STATE_PATH:-(using default: .agent-state/state.json)}"
  ls -la "${AGENT_STATE_PATH:-.agent-state}"
  ```

  **Expected**: the directory exists and is on a persistent mount (not `tmpfs`
  or `/tmp`). Create it if it is absent:

  ```
  mkdir -p "${AGENT_STATE_PATH:-.agent-state}"
  ```

- [ ] The reconcile dry-run exits cleanly with no stuck intents.

  ```
  npm run reconcile -- --dry-run
  ```

  **Expected**: exit code 0 and no `STUCK_INTENT` lines in the output. Any
  stuck intents must be resolved before enabling live mode.

---

## E. Emergency controls

- [ ] The timelock `MIN_DELAY` is at least 86 400 seconds (one day). This
  ensures no config-loosening change can take effect without a mandatory
  cooling-off period.

  ```
  stellar contract invoke \
    --id $CONTRACT_TIMELOCK \
    --source-account $AGENT_PUBLIC_KEY \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- get_min_delay
  ```

  **Expected**: the returned integer is ≥ 86400. Any value below 86400
  means the timelock was deployed with a reduced delay; this is only
  acceptable for local development networks (never testnet or mainnet).

- [ ] The emergency admin (the address returned by `get_admin` on the treasury)
  is documented and held by a human operator, not the agent process. Record
  the admin alias used by `stellar keys` for the next step.

- [ ] Verify the pause command works. **Only run this on a staging deployment,
  not on a live treasury with real funds.**

  ```
  stellar contract invoke \
    --id $CONTRACT_TREASURY \
    --source-account <ADMIN_ALIAS> \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- set_paused --paused true
  ```

  Then confirm it took effect:

  ```
  stellar contract invoke \
    --id $CONTRACT_TREASURY \
    --source-account $AGENT_PUBLIC_KEY \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- is_paused
  ```

  **Expected**: `true`. Note that `set_paused` requires only admin
  authorization (a single signature) with **no timelock delay** — it is an
  immediate unilateral action, by design. After verifying, unpause:

  ```
  stellar contract invoke \
    --id $CONTRACT_TREASURY \
    --source-account <ADMIN_ALIAS> \
    --rpc-url $SOROBAN_RPC_URL \
    --network-passphrase "$SOROBAN_NETWORK_PASSPHRASE" \
    -- set_paused --paused false
  ```

---

## F. Dry-run gate

- [ ] The agent config file (or `AGENT_MODE` environment variable) is set to
  `"dry-run"`. The agent defaults to `"dry-run"` when `AGENT_MODE` is unset.
  Confirm explicitly:

  ```
  grep -r '"mode"' agents/core/config.ts || echo "AGENT_MODE=${AGENT_MODE:-dry-run}"
  ```

  An unset `AGENT_MODE` resolves to `"dry-run"` at runtime (see
  `agents/runtime/config.ts`:`parseAgentMode`). Do **not** proceed to section
  G until this tick is confirmed.

- [ ] One tick in dry-run mode completes without submitting any transactions.

  ```
  npm run agentd -- --once --dry-run 2>&1 | tee /tmp/dry-run.log
  grep -E "SETTLER_DRY_RUN|ARB_NO_PLAN" /tmp/dry-run.log
  grep "TASK_SUBMIT" /tmp/dry-run.log && echo "ERROR: unexpected submission" || echo "OK: no submission"
  ```

  **Expected**: at least one `SETTLER_DRY_RUN` or `ARB_NO_PLAN` log line;
  zero `TASK_SUBMIT` lines. Any `TASK_SUBMIT` line during dry-run indicates
  a misconfiguration — stop and investigate before continuing.

- [ ] Document the exact change required to enable live mode and obtain
  sign-off. To switch to live mode:
  1. Set `AGENT_MODE=live` in the environment (or update the agent config
     file's `mode` field to `"live"`).
  2. Provide `AGENT_SECRET_KEY` (the secret for `$AGENT_PUBLIC_KEY`) or wire a
     `StellarSigner` via `createLocalSigner` / `createRemoteSigner`.
  3. Obtain explicit written approval from a named operator before proceeding
     to section G.

  Approval from: ________________________________  Date: ____________

---

## G. Live-mode gate

**Prerequisite**: every checkbox in sections A–F must be checked before
opening this section.

- [ ] Change `AGENT_MODE` to `"live"` and confirm the secret key is
  accessible. The agent validates at startup that the signer address matches
  `AGENT_PUBLIC_KEY`; a mismatch is a hard startup failure.

  ```
  export AGENT_MODE=live
  # AGENT_SECRET_KEY must be set (or a StellarSigner injected programmatically)
  ```

- [ ] If using a remote policy server (`createReferencePolicyServer`), confirm
  it is reachable and that its TLS certificate is valid.

  ```
  curl -fsS --max-time 5 $POLICY_SERVER_URL/health
  ```

  **Expected**: HTTP 200. A failure here means the agent will reject all
  signing requests at runtime — do not proceed until the policy server is
  healthy.

- [ ] Run one live tick and confirm at least one `TASK_OK` log and no
  `CIRCUIT_OPEN`.

  ```
  npm run agentd -- --once 2>&1 | tee /tmp/live-tick-1.log
  grep "TASK_OK" /tmp/live-tick-1.log || echo "WARNING: no TASK_OK"
  grep "CIRCUIT_OPEN" /tmp/live-tick-1.log && echo "ERROR: circuit open" || echo "OK: circuit closed"
  ```

  **Expected**: at least one `TASK_OK`; zero `CIRCUIT_OPEN`. A
  `CIRCUIT_OPEN` means consecutive task failures tripped the breaker — check
  the RPC connection, treasury balance, and agent policy before proceeding.

- [ ] Monitor ticks 2 and 3 for settlement and arbitrage events.

  ```
  npm run agentd -- --once 2>&1 | grep -E "SETTLER_SETTLED|ARB_RESULT"
  npm run agentd -- --once 2>&1 | grep -E "SETTLER_SETTLED|ARB_RESULT"
  ```

  `SETTLER_SETTLED` confirms a position was settled on-chain.
  `ARB_RESULT` confirms the arbitrage path completed. Neither event is
  guaranteed on tick 1 (there may be no open positions), but both should
  appear within a few ticks of an active market.

---

## Readiness criteria

Every checkbox in sections A–G must be checked, and section F sign-off must
carry a named approver and date, before the agent is considered ready for
production traffic.
