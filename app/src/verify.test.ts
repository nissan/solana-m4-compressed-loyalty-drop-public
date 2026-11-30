import { describe, expect, test } from "vitest";

import { generateTestAddresses } from "./addresses.js";
import { treeFor } from "./chain.js";
import type { Readings } from "./verify.js";
import { checkDrop } from "./verify.js";

const owners = generateTestAddresses(9, "verify");

function readingsOf(
  overrides: Partial<{ minted: number; indexed: number; held: (owner: string) => string[]; soulbound: boolean }>,
): Readings {
  const held = overrides.held ?? ((owner: string) => [owner]);
  return {
    mintedInTree: async () => overrides.minted ?? owners.length,
    indexedInCollection: async () => overrides.indexed ?? owners.length,
    source: {
      collectiblesOf: async (owner) => ({
        items: held(owner).map((holder, index) => ({
          id: `asset-${index}`,
          name: "Loyalty Drop",
          owner: holder,
          collection: "collection",
          tree: "tree",
          leaf: index,
          ...(overrides.soulbound ? { soulbound: true as const } : {}),
        })),
        searchedAll: true,
      }),
    },
  };
}

describe("reading a drop back", () => {
  test("a drop that matches its list has nothing to report, and says what it read", async () => {
    const lines: string[] = [];
    expect(await checkDrop(readingsOf({}), owners, (line) => lines.push(line))).toEqual([]);
    expect(lines[0]).toBe("the tree's account says 9 minted (expected 9)");
    expect(lines[1]).toBe("the asset API lists 9 in the collection (expected 9)");
    expect(lines.slice(2).map((line) => line.split(" ")[1])).toEqual([owners[0], owners[4], owners[8]]);
  });

  test("a short tree, a short index, an empty wallet, a doubled wallet and a wrong owner are each reported", async () => {
    const quiet = () => {};
    expect(await checkDrop(readingsOf({ minted: 8 }), owners, quiet)).toEqual(["the tree holds 8, not 9"]);
    expect(await checkDrop(readingsOf({ indexed: 10 }), owners, quiet)).toEqual(["the asset API lists 10, not 9"]);
    expect(await checkDrop(readingsOf({ held: () => [] }), owners, quiet)).toHaveLength(3);
    expect(await checkDrop(readingsOf({ held: (owner) => [owner, owner] }), owners, quiet)).toHaveLength(3);
    expect(await checkDrop(readingsOf({ held: () => [owners[1]!] }), owners, quiet)).toHaveLength(3);
  });

  test("M4-010-S1: a soulbound drop is as claimed only if the cards read back are marked non-transferable", async () => {
    const lines: string[] = [];
    expect(await checkDrop(readingsOf({ soulbound: true }), owners, (line) => lines.push(line), true)).toEqual([]);
    expect(lines[2]).toMatch(/ holds 1: Loyalty Drop asset-0 \(soulbound\)$/);
    const unmarked = await checkDrop(readingsOf({}), owners, () => {}, true);
    expect(unmarked).toHaveLength(3);
    expect(unmarked[0]).toBe(`wallet ${owners[0]}'s collectible is not marked non-transferable`);
    // And the other way: an ordinary drop whose cards turn out to be locked is not what was claimed either.
    expect(await checkDrop(readingsOf({ soulbound: true }), owners, () => {})).toHaveLength(3);
  });
});

describe("the tree is sized to the list", () => {
  test("the cheapest accepted shape with a leaf for every address, never a canopy", () => {
    expect(treeFor(1)).toEqual({ maxDepth: 3, maxBufferSize: 8, canopyDepth: 0 });
    expect(treeFor(8).maxDepth).toBe(3);
    expect(treeFor(9).maxDepth).toBe(5);
    expect(treeFor(33)).toEqual({ maxDepth: 14, maxBufferSize: 64, canopyDepth: 0 });
    expect(treeFor(10_000)).toEqual({ maxDepth: 14, maxBufferSize: 64, canopyDepth: 0 });
    expect(treeFor(16_385).maxDepth).toBe(15);
    expect(treeFor(2 ** 20).maxDepth).toBe(20);
    expect(() => treeFor(2 ** 20 + 1)).toThrow("do not fit one tree");
  });
});
