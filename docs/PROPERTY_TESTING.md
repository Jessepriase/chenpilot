# Property-Based and Invariant Testing for Soroban Contracts

This document describes the property-based/invariant testing approach introduced for high-value Soroban contracts.

## Goals

- Move beyond example-driven unit tests to deeper invariant/fuzz-style coverage.
- Codify accounting, authorization, timing, liquidation, and state-transition invariants.
- Protect against adversarial inputs, stale oracle data, sequencing attacks, and edge conditions.

## Framework

- Uses standard `#[cfg(test)]` Rust tests in each contract crate.
- Helper functions generate deterministic sequences for property checks.
- Tests assert universal properties rather than single examples.

## Invariants Enforced

### Flash Loan Guard (`contracts/flash_loan_guard/src/test_invariants.rs`)

- **Price positivity**: After `record_snapshot`, `snapshot.price > 0`.
- **Circuit breaker reset**: After `circuit_breaker_window_seconds` passes, `triggered` is `false`.
- **Stale oracle rejection**: Oracle data older than `max_oracle_staleness_seconds` is rejected.

### Core Vault (`contracts/core_vault/src/test_property.rs`, `test_invariants.rs`, `test_roles.rs`, `test_nonce.rs`)

- **Share conservation**: generated deposit/withdrawal sequences keep `sum(user deposits) == vault token balance` with tolerance 0.
- **Rounding dust**: identically 0 over long 1:1 sequences; over-withdrawal is a failure case that must not mutate balances.
- **Balance conservation**: token (and unused native stand-in) balances are checked before/after deposit, withdrawal, pause, and emergency force-exit.
- **Role matrix**: every privileged entry point is tested with an authorized admin and an unauthorized caller, including pause behavior.
- **Nonce overflow**: `u32::MAX` fails closed before wraparound; failed authorization does not increment the nonce.

### Liquidity Vault (`contracts/liquidity_vault/src/test_property.rs`)

- **Monotonic deviation**: Deviation in basis points increases monotonically as market price moves away from intent.
- **Valid params on approval**: Approved swaps have `amount_in > 0`, `intent_price > 0`.
- **Deadline enforcement**: Execution after `deadline_ledger` is rejected with `deadline_exceeded`.
- **Decimal normalization**: Values normalized across decimals preserve the represented value within rounding error.
- **Non-positive rejection**: `amount_in <= 0` or `intent_price <= 0` triggers `invalid_params`.

## Running the Tests

From repo root:
```bash
cd contracts/flash_loan_guard
cargo test --lib

cd ../liquidity_vault
cargo test --lib
```

## Adding New Properties

1. Identify the invariant or property you want to enforce.
2. Add a new `#[test]` function in `test_property.rs` or `test_invariants.rs`.
3. Use helper generators (e.g. `price_sequence`) to sweep inputs.
4. Use `assert!`, `assert_eq!`, and `#[should_panic(expected = "...")]` to encode expected behavior.

## Coverage Expectations

All high-value contracts should have:
- At least one property-based test module (`test_property.rs` or `test_invariants.rs`).
- Invariants for input validation, deadline/timing, and state transitions.
- Panic messages asserted to avoid regressions on error paths.

## Future Work

- Integrate cargo-fuzz for randomized mutation testing.
- Automate property generation via proptest-style frameworks.
- Extend invariants to multi-contract integration scenarios (e.g., flash loan + vault).

---

## TTL renewal properties for persistent storage entries (#1182)

Two layers decide whether a persistent Soroban ledger entry survives, and
both now carry property coverage in
`tests/unit/ttlRenewalProperties.test.ts`:

### Runtime renewal decision — `extendContractTtl`

`src/services/soroban/ttlManager.ts` computes
`ledgersRemaining = expiryLedger - currentLedger` and decides:

- `ledgersRemaining >= minLedgersRemaining` → skip (`extended: false`,
  `skipped: true`, `newExpiryLedger` is the existing expiry).
- otherwise → extend; `newExpiryLedger = currentLedger + extendToLedgers`.
- RPC returning no ledger entries → skip with reason "Contract ledger entry
  not found".
- RPC throwing → skip carrying the error message; the guard never propagates
  an exception to the caller.

Supported behavior (property-tested with generated ledger numbers in the
mainnet range, thresholds 1–5 000, targets 1–3 200 000):

| Property | Claim |
| --- | --- |
| Sufficient TTL | Any surplus ≥ 0 above the threshold skips and echoes the existing expiry. |
| Insufficient TTL | Any deficit ≥ 1 below the threshold extends to `current + extendTo`. |
| Defaults | Absent options use `DEFAULT_MIN_LEDGERS` (500) and `DEFAULT_EXTEND_TO` (3 110 400); these constants are exported and asserted directly. |
| Echo | `contractId` is always present on the result, extended or skipped. |

Boundary conditions:

- `ledgersRemaining === minLedgersRemaining` → skip (comparison is inclusive).
- `ledgersRemaining === minLedgersRemaining - 1` → extend.
- `expiryLedger < currentLedger` (already expired, negative remaining) →
  always extends for any positive threshold.

### Static budget policy — `checkBudget`

`scripts/check-storage-budget.ts` validates the declared renewal policy for
every storage key. Property-tested rules:

| Rule | Property |
| --- | --- |
| `INVALID_TTL` | Fires for any `extend_to > network max` and for any `threshold > extend_to`; never fires when `threshold < extend_to <= max`. |
| `MISSING_RENEWAL` | Fires for any persistent key with `renewal: "none"`; never fires for a persistent key with a valid policy, and never for temporary keys regardless of renewal. |
| `BAD_EXPIRY` | Fires for persistent + `recreate` and temporary + `restore` for any valid TTL/size inputs. |
| `MISSING_BOUND` | Fires for any `max_entry_bytes <= 0`. |
| Instance renewal | The same `INVALID_TTL` rule applies to `instance_renewal`; valid values never flag it. |
| Clean configuration | A persistent key with valid renewal, positive size bound, and `on_expiry: restore` produces zero violations for any in-range TTL pair. |

Boundary conditions: `extend_to === max` is valid, `extend_to === max + 1` is
not; `threshold === extend_to` is accepted by the inversion check (it is a
strict `>` comparison), so it only flags when the max rule also fires.

### Compatibility requirements

The runtime properties run against the shared stellar mock; the test file
installs the minimal XDR builders, `Operation.extendFootprintTtl`, the
`Contract(...).address().toScAddress()` accessor, and `SorobanRpc.Api`
itself, then swaps the `SorobanRpc.Server` constructor per generated case —
no RPC endpoint or database is required. `DEFAULT_MIN_LEDGERS` and
`DEFAULT_EXTEND_TO` are exported from `ttlManager.ts` so the tests assert the
real constants rather than mirroring them. `fast-check` is already a
devDependency. If the network maximum (`max_ttl_ledgers`) changes in
`contracts/storage_budget.json`, the boundary tests must track the new value.
