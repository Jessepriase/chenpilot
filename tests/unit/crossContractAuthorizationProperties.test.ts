/**
 * #1181 – Property tests for nested cross-contract authorization.
 *
 * The existing example-based tests in soroban_service.test.ts cover a fixed
 * set of tree shapes.  These property tests sweep the full space of nested and
 * forwarded auth contexts that the authorization scope guard must handle:
 *
 *   • arbitrary tree width  (siblings per node)
 *   • arbitrary tree depth  (nesting within the MAX_AUTH_TREE_DEPTH = 32 bound)
 *   • multiple auth entries  (any entry containing an unlisted target rejects)
 *   • allowedTargets composition  (all listed targets accepted; one unlisted rejects)
 *   • NUL-terminator stripping  (method\0 always equals method)
 *   • whitespace normalisation on allowedTargets entries
 *   • boundary at exactly MAX_AUTH_TREE_DEPTH (32)  (caught) and beyond (not inspected)
 *
 * Every property is stated as a universal claim and checked against generated
 * inputs, not a single crafted example.
 */
import * as fc from "fast-check";
import { describe, it, expect } from "@jest/globals";
import {
  assertAuthScopeMatches,
} from "../../src/services/soroban/signingPrep";
import { AuthScopeMismatchError } from "../../src/services/soroban/errors";
import type { SimulationSuccess } from "../../src/services/soroban/sdkAdapter";
import type { ApprovedAuthScope } from "../../src/services/soroban/signingPrep";

// ─── Constants mirrored from signingPrep.ts ───────────────────────────────────

/** Must stay in sync with the private constant in signingPrep.ts. */
const MAX_AUTH_TREE_DEPTH = 32;

// ─── Test contract IDs (strkey format, start with C) ─────────────────────────

const VAULT  = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const ROUTER = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBE4PQ2";
const TOKEN  = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC5Q62K";

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Build a raw-XDR-shape invocation node. */
function node(
  contractId: string,
  method: string,
  subs: unknown[] = []
): unknown {
  return {
    function: { contractAddress: contractId, functionName: method, args: [] },
    subInvocations: subs,
  };
}

/** Build a raw-XDR-shape auth entry with a single root invocation. */
function entry(root: unknown): unknown {
  return {
    credentials: { sourceAccount: { address: "GUSER" } },
    rootInvocation: root,
  };
}

/** Build a simulation result from a list of auth entries. */
function sim(entries: unknown[]): SimulationSuccess {
  return { result: { auth: entries } };
}

/**
 * Nest `inner` under `depth` layers of wrapping nodes that all belong to
 * `contractId:method`, producing a chain of that length before `inner`.
 */
function nestAt(
  inner: unknown,
  depth: number,
  contractId: string,
  method: string
): unknown {
  let current = inner;
  for (let i = 0; i < depth; i++) {
    current = node(contractId, method, [current]);
  }
  return current;
}

// ─── Arbitraries ──────────────────────────────────────────────────────────────

/** Generates a non-empty method name without NUL characters. */
const methodArb = fc
  .string({ minLength: 1, maxLength: 20 })
  .filter((s) => !s.includes("\0") && s.trim().length > 0);

/** Generates a depth in [0, MAX_AUTH_TREE_DEPTH]. */
const depthWithinBoundArb = fc.integer({ min: 0, max: MAX_AUTH_TREE_DEPTH });

/** Generates a depth strictly greater than MAX_AUTH_TREE_DEPTH (beyond the traversal limit). */
const depthBeyondBoundArb = fc.integer({
  min: MAX_AUTH_TREE_DEPTH + 1,
  max: MAX_AUTH_TREE_DEPTH + 20,
});

/** Generates a list length in [1, 8] — number of sibling sub-invocations. */
const widthArb = fc.integer({ min: 1, max: 8 });

/** Generates a list length in [0, 4] — number of additional allowed targets. */
const extraTargetsCountArb = fc.integer({ min: 0, max: 4 });

// ─── 1. Width properties ──────────────────────────────────────────────────────

