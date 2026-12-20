/**
 * #1182 – Property tests for persistent storage TTL renewal.
 *
 * Two subjects:
 *
 * A. extendContractTtl (src/services/soroban/ttlManager.ts)
 *    The renewal decision: skip when ledgersRemaining >= minLedgersRemaining,
 *    extend otherwise.  newExpiryLedger = currentLedger + extendToLedgers.
 *    Properties sweep every boundary of that decision across the full range of
 *    ledger numbers that can appear in practice.
 *
 * B. checkBudget renewal-policy rules (scripts/check-storage-budget.ts)
 *    The static budget checker enforces that every persistent key carries a
 *    renewal policy, that TTL values fit within the network maximum, and that
 *    the threshold does not exceed the extend_to target.  Properties use
 *    generated inputs to cover the full numeric range and all tier/policy
 *    combinations.
 */
import * as fc from "fast-check";
import { describe, it, expect, beforeEach, beforeAll, jest } from "@jest/globals";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  extendContractTtl,
  DEFAULT_MIN_LEDGERS,
  DEFAULT_EXTEND_TO,
} from "../../src/services/soroban/ttlManager";
import {
  checkBudget,
  type Budget,
  type BudgetKey,
  type SchemaLike,
} from "../../scripts/check-storage-budget";

// ─── Helpers shared between sections ────────────────────────────────────────

/**
 * Override the global SorobanRpc.Server mock for one test with a server that
 * returns `currentLedger` from getLatestLedger and `liveUntilLedgerSeq` from
 * getLedgerEntries.
 */
function withRpcState(
  currentLedger: number,
  liveUntilLedgerSeq: number | undefined
): jest.Mock {
  const serverMock = {
    getLatestLedger: jest.fn<() => Promise<{ sequence: number }>>()
      .mockResolvedValue({ sequence: currentLedger }),
    getLedgerEntries: jest.fn<() => Promise<{ entries: Array<{ liveUntilLedgerSeq?: number }> }>>()
      .mockResolvedValue({
        entries:
          liveUntilLedgerSeq !== undefined
            ? [{ liveUntilLedgerSeq }]
            : [],
      }),
    simulateTransaction: jest.fn<() => Promise<unknown>>()
      .mockResolvedValue({ result: { retval: null } }),
  };
  const ctor = jest.fn().mockImplementation(() => serverMock);
  (StellarSdk.SorobanRpc as unknown as Record<string, unknown>).Server = ctor;
  return ctor;
}

/** Reusable minimal contract ID. */
const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

// ─── Section A: extendContractTtl renewal-decision properties ───────────────

