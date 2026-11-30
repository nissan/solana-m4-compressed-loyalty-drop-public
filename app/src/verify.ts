import type { Umi } from "@metaplex-foundation/umi";

import { mintTo, mintedInTree } from "./chain.js";
import type { Program } from "./index.js";
import type { AssetSource } from "./lookup.js";
import { dasSource } from "./lookup.js";
import { dasRpc, umi } from "./metaplex.js";

/** Where a finished drop is asked about itself: the tree's account and the asset API. */
export interface Readings {
  mintedInTree(): Promise<number>;
  indexedInCollection(): Promise<number>;
  source: AssetSource;
}

export function readings(context: Umi, drop: { tree: string; collection: string }): Readings {
  return {
    mintedInTree: () => mintedInTree(context, drop.tree),
    async indexedInCollection() {
      let indexed = 0;
      for (let page = 1; ; page++) {
        const found = await dasRpc(context).getAssetsByGroup({
          groupKey: "collection",
          groupValue: drop.collection,
          limit: 1_000,
          page,
        });
        indexed += found.items.length;
        if (found.items.length < 1_000) return indexed;
      }
    },
    source: dasSource(context, drop.collection, null),
  };
}

/**
 * Read a drop back and compare it with the list it was made from: the tree's
 * count, the asset API's count, and the first, middle and last wallet, each of
 * which must hold exactly one collectible that names it as owner and, in a
 * soulbound drop, is marked non-transferable.
 * Returns what did not match; an empty list means the drop is as claimed.
 */
export async function checkDrop(
  from: Readings,
  owners: readonly string[],
  print: (line: string) => void,
  soulbound = false,
): Promise<string[]> {
  const problems: string[] = [];
  const minted = await from.mintedInTree();
  print(`the tree's account says ${minted} minted (expected ${owners.length})`);
  if (minted !== owners.length) problems.push(`the tree holds ${minted}, not ${owners.length}`);

  const indexed = await from.indexedInCollection();
  print(`the asset API lists ${indexed} in the collection (expected ${owners.length})`);
  if (indexed !== owners.length) problems.push(`the asset API lists ${indexed}, not ${owners.length}`);

  for (const index of new Set([0, Math.floor(owners.length / 2), owners.length - 1])) {
    const owner = owners[index]!;
    const held = await from.source.collectiblesOf(owner);
    print(
      `wallet ${owner} (list entry ${index + 1}) holds ${held.items.length}: ${held.items.map((item) => `${item.name} ${item.id}${item.soulbound ? " (soulbound)" : ""}`).join(", ")}`,
    );
    if (held.items.length !== 1 || held.items[0]!.owner !== owner) {
      problems.push(`wallet ${owner} does not hold exactly one collectible of its own`);
    } else if (soulbound !== (held.items[0]!.soulbound ?? false)) {
      problems.push(`wallet ${owner}'s collectible is ${soulbound ? "not marked non-transferable" : "marked non-transferable"}`);
    }
  }
  return problems;
}

/**
 * Ask the chain, without sending anything, what happens when a key that is
 * not the tree's creator signs a mint into it. The transaction is fully signed
 * and simulated; the tree's count is read before and after.
 */
export async function simulateStrangerMint(
  context: Umi,
  drop: { program: Program; tree: string; collection: string },
): Promise<{ rejected: boolean; namedError: boolean; logs: string[]; mintedBefore: number; mintedAfter: number }> {
  const mintedBefore = await mintedInTree(context, drop.tree);
  const stranger = umi.generateSigner(context);
  const transaction = await mintTo(
    context,
    { ...drop, soulbound: false, name: "Not allowed", uri: "https://example.com/not-allowed.json" },
    stranger.publicKey,
    stranger,
  )
    .setBlockhash(await context.rpc.getLatestBlockhash())
    .buildAndSign(context);
  const result = await context.rpc.simulateTransaction(transaction, { verifySignatures: true });
  const logs = result.logs ?? [];
  return {
    rejected: result.err !== null,
    namedError: logs.some((line) => line.includes("TreeAuthorityIncorrect")),
    logs,
    mintedBefore,
    mintedAfter: await mintedInTree(context, drop.tree),
  };
}