describe("property: arbitrary-width auth tree — all siblings match approved", () => {
  /**
   * Property: when every sibling in a tree node is an approved call, the check
   * always accepts — regardless of how many siblings there are.
   */
  it("accepts any number of sibling sub-invocations that all match approved", () => {
    fc.assert(
      fc.property(widthArb, fc.integer({ min: 1, max: 4 }), (width, entries) => {
        const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
        const subs = Array.from({ length: width }, () => node(VAULT, "swap"));
        const root = node(VAULT, "swap", subs);
        const authEntries = Array.from({ length: entries }, () => entry(root));

        expect(() => assertAuthScopeMatches(sim(authEntries), approved)).not.toThrow();
      })
    );
  });
});

describe("property: arbitrary-width auth tree — one sibling escalates", () => {
  /**
   * Property: injecting one unlisted sibling anywhere in a list of otherwise-
   * approved siblings always triggers rejection.
   */
  it("rejects when any one sibling is an unlisted contract", () => {
    fc.assert(
      fc.property(
        widthArb,
        fc.integer({ min: 0, max: 7 }), // position of the bad sibling
        (width, badPos) => {
          const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
          const pos = badPos % (width + 1); // clamp to [0, width]
          const subs: unknown[] = Array.from({ length: width }, () =>
            node(VAULT, "swap")
          );
          subs.splice(pos, 0, node(ROUTER, "transfer")); // inject escalation

          const root = node(VAULT, "swap", subs);
          expect(() =>
            assertAuthScopeMatches(sim([entry(root)]), approved)
          ).toThrow(AuthScopeMismatchError);
        }
      )
    );
  });
});

// ─── 2. Depth properties ──────────────────────────────────────────────────────

describe("property: arbitrary nesting depth within bound", () => {
  /**
   * Property: an escalation buried at any depth d ∈ [0, MAX_AUTH_TREE_DEPTH]
   * is always caught by the traversal.
   */
  it("catches an escalating leaf at every depth within the traversal bound", () => {
    fc.assert(
      fc.property(depthWithinBoundArb, (depth) => {
        const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
        // Build: depth layers of VAULT:swap wrapping a ROUTER:transfer leaf.
        const escalatingLeaf = node(ROUTER, "transfer");
        const chain = nestAt(escalatingLeaf, depth, VAULT, "swap");
        const root = node(VAULT, "swap", [chain]);

        expect(() =>
          assertAuthScopeMatches(sim([entry(root)]), approved)
        ).toThrow(AuthScopeMismatchError);
      })
    );
  });

  /**
   * Property: a valid tree of any depth d ∈ [0, MAX_AUTH_TREE_DEPTH] where
   * every node is the approved call is always accepted.
   */
  it("accepts a matching tree at every depth within the traversal bound", () => {
    fc.assert(
      fc.property(depthWithinBoundArb, (depth) => {
        const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
        // A chain of depth layers, all VAULT:swap — no escalation.
        const leaf = node(VAULT, "swap");
        const chain = nestAt(leaf, depth, VAULT, "swap");

        expect(() =>
          assertAuthScopeMatches(sim([entry(chain)]), approved)
        ).not.toThrow();
      })
    );
  });
});

describe("property: escalation buried beyond MAX_AUTH_TREE_DEPTH is not inspected", () => {
  /**
   * Property: an escalation nested strictly beyond the traversal bound is not
   * reached by the walker, so the check does not throw.  This is the documented
   * trade-off: an adversarial simulation could nest past the bound to avoid
   * detection; callers who want full coverage must keep trees within the bound.
   */
  it("does not throw for escalation buried deeper than MAX_AUTH_TREE_DEPTH layers", () => {
    fc.assert(
      fc.property(depthBeyondBoundArb, (depth) => {
        const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
        // depth layers of VAULT:swap wrapping a ROUTER:transfer escalation.
        // The wrapping chain is deeper than MAX_AUTH_TREE_DEPTH, so the leaf
        // is never visited.
        const escalatingLeaf = node(ROUTER, "transfer");
        const deep = nestAt(escalatingLeaf, depth, VAULT, "swap");

        expect(() =>
          assertAuthScopeMatches(sim([entry(deep)]), approved)
        ).not.toThrow();
      })
    );
  });
});

// ─── 3. Multiple-entry properties ────────────────────────────────────────────