describe("extendContractTtl – renewal decision properties (#1182)", () => {
  // The shared stellar mock does not cover the XDR builders, the TTL
  // operation, the Contract address accessor, or SorobanRpc.Api that the
  // extension path in ttlManager touches. Install the minimal pieces here so
  // the property tests exercise the real renewal decision end-to-end.
  beforeAll(() => {
    const sdk = StellarSdk as unknown as Record<string, unknown>;
    sdk.xdr = {
      LedgerKey: { contractData: (k: unknown) => k },
      LedgerKeyContractData: (o: unknown) => o,
      ScVal: { scvLedgerKeyContractInstance: () => ({}) },
      ContractDataDurability: { persistent: () => ({}) },
    };
    sdk.Operation = {
      ...(sdk.Operation as Record<string, unknown>),
      extendFootprintTtl: (o: unknown) => ({
        type: "extendFootprintTtl",
        ...(o as Record<string, unknown>),
      }),
    };
    sdk.Contract = jest.fn().mockImplementation((contractId: string) => ({
      contractId,
      address: () => ({ toScAddress: () => ({}) }),
      call: jest.fn(),
    }));
    sdk.SorobanRpc = {
      ...(sdk.SorobanRpc as Record<string, unknown>),
      Api: { isSimulationError: () => false },
    };
  });

  // Arbitraries over ledger numbers found on mainnet.
  // Current ledger: realistic range 50_000_000 – 60_000_000.
  const currentLedgerArb = fc.integer({ min: 50_000_000, max: 60_000_000 });
  // minLedgersRemaining: 1 – 5_000 (operator-configured window).
  const minLedgersRemainingArb = fc.integer({ min: 1, max: 5_000 });
  // extendToLedgers: 1 – 3_200_000 (up to ~6 months).
  const extendToLedgersArb = fc.integer({ min: 1, max: 3_200_000 });

  /**
   * Property: when ledgersRemaining >= minLedgersRemaining the result is
   * always skipped (extended = false, skipped = true) regardless of which
   * ledger numbers are involved.
   */
  it("skips extension when ledgers remaining meets or exceeds the threshold", async () => {
    await fc.assert(
      fc.asyncProperty(
        currentLedgerArb,
        minLedgersRemainingArb,
        extendToLedgersArb,
        fc.integer({ min: 0, max: 5_000 }), // surplus above threshold
        async (current, minRemaining, extendTo, surplus) => {
          // expiryLedger is set so that ledgersRemaining = minRemaining + surplus.
          const expiryLedger = current + minRemaining + surplus;
          withRpcState(current, expiryLedger);

          const result = await extendContractTtl({
            network: "testnet",
            contractId: CONTRACT_ID,
            minLedgersRemaining: minRemaining,
            extendToLedgers: extendTo,
          });

          expect(result.extended).toBe(false);
          expect(result.skipped).toBe(true);
          expect(result.currentLedger).toBe(current);
          expect(result.newExpiryLedger).toBe(expiryLedger);
        }
      ),
      { numRuns: 200 }
    );
  });

  /**
   * Property: when ledgersRemaining < minLedgersRemaining the extension always
   * fires and newExpiryLedger = currentLedger + extendToLedgers.
   */
  it("extends when ledgers remaining is below the threshold", async () => {
    await fc.assert(
      fc.asyncProperty(
        currentLedgerArb,
        minLedgersRemainingArb,
        extendToLedgersArb,
        fc.integer({ min: 1, max: 499 }), // deficit below threshold
        async (current, minRemaining, extendTo, deficit) => {
          // expiryLedger is set so that ledgersRemaining = minRemaining - deficit.
          const expiryLedger = current + minRemaining - deficit;
          withRpcState(current, expiryLedger);

          const result = await extendContractTtl({
            network: "testnet",
            contractId: CONTRACT_ID,
            minLedgersRemaining: minRemaining,
            extendToLedgers: extendTo,
          });

          expect(result.extended).toBe(true);
          expect(result.skipped).toBeUndefined();
          expect(result.currentLedger).toBe(current);
          expect(result.newExpiryLedger).toBe(current + extendTo);
        }
      ),
      { numRuns: 200 }
    );
  });

  /**
   * Boundary: at exactly ledgersRemaining === minLedgersRemaining the entry is
   * still sufficient (>= comparison is inclusive) — no extension is triggered.
   */
  it("boundary: skips when ledgers remaining exactly equals the threshold", async () => {
    await fc.assert(
      fc.asyncProperty(
        currentLedgerArb,
        minLedgersRemainingArb,
        extendToLedgersArb,
        async (current, minRemaining, extendTo) => {
          const expiryLedger = current + minRemaining; // exactly at threshold
          withRpcState(current, expiryLedger);

          const result = await extendContractTtl({
            network: "testnet",
            contractId: CONTRACT_ID,
            minLedgersRemaining: minRemaining,
            extendToLedgers: extendTo,
          });

          expect(result.extended).toBe(false);
          expect(result.skipped).toBe(true);
        }
      ),
      { numRuns: 150 }
    );
  });

  /**
   * Boundary: at exactly ledgersRemaining === minLedgersRemaining − 1 the entry
   * is below the threshold by one ledger — extension is triggered.
   */
  it("boundary: extends when ledgers remaining is exactly one below the threshold", async () => {
    await fc.assert(
      fc.asyncProperty(
        currentLedgerArb,
        // threshold must be at least 2 so deficit of 1 leaves a positive expiryLedger.
        fc.integer({ min: 2, max: 5_000 }),
        extendToLedgersArb,
        async (current, minRemaining, extendTo) => {
          const expiryLedger = current + minRemaining - 1; // one below threshold
          withRpcState(current, expiryLedger);

          const result = await extendContractTtl({
            network: "testnet",
            contractId: CONTRACT_ID,
            minLedgersRemaining: minRemaining,
            extendToLedgers: extendTo,
          });

          expect(result.extended).toBe(true);
          expect(result.newExpiryLedger).toBe(current + extendTo);
        }
      ),
      { numRuns: 150 }
    );
  });

  /**
   * Property: an already-expired entry (expiryLedger < currentLedger,
   * giving a negative ledgersRemaining) always triggers extension regardless
   * of the threshold, because a negative number is always < any positive minimum.
   */
  it("always extends when the entry has already expired (expiryLedger < currentLedger)", async () => {
    await fc.assert(
      fc.asyncProperty(
        currentLedgerArb,
        minLedgersRemainingArb,
        extendToLedgersArb,
        fc.integer({ min: 1, max: 100_000 }), // how far in the past it expired
        async (current, minRemaining, extendTo, pastBy) => {
          const expiryLedger = current - pastBy; // already expired
          withRpcState(current, expiryLedger);

          const result = await extendContractTtl({
            network: "testnet",
            contractId: CONTRACT_ID,
            minLedgersRemaining: minRemaining,
            extendToLedgers: extendTo,
          });

          expect(result.extended).toBe(true);
          expect(result.newExpiryLedger).toBe(current + extendTo);
        }
      ),
      { numRuns: 150 }
    );
  });

  /**
   * Property: when the RPC returns no ledger entries the result is always a
   * skip with reason "Contract ledger entry not found", regardless of the
   * configured thresholds.
   */
  it("skips with entry-not-found reason when RPC returns no entries", async () => {
    await fc.assert(
      fc.asyncProperty(
        currentLedgerArb,
        minLedgersRemainingArb,
        extendToLedgersArb,
        async (current, minRemaining, extendTo) => {
          withRpcState(current, undefined); // no entries

          const result = await extendContractTtl({
            network: "testnet",
            contractId: CONTRACT_ID,
            minLedgersRemaining: minRemaining,
            extendToLedgers: extendTo,
          });

          expect(result.extended).toBe(false);
          expect(result.skipped).toBe(true);
          expect(result.reason).toMatch(/not found/i);
        }
      ),
      { numRuns: 100 }
    );
  });

  /**
   * Property: defaults (DEFAULT_MIN_LEDGERS = 500, DEFAULT_EXTEND_TO = 3_110_400)
   * are applied when the caller does not supply minLedgersRemaining or extendToLedgers.
   * Verified by checking the resulting newExpiryLedger when an extension fires.
   */
  it("uses DEFAULT_MIN_LEDGERS and DEFAULT_EXTEND_TO when options are absent", async () => {
    await fc.assert(
      fc.asyncProperty(
        currentLedgerArb,
        // deficit below DEFAULT_MIN_LEDGERS so the extension definitely fires.
        fc.integer({ min: 1, max: DEFAULT_MIN_LEDGERS - 1 }),
        async (current, deficit) => {
          const expiryLedger = current + DEFAULT_MIN_LEDGERS - deficit;
          withRpcState(current, expiryLedger);

          const result = await extendContractTtl({
            network: "testnet",
            contractId: CONTRACT_ID,
            // No minLedgersRemaining or extendToLedgers supplied.
          });

          expect(result.extended).toBe(true);
          expect(result.newExpiryLedger).toBe(current + DEFAULT_EXTEND_TO);
        }
      ),
      { numRuns: 100 }
    );
  });

  /**
   * Property: contractId is always echoed back in the result, regardless of
   * whether an extension was triggered or skipped.
   */
  it("always echoes the contractId in the result", async () => {
    await fc.assert(
      fc.asyncProperty(
        currentLedgerArb,
        minLedgersRemainingArb,
        fc.boolean(), // true = entry is insufficient, false = sufficient
        async (current, minRemaining, insufficient) => {
          const expiryLedger = insufficient
            ? current + minRemaining - 1
            : current + minRemaining;
          withRpcState(current, expiryLedger);

          const result = await extendContractTtl({
            network: "testnet",
            contractId: CONTRACT_ID,
            minLedgersRemaining: minRemaining,
          });

          expect(result.contractId).toBe(CONTRACT_ID);
        }
      ),
      { numRuns: 100 }
    );
  });

  /**
   * Property: when the RPC throws, extendContractTtl always returns a skipped
   * result carrying the error message rather than propagating the exception.
   */
  it("returns a skipped result instead of throwing when the RPC errors", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim().length > 0),
        async (errorMessage) => {
          const failingServer = {
            getLatestLedger: jest.fn<() => Promise<never>>()
              .mockRejectedValue(new Error(errorMessage)),
            getLedgerEntries: jest.fn(),
            simulateTransaction: jest.fn(),
          };
          (StellarSdk.SorobanRpc as unknown as Record<string, unknown>).Server =
            jest.fn().mockImplementation(() => failingServer);

          const result = await extendContractTtl({
            network: "testnet",
            contractId: CONTRACT_ID,
          });

          expect(result.extended).toBe(false);
          expect(result.skipped).toBe(true);
          expect(typeof result.reason).toBe("string");
        }
      ),
      { numRuns: 50 }
    );
  });
});

