# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in OracleDesk, please report it privately to the maintainers rather than opening a public issue. Include a description, reproduction steps, and any relevant logs. We aim to acknowledge reports within 72 hours.

## Admin Rotation Runbook (Multisig / Smart Accounts)

Admin authority is transferred with a **two-step** flow: the current admin *proposes* a new admin, and the proposed admin *accepts*. Until acceptance the transfer is **pending** and can be cancelled by the current admin. This runbook documents a least-privilege rotation procedure for each contract and the timelock, and is validated against localnet.

### Roles and least privilege

- **Current admin** — the only signer allowed to propose or cancel a transfer.
- **Proposed admin** — the only signer allowed to accept a pending transfer.
- **Operators** — read-only monitoring; never hold admin keys.

For multisig and smart-account admins, the *admin address* is the multisig/smart-account contract address, not an individual key. Proposals and acceptances must be executed through that account's own signing policy (threshold approvals), never by a single EOA.

### 1. Verify signers before rotating

Confirm the proposed admin address is the intended multisig/smart-account and that its signer set and threshold are correct **before** proposing:

```bash
# Confirm the proposed admin is a contract (multisig / smart account), not an EOA
stellar contract id asset --asset native >/dev/null 2>&1 || true
stellar contract invoke --id <PROPOSED_ADMIN> --network local -- \
  --help >/dev/null 2>&1 && echo "contract reachable"

# For a multisig, verify signers + threshold via its own read-only entrypoints
stellar contract invoke --id <PROPOSED_ADMIN> --network local -- get_signers
stellar contract invoke --id <PROPOSED_ADMIN> --network local -- get_threshold
```

Record the expected signer set and threshold in the change ticket. Do not proceed if they differ from the approved change.

### 2. Propose the new admin (current admin)

Run from the current admin account. For each contract and the timelock, propose the same approved address:

```bash
# Repeat for each contract id and the timelock id
for ID in <CONTRACT_A> <CONTRACT_B> <TIMELOCK>; do
  stellar contract invoke --id "$ID" --network local \
    --source <CURRENT_ADMIN> -- \
    propose_admin --new_admin <PROPOSED_ADMIN>
done
```

If the current admin is itself a multisig, collect the required threshold of approvals on the proposal transaction before it is submitted.

### 3. Monitor pending transfers

Operators should watch for pending transfers and confirm each one matches the approved change:

```bash
for ID in <CONTRACT_A> <CONTRACT_B> <TIMELOCK>; do
  echo "== $ID =="
  stellar contract invoke --id "$ID" --network local -- get_pending_admin
  stellar contract invoke --id "$ID" --network local -- get_admin
done
```

A pending transfer that does not match the change ticket is an incident: cancel it (step 5) and escalate.

### 4. Accept the transfer (proposed admin)

Once every pending transfer is verified, the proposed admin accepts. For a multisig/smart-account admin this must be executed through that account with its threshold approvals:

```bash
for ID in <CONTRACT_A> <CONTRACT_B> <TIMELOCK>; do
  stellar contract invoke --id "$ID" --network local \
    --source <PROPOSED_ADMIN> -- \
    accept_admin
done
```

After acceptance, re-run the monitoring commands from step 3: `get_admin` must return the new admin and `get_pending_admin` must be empty for every id.

### 5. Cancel a pending transfer (recovery)

If a proposal was made in error, is stale, or does not match the approved change, the **current admin** cancels it. Cancellation is safe and leaves the current admin unchanged:

```bash
for ID in <CONTRACT_A> <CONTRACT_B> <TIMELOCK>; do
  stellar contract invoke --id "$ID" --network local \
    --source <CURRENT_ADMIN> -- \
    cancel_admin_transfer
done
```

### 6. Expiry and recovery

- A pending transfer does **not** change admin authority until accepted; the current admin remains in control throughout.
- If a pending transfer expires or is abandoned, no state changes are required — the current admin simply proposes again (step 2).
- If the proposed admin loses access before accepting, cancel the pending transfer (step 5) and restart the rotation with a verified address.
- Never accept a transfer you did not propose through the approved change ticket.

### Localnet validation

All commands above are exercised against a local network (`--network local`). To reproduce end-to-end:

