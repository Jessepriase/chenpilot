/**
 * #1211 – Transaction network identity resolution tests.
 *
 * `resolveNetworkPassphrase` is the single point of truth for translating a
 * raw `STELLAR_NETWORK` env value into the passphrase stamped into a
 * transaction envelope. The function must fail closed — throw
 * `AmbiguousNetworkError` — when the value is present but cannot be
 * unambiguously mapped, so that transaction construction never proceeds with
 * an unknown or mistyped network.
 */
import { describe, it, expect } from "@jest/globals";
import {
  resolveNetworkPassphrase,
  AmbiguousNetworkError,
} from "../../src/services/networkConfig";
import { Networks } from "@stellar/stellar-sdk";

// ── Success cases ─────────────────────────────────────────────────────────────

describe("resolveNetworkPassphrase – success cases", () => {
  it('resolves "public" to the public-network passphrase', () => {
    expect(resolveNetworkPassphrase("public")).toBe(Networks.PUBLIC);
  });

  it('resolves "mainnet" (accepted alias) to the public-network passphrase', () => {
    expect(resolveNetworkPassphrase("mainnet")).toBe(Networks.PUBLIC);
  });

  it('resolves "testnet" to the testnet passphrase', () => {
    expect(resolveNetworkPassphrase("testnet")).toBe(Networks.TESTNET);
  });

  it('resolves "futurenet" to the futurenet passphrase', () => {
    expect(resolveNetworkPassphrase("futurenet")).toBe(Networks.FUTURENET);
  });

  it("defaults to testnet when the value is undefined (env var unset)", () => {
    expect(resolveNetworkPassphrase(undefined)).toBe(Networks.TESTNET);
  });

  it("defaults to testnet when the value is an empty string", () => {
    expect(resolveNetworkPassphrase("")).toBe(Networks.TESTNET);
  });

  it("defaults to testnet when the value is whitespace only", () => {
    expect(resolveNetworkPassphrase("   ")).toBe(Networks.TESTNET);
  });

  it("is case-insensitive: accepts PUBLIC, TESTNET, FUTURENET in upper case", () => {
    expect(resolveNetworkPassphrase("PUBLIC")).toBe(Networks.PUBLIC);
    expect(resolveNetworkPassphrase("TESTNET")).toBe(Networks.TESTNET);
    expect(resolveNetworkPassphrase("FUTURENET")).toBe(Networks.FUTURENET);
  });

  it("strips surrounding whitespace before comparing", () => {
    expect(resolveNetworkPassphrase("  testnet  ")).toBe(Networks.TESTNET);
    expect(resolveNetworkPassphrase("  public  ")).toBe(Networks.PUBLIC);
  });
});

// ── Failure cases – AmbiguousNetworkError ─────────────────────────────────────

describe("resolveNetworkPassphrase – fail-closed on ambiguous input (#1211)", () => {
  it("throws AmbiguousNetworkError for a completely unknown value", () => {
    expect(() => resolveNetworkPassphrase("staging")).toThrow(
      AmbiguousNetworkError
    );
  });

  it("throws AmbiguousNetworkError for a misspelling of testnet", () => {
    expect(() => resolveNetworkPassphrase("tesnet")).toThrow(
      AmbiguousNetworkError
    );
  });

  it("throws AmbiguousNetworkError for a misspelling of mainnet/public", () => {
    expect(() => resolveNetworkPassphrase("mainet")).toThrow(
      AmbiguousNetworkError
    );
  });

  it("throws AmbiguousNetworkError for a numeric string", () => {
    expect(() => resolveNetworkPassphrase("1")).toThrow(AmbiguousNetworkError);
  });

  it("throws AmbiguousNetworkError for a raw passphrase string passed directly", () => {
    expect(() =>
      resolveNetworkPassphrase("Test SDF Network ; September 2015")
    ).toThrow(AmbiguousNetworkError);
  });

  it("AmbiguousNetworkError carries the original received value", () => {
    const badValue = "prodnet";
    let caught: unknown;
    try {
      resolveNetworkPassphrase(badValue);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AmbiguousNetworkError);
    expect((caught as AmbiguousNetworkError).receivedValue).toBe(badValue);
  });

  it("AmbiguousNetworkError message names the bad value and the expected values", () => {
    let caught: unknown;
    try {
      resolveNetworkPassphrase("badvalue");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AmbiguousNetworkError);
    const msg = (caught as AmbiguousNetworkError).message;
    expect(msg).toContain("badvalue");
    expect(msg).toContain("public");
    expect(msg).toContain("testnet");
    expect(msg).toContain("futurenet");
  });

  it("never returns a passphrase for an ambiguous value — no fallback", () => {
    // Verify the function throws rather than silently falling back to testnet
    // for a value like "production" that an operator might set by mistake.
    expect(() => resolveNetworkPassphrase("production")).toThrow(
      AmbiguousNetworkError
    );
  });
});

// ── Boundary conditions ───────────────────────────────────────────────────────

describe("resolveNetworkPassphrase – boundary conditions", () => {
  it("returned passphrase is non-empty for every canonical value", () => {
    for (const v of ["public", "mainnet", "testnet", "futurenet"]) {
      const passphrase = resolveNetworkPassphrase(v);
      expect(typeof passphrase).toBe("string");
      expect(passphrase.length).toBeGreaterThan(0);
    }
  });

  it("public and mainnet resolve to exactly the same passphrase", () => {
    expect(resolveNetworkPassphrase("public")).toBe(
      resolveNetworkPassphrase("mainnet")
    );
  });

  it("all three canonical networks resolve to distinct passphrases", () => {
    const passphrases = [
      resolveNetworkPassphrase("public"),
      resolveNetworkPassphrase("testnet"),
      resolveNetworkPassphrase("futurenet"),
    ];
    const unique = new Set(passphrases);
    expect(unique.size).toBe(3);
  });
});