// ─── Section B: checkBudget renewal-policy properties ───────────────────────

describe("checkBudget TTL renewal policy properties (#1182)", () => {
  const NETWORK = { max_ttl_ledgers: 3_000_000, ledgers_per_day: 17_280 };
  const MAX = NETWORK.max_ttl_ledgers;

  // Arbitraries.
  const positiveInt = (max: number) => fc.integer({ min: 1, max });
  const nonNegativeInt = (max: number) => fc.integer({ min: 0, max });
  // threshold and extend_to for a valid TTL: threshold < extend_to <= MAX.
  const validTtlArb = fc.tuple(
    positiveInt(MAX - 1),
    positiveInt(MAX)
  ).filter(([t, e]) => t < e);
  // A bytes size that is acceptable (> 0).
  const validBytesArb = positiveInt(65_536);

  /** Build the minimum valid persistent BudgetKey with configurable renewal. */
  function persistentKey(
    renewal: BudgetKey["renewal"],
    overrides: Partial<BudgetKey> = {}
  ): BudgetKey {
    return {
      key: "Deposit",
      tier: "Persistent",
      owner: "deposit",
      class: "per_account",
      max_entry_bytes: 128,
      renewal,
      on_expiry: "restore",
      ...overrides,
    };
  }

  function schemas(key: string, tier: string): SchemaLike[] {
    return [
      {
        contract: "vault",
        data_key_variants: [{ key_variant: key, storage_tier: tier }],
      },
    ];
  }

  function budget(keys: BudgetKey[]): Budget {
    return {
      network: NETWORK,
      contracts: { vault: { keys } },
    } as unknown as Budget;
  }

  const violationCodes = (b: Budget, s: SchemaLike[]) =>
    checkBudget(s, b).violations.map((v) => v.code);

  // ── B1. Valid TTL never triggers INVALID_TTL ─────────────────────────────

  /**
   * Property: any (threshold, extend_to) pair where threshold < extend_to and
   * extend_to <= MAX never triggers INVALID_TTL.
   */
  it("never flags INVALID_TTL when threshold < extend_to <= network maximum", () => {
    fc.assert(
      fc.property(validTtlArb, ([threshold, extend_to]) => {
        const k = persistentKey({ threshold, extend_to });
        const codes = violationCodes(budget([k]), schemas("Deposit", "Persistent"));
        expect(codes).not.toContain("INVALID_TTL");
      }),
      { numRuns: 500 }
    );
  });

  // ── B2. extend_to > MAX always triggers INVALID_TTL ──────────────────────

  /**
   * Property: any extend_to strictly above the network maximum always triggers
   * INVALID_TTL, regardless of the threshold value.
   */
  it("always flags INVALID_TTL when extend_to exceeds the network maximum", () => {
    fc.assert(
      fc.property(
        positiveInt(MAX),                        // threshold
        fc.integer({ min: MAX + 1, max: MAX + 1_000_000 }), // extend_to > MAX
        (threshold, extend_to) => {
          fc.pre(threshold < extend_to); // keep threshold < extend_to for a clean INVALID_TTL
          const k = persistentKey({ threshold, extend_to });
          const codes = violationCodes(budget([k]), schemas("Deposit", "Persistent"));
          expect(codes).toContain("INVALID_TTL");
        }
      ),
      { numRuns: 300 }
    );
  });

  // ── B3. threshold > extend_to always triggers INVALID_TTL ────────────────

  /**
   * Property: any (threshold, extend_to) pair where threshold > extend_to
   * always triggers INVALID_TTL, because a renewal policy can never be
   * satisfied when the trigger fires after the target.
   */
  it("always flags INVALID_TTL when threshold is above extend_to", () => {
    fc.assert(
      fc.property(
        positiveInt(MAX),
        positiveInt(MAX),
        (a, b) => {
          const threshold = Math.max(a, b);
          const extend_to = Math.min(a, b);
          fc.pre(threshold > extend_to);
          const k = persistentKey({ threshold, extend_to });
          const codes = violationCodes(budget([k]), schemas("Deposit", "Persistent"));
          expect(codes).toContain("INVALID_TTL");
        }
      ),
      { numRuns: 300 }
    );
  });

  // ── B4. Boundary at exactly MAX ──────────────────────────────────────────

  /**
   * Boundary: extend_to === MAX is valid; extend_to === MAX + 1 is not.
   */
  it("boundary: extend_to exactly equal to network maximum is valid", () => {
    fc.assert(
      fc.property(
        positiveInt(MAX - 1), // threshold strictly below MAX
        (threshold) => {
          const k = persistentKey({ threshold, extend_to: MAX });
          const codes = violationCodes(budget([k]), schemas("Deposit", "Persistent"));
          expect(codes).not.toContain("INVALID_TTL");
        }
      ),
      { numRuns: 200 }
    );
  });

  it("boundary: extend_to of MAX + 1 is always invalid", () => {
    fc.assert(
      fc.property(
        positiveInt(MAX - 1),
        (threshold) => {
          const k = persistentKey({ threshold, extend_to: MAX + 1 });
          const codes = violationCodes(budget([k]), schemas("Deposit", "Persistent"));
          expect(codes).toContain("INVALID_TTL");
        }
      ),
      { numRuns: 200 }
    );
  });

  // ── B5. Boundary at exactly threshold === extend_to ──────────────────────

  /**
   * Boundary: threshold === extend_to triggers INVALID_TTL ("threshold is
   * above extend_to" check is strict >; equal means threshold is not above
   * extend_to, but it is also not below — renewal would fire when the entry
   * has exactly 0 ledgers of headroom, which is equivalent to being expired).
   * Verify the actual check-storage-budget rule.
   */
  it("boundary: threshold exactly equal to extend_to does not trigger INVALID_TTL", () => {
    // The checker uses `threshold > extend_to` for the inversion check.
    // When they are equal the inversion check passes. The TTL check is a
    // separate check for `extend_to > max`.  So threshold === extend_to only
    // triggers INVALID_TTL if extend_to > MAX as well.
    fc.assert(
      fc.property(
        positiveInt(MAX),
        (value) => {
          fc.pre(value <= MAX);
          const k = persistentKey({ threshold: value, extend_to: value });
          const codes = violationCodes(budget([k]), schemas("Deposit", "Persistent"));
          expect(codes).not.toContain("INVALID_TTL");
        }
      ),
      { numRuns: 200 }
    );
  });

  // ── B6. Persistent without renewal → MISSING_RENEWAL ────────────────────

  /**
   * Property: any persistent key with renewal === "none" always triggers
   * MISSING_RENEWAL, regardless of other fields.
   */
  it("always flags MISSING_RENEWAL for persistent keys with renewal=none", () => {
    fc.assert(
      fc.property(validBytesArb, (bytes) => {
        const k = persistentKey("none", { max_entry_bytes: bytes });
        const codes = violationCodes(budget([k]), schemas("Deposit", "Persistent"));
        expect(codes).toContain("MISSING_RENEWAL");
      }),
      { numRuns: 200 }
    );
  });

  /**
   * Property: a persistent key with a valid renewal policy never triggers
   * MISSING_RENEWAL.
   */
  it("never flags MISSING_RENEWAL when a persistent key has a valid renewal policy", () => {
    fc.assert(
      fc.property(validTtlArb, ([threshold, extend_to]) => {
        const k = persistentKey({ threshold, extend_to });
        const codes = violationCodes(budget([k]), schemas("Deposit", "Persistent"));
        expect(codes).not.toContain("MISSING_RENEWAL");
      }),
      { numRuns: 300 }
    );
  });

  // ── B7. Temporary keys never require renewal ─────────────────────────────

  /**
   * Property: a temporary key with renewal=none never triggers MISSING_RENEWAL,
   * because temporary entries are not renewed — they expire and are recreated.
   */
  it("never flags MISSING_RENEWAL for temporary keys regardless of renewal value", () => {
    fc.assert(
      fc.property(validBytesArb, (bytes) => {
        const k: BudgetKey = {
          key: "Nonce",
          tier: "Temporary",
          owner: "nonce",
          class: "per_account",
          max_entry_bytes: bytes,
          renewal: "none",
          on_expiry: "reject",
        };
        const codes = violationCodes(
          budget([k]),
          schemas("Nonce", "Temporary")
        );
        expect(codes).not.toContain("MISSING_RENEWAL");
      }),
      { numRuns: 100 }
    );
  });

  // ── B8. BAD_EXPIRY: persistent cannot recreate; temporary cannot restore ──

  /**
   * Property: a persistent key with on_expiry=recreate always triggers BAD_EXPIRY.
   */
  it("always flags BAD_EXPIRY for persistent keys with on_expiry=recreate", () => {
    fc.assert(
      fc.property(validTtlArb, ([threshold, extend_to]) => {
        const k = persistentKey({ threshold, extend_to }, { on_expiry: "recreate" });
        const codes = violationCodes(budget([k]), schemas("Deposit", "Persistent"));
        expect(codes).toContain("BAD_EXPIRY");
      }),
      { numRuns: 200 }
    );
  });

  /**
   * Property: a temporary key with on_expiry=restore always triggers BAD_EXPIRY.
   */
  it("always flags BAD_EXPIRY for temporary keys with on_expiry=restore", () => {
    fc.assert(
      fc.property(validBytesArb, (bytes) => {
        const k: BudgetKey = {
          key: "Nonce",
          tier: "Temporary",
          owner: "nonce",
          class: "per_account",
          max_entry_bytes: bytes,
          renewal: "none",
          on_expiry: "restore",
        };
        const codes = violationCodes(
          budget([k]),
          schemas("Nonce", "Temporary")
        );
        expect(codes).toContain("BAD_EXPIRY");
      }),
      { numRuns: 100 }
    );
  });

  // ── B9. Valid persistent key: no violations ──────────────────────────────

  /**
   * Property: a persistent key with a valid renewal policy, a size bound > 0,
   * and on_expiry=restore produces no violations for any TTL values in range.
   */
  it("produces no violations for a fully-valid persistent key configuration", () => {
    fc.assert(
      fc.property(validTtlArb, validBytesArb, ([threshold, extend_to], bytes) => {
        const k = persistentKey(
          { threshold, extend_to },
          { max_entry_bytes: bytes }
        );
        const codes = violationCodes(budget([k]), schemas("Deposit", "Persistent"));
        expect(codes).toEqual([]);
      }),
      { numRuns: 500 }
    );
  });

  // ── B10. MISSING_BOUND ───────────────────────────────────────────────────

  /**
   * Property: a key with max_entry_bytes <= 0 always triggers MISSING_BOUND.
   */
  it("always flags MISSING_BOUND when max_entry_bytes is not positive", () => {
    fc.assert(
      fc.property(
        validTtlArb,
        nonNegativeInt(0), // 0 only (negatives not in BudgetKey type)
        ([threshold, extend_to], bytes) => {
          const k = persistentKey(
            { threshold, extend_to },
            { max_entry_bytes: bytes }
          );
          const codes = violationCodes(budget([k]), schemas("Deposit", "Persistent"));
          expect(codes).toContain("MISSING_BOUND");
        }
      ),
      { numRuns: 100 }
    );
  });

  // ── B11. Instance renewal TTL is also validated ──────────────────────────

  /**
   * Property: an instance_renewal with extend_to > MAX always triggers
   * INVALID_TTL, confirming that the same validation applies to instance-level
   * renewal as to per-key renewal.
   */
  it("flags INVALID_TTL on instance_renewal when extend_to exceeds network maximum", () => {
    fc.assert(
      fc.property(
        positiveInt(MAX - 1),
        fc.integer({ min: MAX + 1, max: MAX + 1_000_000 }),
        (threshold, extend_to) => {
          fc.pre(threshold < extend_to);
          const instanceKey: BudgetKey = {
            key: "Config",
            tier: "Instance",
            owner: "config",
            class: "singleton",
            max_entry_bytes: 64,
            renewal: "none",
            on_expiry: "restore",
          };
          const b: Budget = {
            network: NETWORK,
            contracts: {
              vault: {
                keys: [instanceKey],
                instance_renewal: { threshold, extend_to },
              },
            },
          } as unknown as Budget;
          const codes = violationCodes(b, schemas("Config", "Instance"));
          expect(codes).toContain("INVALID_TTL");
        }
      ),
      { numRuns: 200 }
    );
  });

  /**
   * Property: a valid instance_renewal (threshold < extend_to <= MAX) never
   * triggers INVALID_TTL.
   */
  it("never flags INVALID_TTL on instance_renewal when values are within bounds", () => {
    fc.assert(
      fc.property(validTtlArb, ([threshold, extend_to]) => {
        const instanceKey: BudgetKey = {
          key: "Config",
          tier: "Instance",
          owner: "config",
          class: "singleton",
          max_entry_bytes: 64,
          renewal: "none",
          on_expiry: "restore",
        };
        const b: Budget = {
          network: NETWORK,
          contracts: {
            vault: {
              keys: [instanceKey],
              instance_renewal: { threshold, extend_to },
            },
          },
        } as unknown as Budget;
        const codes = violationCodes(b, schemas("Config", "Instance"));
        expect(codes).not.toContain("INVALID_TTL");
      }),
      { numRuns: 300 }
    );
  });
});
