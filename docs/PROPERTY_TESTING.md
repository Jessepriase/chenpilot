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

## Cross-contract authorization properties (#1181)

`assertAuthScopeMatches` in `src/services/soroban/signingPrep.ts` walks the
authorization tree returned by a Soroban simulation and refuses to sign if any
node authorizes a contract/method the user did not approve.  The existing
example-based tests in `tests/unit/soroban_service.test.ts` cover a fixed set
of tree shapes.  The property tests added in
`tests/unit/crossContractAuthorizationProperties.test.ts` systematically
exercise the following dimensions:

### Supported behavior

| Property | Claim |
| --- | --- |
| **Arbitrary width** | Any number of sibling sub-invocations that all match the approved call are accepted; injecting one unlisted sibling at any position rejects. |
| **Arbitrary depth (within bound)** | An escalating leaf at any depth d ∈ [0, 32] is caught; a valid tree of matching nodes at any depth ≤ 32 is accepted. |
| **Multiple entries** | Any configuration of N entries where all match is accepted; inserting one escalating entry at any position in the list rejects. |
| **`allowedTargets` composition** | Every target in `allowedTargets` is accepted at any depth ≤ 32; one target absent from the list rejects even when other listed targets appear in the same tree. |
| **NUL-terminator stripping** | A node whose method name carries trailing NUL bytes (`transfer\0…`) matches the same bare method name in both the root and in `allowedTargets`. |
| **Whitespace normalisation** | An `allowedTargets` entry with leading/trailing spaces still matches the corresponding tree node. |
| **Arbitrary method names** | For any method name `m`, the exact string `m` is required; any other non-empty string rejects. |
| **SDK accessor shape** | Nested trees expressed as method accessors (SDK shape) are traversed with the same accept/reject behaviour as raw-XDR plain-object trees. |
| **Empty auth list** | Zero auth entries never throws, regardless of the approved intent. |

### Failure cases

- A node at depth ≤ `MAX_AUTH_TREE_DEPTH` (32) that is not in the approved set
  or `allowedTargets` always throws `AuthScopeMismatchError` with `code =
  "AUTH_SCOPE_MISMATCH"`.
- A node nested strictly beyond depth 32 is **not inspected** (documented
  trade-off, asserted by property).

### Boundary conditions

- Depth exactly 32: escalating leaf is still caught.
- Depth exactly 33: escalating leaf is not inspected (beyond traversal bound).
- Depth 0 (leaf is the root invocation itself): caught immediately.
- Zero entries: always accepted.
- One entry with zero sub-invocations: only the root is compared.

### Compatibility requirements

The property tests are pure in-process tests of the exported
`assertAuthScopeMatches` function.  They do not require an RPC endpoint,
database, or mock — they depend only on `fast-check` (already a devDependency)
and the existing test setup.  The `MAX_AUTH_TREE_DEPTH = 32` constant is
mirrored from `signingPrep.ts`; if that value changes, the boundary tests must
be updated to match.