describe("property: multiple auth entries — any escalating entry rejects", () => {
  /**
   * Property: given N entries that all look fine plus one entry that escalates,
   * the check rejects regardless of how many good entries precede the bad one.
   */
  it("rejects when any one of N entries contains an escalation", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }), // good entries before the bad one
        fc.integer({ min: 0, max: 5 }), // good entries after the bad one
        (before, after) => {
          const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
          const good = entry(node(VAULT, "swap"));
          const bad = entry(node(ROUTER, "drain"));

          const authEntries = [
            ...Array.from({ length: before }, () => good),
            bad,
            ...Array.from({ length: after }, () => good),
          ];

          expect(() =>
            assertAuthScopeMatches(sim(authEntries), approved)
          ).toThrow(AuthScopeMismatchError);
        }
      )
    );
  });

  /**
   * Property: N entries that all match the approved intent always pass,
   * regardless of N.
   */
  it("accepts any number of entries that all match the approved intent", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10 }), (count) => {
        const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
        const authEntries = Array.from({ length: count }, () =>
          entry(node(VAULT, "swap"))
        );

        expect(() =>
          assertAuthScopeMatches(sim(authEntries), approved)
        ).not.toThrow();
      })
    );
  });
});

// ─── 4. allowedTargets composition properties ─────────────────────────────────

describe("property: allowedTargets — exact listed targets always pass", () => {
  /**
   * Property: any set of cross-contract calls that all appear in allowedTargets
   * is accepted at any depth within the traversal bound.
   */
  it("accepts a forwarded auth context whose every target is in allowedTargets", () => {
    const extraTargets = [`${ROUTER}:transfer`, `${TOKEN}:approve`];
    fc.assert(
      fc.property(depthWithinBoundArb, fc.boolean(), (depth, useRouter) => {
        const approved: ApprovedAuthScope = {
          contractId: VAULT,
          method: "swap",
          allowedTargets: extraTargets,
        };
        // Pick one of the two allowed targets as the cross-contract leaf.
        const [leafContract, leafMethod] = useRouter
          ? [ROUTER, "transfer"]
          : [TOKEN, "approve"];
        const crossContractLeaf = node(leafContract, leafMethod);
        const chain = nestAt(crossContractLeaf, depth, VAULT, "swap");
        const root = node(VAULT, "swap", [chain]);

        expect(() =>
          assertAuthScopeMatches(sim([entry(root)]), approved)
        ).not.toThrow();
      })
    );
  });

  /**
   * Property: a target that is not in allowedTargets always causes rejection,
   * even when other targets in the tree are listed.
   */
  it("rejects when at least one forwarded target is not in allowedTargets", () => {
    fc.assert(
      fc.property(depthWithinBoundArb, (depth) => {
        // allowedTargets names ROUTER:transfer but not TOKEN:burn.
        const approved: ApprovedAuthScope = {
          contractId: VAULT,
          method: "swap",
          allowedTargets: [`${ROUTER}:transfer`],
        };
        // Tree: VAULT:swap → ROUTER:transfer (listed) → TOKEN:burn (not listed)
        const unlisted = node(TOKEN, "burn");
        const listedNode = node(ROUTER, "transfer", [unlisted]);
        const chain = nestAt(listedNode, depth, VAULT, "swap");
        const root = node(VAULT, "swap", [chain]);

        expect(() =>
          assertAuthScopeMatches(sim([entry(root)]), approved)
        ).toThrow(AuthScopeMismatchError);
      })
    );
  });
});

describe("property: allowedTargets — whitespace is stripped before comparison", () => {
  /**
   * Property: an allowedTargets entry with leading/trailing whitespace still
   * matches the corresponding tree node.  The source of this target string is
   * the caller (e.g. deserialized from JSON), so the guard must not reject a
   * valid intent due to padding.
   */
  it("accepts a target when the allowedTargets entry has surrounding whitespace", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 3 }).map((n) => " ".repeat(n)),
        fc.integer({ min: 0, max: 3 }).map((n) => " ".repeat(n)),
        (leading, trailing) => {
          const rawTarget = `${ROUTER}:transfer`;
          const approved: ApprovedAuthScope = {
            contractId: VAULT,
            method: "swap",
            // The allowedTargets entry has whitespace padding.
            allowedTargets: [`${leading}${rawTarget}${trailing}`],
          };
          const crossContractCall = node(ROUTER, "transfer");
          const root = node(VAULT, "swap", [crossContractCall]);

          expect(() =>
            assertAuthScopeMatches(sim([entry(root)]), approved)
          ).not.toThrow();
        }
      )
    );
  });
});

