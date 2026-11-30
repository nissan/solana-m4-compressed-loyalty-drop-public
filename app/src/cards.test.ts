import { describe, expect, test } from "vitest";

import { generateTestAddresses } from "./addresses.js";
import { giving, refusal, revoking } from "./cards.js";
import { connect } from "./chain.js";
import { umi } from "./metaplex.js";

const [tree, otherTree, collection, holder, friend, dataHash, creatorHash, root, ...proof] = generateTestAddresses(
  11,
  "cards",
) as [string, string, string, string, string, string, string, string, ...string[]];
const LEAF = 5;
const SPL_COMPRESSION = "cmtDvXumGCrqC1Age74AVPhSRVXJMd8PJS91L8KbNCK";
const MPL_COMPRESSION = "mcmt6YrQEMKw8Mw43FmpRLmf7BqRnFMKmAcbxE3xkAW";

/** A context whose asset API answers for one collectible, as an indexer would, and whose RPC is a closed port. */
function contextWith(answer: { tree?: string; flags?: number } = {}) {
  const context = connect("http://127.0.0.1:1", { address: "11111111111111111111111111111111" });
  const rpc = context.rpc as unknown as Record<string, unknown>;
  rpc.getAsset = async () => ({
    ownership: { owner: holder, delegate: null },
    compression: { leaf_id: LEAF, data_hash: dataHash, creator_hash: creatorHash, flags: answer.flags },
    grouping: [],
    content: { metadata: { name: "Loyalty Drop" }, json_uri: "https://example.com/drop.json" },
    creators: [],
  });
  rpc.getAssetProof = async () => ({
    root,
    proof,
    node_index: 2 ** proof.length + LEAF,
    tree_id: answer.tree ?? tree,
  });
  return context;
}

const asset = generateTestAddresses(1, "asset")[0]!;
const signerOf = (context: ReturnType<typeof contextWith>, address: string) =>
  umi.createNoopSigner(umi.publicKey(address)) as ReturnType<typeof umi.createNoopSigner> & { context?: typeof context };

function only(builder: Awaited<ReturnType<typeof giving>>) {
  const instructions = builder.getInstructions();
  expect(instructions).toHaveLength(1);
  const keys = instructions[0]!.keys;
  return {
    addresses: keys.map((key) => key.pubkey as string),
    signers: keys.filter((key) => key.isSigner).map((key) => key.pubkey as string),
  };
}

describe("M4-009-S2: a holder gives a collectible to another wallet", () => {
  test("on v1 the holder signs a transfer in the SPL tree, with the asset API's proof", async () => {
    const context = contextWith();
    const built = only(
      await giving(context, { program: "v1", tree, collection }, asset, signerOf(context, holder), friend),
    );
    // The holder is both the leaf's owner and, with no delegate set, its delegate.
    expect([...new Set(built.signers)]).toEqual([holder]);
    expect(built.addresses).toEqual(expect.arrayContaining([tree, holder, friend, SPL_COMPRESSION, ...proof]));
    expect(built.addresses).not.toContain(MPL_COMPRESSION);
  });

  test("on V2 the holder signs as the authority, and the collection is named", async () => {
    const context = contextWith();
    const built = only(
      await giving(context, { program: "v2", tree, collection }, asset, signerOf(context, holder), friend),
    );
    expect(built.signers).toContain(holder);
    expect(built.addresses).toEqual(expect.arrayContaining([tree, holder, friend, collection, MPL_COMPRESSION, ...proof]));
  });

  test("a collectible the asset API places in another tree is not touched", async () => {
    const context = contextWith({ tree: otherTree });
    await expect(
      giving(context, { program: "v1", tree, collection }, asset, signerOf(context, holder), friend),
    ).rejects.toThrow("not in this drop's tree");
    await expect(revoking(context, { program: "v2", tree, collection }, asset)).rejects.toThrow("not in this drop's tree");
  });
});

describe("M4-009-S3: the brand tries to burn a collectible it does not hold", () => {
  test("on v1 the transaction is built with nobody signing for the holder, which the program refuses", async () => {
    const context = contextWith();
    const built = only(await revoking(context, { program: "v1", tree, collection }, asset));
    expect(built.signers).toEqual([]);
    expect(built.addresses).toEqual(expect.arrayContaining([tree, holder, SPL_COMPRESSION]));
  });

  test("M4-010-S3: on V2 the drop's key alone signs the burn, for the collection, with the card's own flags", async () => {
    const soulbound = contextWith({ flags: 4 });
    const builder = await revoking(soulbound, { program: "v2", tree, collection }, asset);
    const built = only(builder);
    expect(built.signers).toEqual([soulbound.payer.publicKey]);
    expect(built.signers).not.toContain(holder);
    expect(built.addresses).toEqual(expect.arrayContaining([tree, holder, collection, MPL_COMPRESSION, ...proof]));
    // The flags are part of the leaf the program checks: a burn built for an unmarked card is a different instruction.
    const plain = await revoking(contextWith({ flags: 0 }), { program: "v2", tree, collection }, asset);
    expect(Buffer.from(builder.getInstructions()[0]!.data)).not.toEqual(Buffer.from(plain.getInstructions()[0]!.data));
  });

  test("M4-010-S2: a holder's transfer of a soulbound card is built like any other; it is the program that refuses it", async () => {
    const context = contextWith({ flags: 4 });
    const built = only(await giving(context, { program: "v2", tree, collection }, asset, signerOf(context, holder), friend));
    expect(built.signers).toContain(holder);
  });

  test("the program's reason is read from the logs", () => {
    expect(
      refusal([
        "Program BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY invoke [1]",
        "Program log: Instruction: Burn",
        "Program log: AnchorError thrown in program/src/processor/burn.rs:60. Error Code: LeafAuthorityMustSign. Error Number: 6025. Error Message: This transaction must be signed by either the leaf owner or leaf delegate.",
        "Program BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY failed: custom program error: 0x1789",
      ]),
    ).toBe("LeafAuthorityMustSign: This transaction must be signed by either the leaf owner or leaf delegate");
    expect(
      refusal([
        "Program log: AnchorError occurred. Error Code: AssetIsNonTransferable. Error Number: 6046. Error Message: Asset is non-transferable.",
      ]),
    ).toBe("AssetIsNonTransferable: Asset is non-transferable");
    expect(
      refusal([
        "Program log: Error using concurrent merkle tree: Invalid root recomputed from proof",
        "Program cmtDvXumGCrqC1Age74AVPhSRVXJMd8PJS91L8KbNCK failed: Access violation",
      ]),
    ).toBe("Error using concurrent merkle tree: Invalid root recomputed from proof");
    expect(refusal(["Program 11111111111111111111111111111111 invoke [1]", "Program log: hello"])).toBeNull();
    expect(refusal([])).toBeNull();
  });
});