```bash
# 1. Deploy contracts + timelock to localnet (see Makefile targets)
# 2. Propose, monitor, accept, and cancel as documented above
# 3. Assert get_admin / get_pending_admin after each step
```

Document the observed `get_admin` / `get_pending_admin` values at each step in the change ticket as the reproducible verification record.

## Emergency Pause Authority and Recovery Invariants

Emergency pause is a **containment** control, not a value-transfer control. The matrix below is the authoritative definition of who may pause/unpause, what delay guarantees apply, and how far each action can reach.

### Emergency-action matrix

| Action | Authorized role | Delay / quorum | Blast radius | Can move assets? | Can bypass spend caps? |
| --- | --- | --- | --- | --- | --- |
| `pause` (contract) | Current admin (or designated pause guardian) | Immediate; single authorized signer | Halts state-changing entrypoints on the target contract only | No | No |
| `unpause` (contract) | Current admin | Timelock delay (same as timelocked config) | Re-enables the target contract only | No | No |
| `pause` (timelock) | Current admin | Immediate | Halts timelock execution; queued ops remain queued | No | No |
| `unpause` (timelock) | Current admin | Timelock delay | Resumes timelock execution | No | No |
| Treasury migration | Current admin **and** timelock | Timelock delay + quorum | Reassigns treasury target; does not transfer balances | No | No |
| Timelocked configuration | Current admin | Timelock delay | Updates a single config key | No | No |

### Authority invariants

- **Pause is not a transfer.** Pausing a contract or the timelock must never move assets, mint, burn, or alter balances. Any pause path that touches balances is a defect.
- **Pause cannot bypass spend caps.** Spend caps are enforced independently of pause state; pausing must not raise, disable, or short-circuit cap checks, and unpausing must not reset accumulated spend.
- **Unpause is timelocked.** Pausing may be immediate to contain an incident, but unpausing always waits the timelock delay so a compromised pause key cannot silently re-enable flows.
- **Treasury migration is never emergency-only.** It requires the timelock delay and quorum; it cannot be executed through the pause path.
- **Single-key blast radius is bounded.** A pause guardian can only pause; it cannot unpause, migrate treasury, or change timelocked configuration.

### Unpause requirements

Before unpausing, the operator must record and verify all of the following in the incident ticket:

1. **Root cause resolved** — the condition that triggered the pause is fixed or mitigated, with a link to the fix.
2. **State integrity** — `get_admin`, `get_pending_admin`, and pause state read back as expected; no pending admin transfer or queued timelock op is unaccounted for.
3. **Spend-cap check** — confirm caps are unchanged and accumulated spend was not reset by the pause/unpause cycle.
4. **Timelock elapsed** — the unpause proposal has passed the timelock delay; record the queued and executed ledger/timestamp.
5. **Dual confirmation** — unpause is proposed by the current admin and executed only after the delay; the resulting `get_paused` (or equivalent) reads `false`.

### Atomicity, restartability, and evidence

- Pause/unpause and admin transitions are **atomic**: a failed or reverted call leaves authority and pause state unchanged.
- Transitions are **restartable**: if a pause/unpause or rotation is interrupted, re-running the documented step from a clean read of `get_admin` / `get_pending_admin` / pause state converges to the intended state without manual state surgery.
- **Replay and expiry**: a stale or replayed pause/unpause or admin proposal must be rejected; expired pending transfers require a fresh proposal (see step 6 above).
- **Evidence**: every pause, unpause, and admin transition emits an event and is reflected in the manifest (`get_admin`, `get_pending_admin`, pause state). Operators record these values at each step so the resulting authority and configuration can be independently verified.

### Localnet emergency scenario

Reproduce the full proposal-to-execution and recovery path on localnet:

```bash
# 1. Pause the target contract (immediate) and assert get_paused == true
# 2. Attempt a spend / transfer while paused and assert it is rejected (no asset movement)
# 3. Attempt unpause before the timelock delay and assert it is rejected
# 4. Propose unpause, wait the timelock delay, execute, and assert get_paused == false
# 5. Attempt treasury migration via the pause path and assert it is rejected
# 6. Attempt an unauthorized pause/unpause from a non-admin signer and assert rejection
# 7. Cancel a pending admin transfer and assert get_admin is unchanged
```

Record the observed pause state, `get_admin`, `get_pending_admin`, and emitted events at each step in the incident ticket as the reproducible verification record.