// ─── 5. NUL-terminator stripping ─────────────────────────────────────────────

describe("property: NUL-terminator stripping on function names", () => {
  /**
   * Property: appending any number of NUL characters to the approved method
   * name in the XDR node does not cause the check to fail — the guard strips
   * NUL terminators before comparing.
   */
  it("accepts a method name with 1–4 trailing NUL bytes as the approved method", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 4 }), (nuls) => {
        const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
        // The node carries "swap\0\0…" (nuls NUL bytes appended).
        const methodWithNuls = "swap" + "\0".repeat(nuls);
        const root = node(VAULT, methodWithNuls);

        expect(() =>
          assertAuthScopeMatches(sim([entry(root)]), approved)
        ).not.toThrow();
      })
    );
  });

  /**
   * Property: NUL stripping applies inside allowedTargets entries too.  A
   * cross-contract call whose function name ends in NUL bytes is accepted
   * when the stripped form is in the allowedTargets list.
   */
  it("accepts an allowedTargets cross-contract call whose method has trailing NULs", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 4 }), (nuls) => {
        const approved: ApprovedAuthScope = {
          contractId: VAULT,
          method: "swap",
          allowedTargets: [`${ROUTER}:transfer`],
        };
        const methodWithNuls = "transfer" + "\0".repeat(nuls);
        const crossContractLeaf = node(ROUTER, methodWithNuls);
        const root = node(VAULT, "swap", [crossContractLeaf]);

        expect(() =>
          assertAuthScopeMatches(sim([entry(root)]), approved)
        ).not.toThrow();
      })
    );
  });
});

// ─── 6. Arbitrary method names ────────────────────────────────────────────────

describe("property: arbitrary approved method name — exact match always required", () => {
  /**
   * Property: for any method name `m`, an entry whose root invocation uses
   * exactly `m` is accepted; an entry that uses any different non-empty method
   * is rejected.
   */
  it("accepts exactly the approved method and rejects any other", () => {
    fc.assert(
      fc.property(methodArb, methodArb, (approvedMethod, otherMethod) => {
        fc.pre(approvedMethod !== otherMethod);

        const approved: ApprovedAuthScope = {
          contractId: VAULT,
          method: approvedMethod,
        };

        // Exact match — must pass.
        expect(() =>
          assertAuthScopeMatches(
            sim([entry(node(VAULT, approvedMethod))]),
            approved
          )
        ).not.toThrow();

        // Different method — must fail.
        expect(() =>
          assertAuthScopeMatches(
            sim([entry(node(VAULT, otherMethod))]),
            approved
          )
        ).toThrow(AuthScopeMismatchError);
      }),
      { numRuns: 200 }
    );
  });
});

// ─── 7. Exact boundary at MAX_AUTH_TREE_DEPTH ─────────────────────────────────

describe("boundary: escalation at exactly MAX_AUTH_TREE_DEPTH (depth 32)", () => {
  /**
   * The traversal bound is depth 32 measured from the root (depth 0).
   * walkInvocation increments `depth` before calling recursively, and
   * terminates when `depth > MAX_AUTH_TREE_DEPTH`.
   * That means a node first visited at depth = MAX_AUTH_TREE_DEPTH (32) is
   * still inspected; a node first visited at depth = MAX_AUTH_TREE_DEPTH + 1
   * (33) is not.
   *
   * Concretely: the root is at depth 0.  Its child is at depth 1.  A chain
   * of MAX_AUTH_TREE_DEPTH wrapping nodes puts the leaf at depth
   * MAX_AUTH_TREE_DEPTH, which is still inside the guard.
   */
  it("catches an escalating leaf nested exactly MAX_AUTH_TREE_DEPTH layers deep", () => {
    const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
    const escalatingLeaf = node(ROUTER, "transfer");
    // nestAt(leaf, MAX_AUTH_TREE_DEPTH, ...) wraps leaf in MAX_AUTH_TREE_DEPTH
    // layers, putting the leaf at depth MAX_AUTH_TREE_DEPTH from the root node.
    const chain = nestAt(escalatingLeaf, MAX_AUTH_TREE_DEPTH, VAULT, "swap");

    expect(() =>
      assertAuthScopeMatches(sim([entry(chain)]), approved)
    ).toThrow(AuthScopeMismatchError);
  });

  it("does not throw for escalation at exactly MAX_AUTH_TREE_DEPTH + 1 layers", () => {
    const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
    const escalatingLeaf = node(ROUTER, "transfer");
    const chain = nestAt(
      escalatingLeaf,
      MAX_AUTH_TREE_DEPTH + 1,
      VAULT,
      "swap"
    );

    expect(() =>
      assertAuthScopeMatches(sim([entry(chain)]), approved)
    ).not.toThrow();
  });
});

// ─── 8. Forwarded authorization context — SDK accessor shape ──────────────────

describe("property: nested cross-contract calls in SDK accessor shape", () => {
  /**
   * The SDK can wrap auth entries in an accessor object rather than plain
   * fields.  These properties verify the walker handles that shape correctly
   * for nested trees.
   */

  /** Build an SDK-accessor-shape invocation node (methods instead of fields). */
  function sdkNode(
    contractId: string,
    method: string,
    subs: unknown[] = []
  ): unknown {
    return {
      function: () => ({ contractAddress: contractId, functionName: method, args: [] }),
      subInvocations: () => subs,
    };
  }

  /** Build an SDK-accessor-shape auth entry. */
  function sdkEntry(root: unknown): unknown {
    return {
      address: () => ({
        authorization: () => [{ rootInvocation: () => root }],
      }),
    };
  }

  it("accepts a matching nested tree in SDK accessor shape at any depth within bound", () => {
    fc.assert(
      fc.property(depthWithinBoundArb, (depth) => {
        const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
        const leaf = sdkNode(VAULT, "swap");
        // Build the chain using sdkNode wrappers.
        let current: unknown = leaf;
        for (let i = 0; i < depth; i++) {
          current = sdkNode(VAULT, "swap", [current]);
        }

        expect(() =>
          assertAuthScopeMatches(sim([sdkEntry(current)]), approved)
        ).not.toThrow();
      })
    );
  });

  it("catches an escalation in SDK accessor shape at any depth within bound", () => {
    fc.assert(
      fc.property(depthWithinBoundArb, (depth) => {
        const approved: ApprovedAuthScope = { contractId: VAULT, method: "swap" };
        const escalatingLeaf = sdkNode(ROUTER, "transfer");
        let current: unknown = escalatingLeaf;
        for (let i = 0; i < depth; i++) {
          current = sdkNode(VAULT, "swap", [current]);
        }
        const root = sdkNode(VAULT, "swap", [current]);

        expect(() =>
          assertAuthScopeMatches(sim([sdkEntry(root)]), approved)
        ).toThrow(AuthScopeMismatchError);
      })
    );
  });

  it("accepts an explicitly allowed cross-contract target in SDK accessor shape", () => {
    fc.assert(
      fc.property(depthWithinBoundArb, (depth) => {
        const approved: ApprovedAuthScope = {
          contractId: VAULT,
          method: "swap",
          allowedTargets: [`${ROUTER}:transfer`],
        };
        const allowedLeaf = sdkNode(ROUTER, "transfer");
        let current: unknown = allowedLeaf;
        for (let i = 0; i < depth; i++) {
          current = sdkNode(VAULT, "swap", [current]);
        }
        const root = sdkNode(VAULT, "swap", [current]);

        expect(() =>
          assertAuthScopeMatches(sim([sdkEntry(root)]), approved)
        ).not.toThrow();
      })
    );
  });
});

// ─── 9. No auth entries is always a no-op ─────────────────────────────────────

describe("property: empty auth entry list is always accepted", () => {
  /**
   * Property: regardless of the approved intent, an empty auth list authorizes
   * nothing and must never throw.
   */
  it("never throws for a simulation with zero auth entries", () => {
    fc.assert(
      fc.property(methodArb, (method) => {
        const approved: ApprovedAuthScope = { contractId: VAULT, method };
        expect(() =>
          assertAuthScopeMatches(sim([]), approved)
        ).not.toThrow();
        expect(() =>
          assertAuthScopeMatches({ result: {} }, approved)
        ).not.toThrow();
      })
    );
  });
});
