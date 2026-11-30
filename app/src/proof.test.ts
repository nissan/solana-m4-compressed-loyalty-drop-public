import type { DasApiAsset, GetAssetProofRpcResponse } from "@metaplex-foundation/digital-asset-standard-api";
import { describe, expect, test } from "vitest";

import { generateTestAddresses } from "./addresses.js";
import { connect } from "./chain.js";
import { bubblegum, umi } from "./metaplex.js";
import type { LeafEvidence, Remembered } from "./proof.js";
import { evidenceFrom, leafHash, nextLeaf, proves, rememberedBy, rootOf } from "./proof.js";

const context = connect("http://127.0.0.1:1", { address: "11111111111111111111111111111111" });
const [tree, otherTree, collection, otherCollection, holder, stranger, neighbour, delegate] = generateTestAddresses(
  8,
  "proof",
) as [string, string, string, string, string, string, string, string];
const DEPTH = 3;
const HOLDERS_LEAF = 1;

const metadata = {
  name: "Loyalty Drop",
  uri: "https://example.com/loyalty-drop.json",
  sellerFeeBasisPoints: 0,
  collection: umi.some(umi.publicKey(collection)),
  creators: [],
};
const hashes = {
  dataHash: umi.publicKey(bubblegum.hashMetadataDataV2(metadata)),
  creatorHash: umi.publicKey(bubblegum.hashMetadataCreators(metadata.creators)),
};

/** A leaf as Bubblegum's own library hashes it, from the metadata and not from our fields. */
function mintedLeaf(owner: string, leafIndex: number) {
  return umi.publicKey(
    bubblegum.hashLeafV2(context, {
      merkleTree: umi.publicKey(tree),
      owner: umi.publicKey(owner),
      leafIndex,
      metadata,
    }),
  );
}

// Three collectibles minted in order: to a neighbour, to the holder, to another neighbour.
const leaves = [mintedLeaf(neighbour, 0), mintedLeaf(holder, HOLDERS_LEAF), mintedLeaf(neighbour, 2)];
const root = bubblegum.getMerkleRoot(leaves, DEPTH);
const chain: Remembered[] = [
  { root: bubblegum.getMerkleRoot(leaves.slice(0, 2), DEPTH), index: 1 },
  { root, index: 2 },
];
const evidence: LeafEvidence = {
  leaf: HOLDERS_LEAF,
  delegate: null,
  ...hashes,
  assetDataHash: null,
  flags: 0,
  proof: bubblegum.getMerkleProofAtIndex(leaves, DEPTH, HOLDERS_LEAF),
};
const claimed = { program: "v2" as const, tree, collection, owner: holder };

describe("M4-007-S1: a collectible the tree on chain vouches for", () => {
  test("the leaf hash is the one Bubblegum's library computes from the metadata", () => {
    expect(umi.publicKey(leafHash(context, claimed, evidence))).toBe(leaves[HOLDERS_LEAF]);
    expect(evidence.proof).toHaveLength(DEPTH);
  });

  test("its proof leads to the tree's newest root", () => {
    expect(proves(context, claimed, evidence, chain)).toBe(true);
  });

  test("a leaf held through a delegate is hashed with the delegate, not the owner", () => {
    const delegated = umi.publicKey(
      bubblegum.hashLeafV2(context, {
        merkleTree: umi.publicKey(tree),
        owner: umi.publicKey(holder),
        delegate: umi.publicKey(delegate),
        leafIndex: 0,
        metadata,
      }),
    );
    const one = [delegated];
    const proof = bubblegum.getMerkleProofAtIndex(one, DEPTH, 0);
    const remembered = [{ root: bubblegum.getMerkleRoot(one, DEPTH), index: 0 }];
    expect(proves(context, claimed, { ...evidence, leaf: 0, delegate, proof }, remembered)).toBe(true);
    expect(proves(context, claimed, { ...evidence, leaf: 0, delegate: null, proof }, remembered)).toBe(false);
  });

  test("an older root counts while no later change has written this leaf", () => {
    const before = chain.slice(0, 1);
    const older: LeafEvidence = { ...evidence, proof: bubblegum.getMerkleProofAtIndex(leaves.slice(0, 2), DEPTH, 1) };
    expect(proves(context, claimed, older, before)).toBe(true);
    // The third mint wrote leaf 2: the holder's leaf is as it was.
    expect(proves(context, claimed, older, chain)).toBe(true);
  });

  test("a collectible that left and came back is proved by the newest time the tree had that root", () => {
    const away = { root: mintedLeaf(stranger, HOLDERS_LEAF), index: HOLDERS_LEAF };
    const back = { root, index: HOLDERS_LEAF };
    expect(proves(context, claimed, evidence, [...chain, away, back])).toBe(true);
  });
});

describe("M4-009: a collectible of a drop made with Bubblegum v1", () => {
  const v1Metadata = {
    name: "Loyalty Drop",
    uri: "https://example.com/loyalty-drop.json",
    sellerFeeBasisPoints: 0,
    collection: { key: umi.publicKey(collection), verified: true },
    creators: [],
  };
  /** A v1 leaf as Bubblegum's own library hashes it. */
  const v1Leaf = (owner: string, leafIndex: number) =>
    umi.publicKey(
      bubblegum.hashLeaf(context, {
        merkleTree: umi.publicKey(tree),
        owner: umi.publicKey(owner),
        leafIndex,
        metadata: v1Metadata,
      }),
    );
  const v1Leaves = [v1Leaf(neighbour, 0), v1Leaf(holder, HOLDERS_LEAF)];
  const v1Chain: Remembered[] = [{ root: bubblegum.getMerkleRoot(v1Leaves, DEPTH), index: 1 }];
  const v1Evidence: LeafEvidence = {
    ...evidence,
    dataHash: umi.publicKey(bubblegum.hashMetadataData(v1Metadata)),
    proof: bubblegum.getMerkleProofAtIndex(v1Leaves, DEPTH, HOLDERS_LEAF),
  };
  const v1Claimed = { ...claimed, program: "v1" as const };

  test("the leaf hash is the one Bubblegum's library computes for a v1 leaf, and its proof leads to the root", () => {
    expect(umi.publicKey(leafHash(context, v1Claimed, v1Evidence))).toBe(v1Leaves[HOLDERS_LEAF]);
    expect(proves(context, v1Claimed, v1Evidence, v1Chain)).toBe(true);
  });

  test("it is refused for another wallet, for another tree, and when the drop is taken for a V2 drop", () => {
    expect(proves(context, { ...v1Claimed, owner: stranger }, v1Evidence, v1Chain)).toBe(false);
    expect(proves(context, { ...v1Claimed, tree: otherTree }, v1Evidence, v1Chain)).toBe(false);
    expect(proves(context, { ...v1Claimed, program: "v2" }, v1Evidence, v1Chain)).toBe(false);
  });

  test("a V2 leaf is not proved for a drop the server knows as v1", () => {
    expect(proves(context, { ...claimed, program: "v1" }, evidence, chain)).toBe(false);
  });
});

describe("M4-007-S2: an answer the chain does not vouch for", () => {
  test("the right proof presented for another wallet, another collection or another tree", () => {
    expect(proves(context, { ...claimed, owner: stranger }, evidence, chain)).toBe(false);
    expect(proves(context, { ...claimed, collection: otherCollection }, evidence, chain)).toBe(false);
    expect(proves(context, { ...claimed, tree: otherTree }, evidence, chain)).toBe(false);
  });

  test("a neighbour's leaf and proof presented as this wallet's", () => {
    const neighbours: LeafEvidence = { ...evidence, leaf: 0, proof: bubblegum.getMerkleProofAtIndex(leaves, DEPTH, 0) };
    expect(proves(context, { ...claimed, owner: neighbour }, neighbours, chain)).toBe(true);
    expect(proves(context, claimed, neighbours, chain)).toBe(false);
  });

  test("an altered proof, leaf number, metadata hash, creator hash, extra data or flags", () => {
    const altered: LeafEvidence[] = [
      { ...evidence, proof: [evidence.proof[1]!, evidence.proof[0]!, evidence.proof[2]!] },
      { ...evidence, proof: evidence.proof.slice(0, 2) },
      { ...evidence, leaf: 0 },
      { ...evidence, dataHash: hashes.creatorHash },
      { ...evidence, creatorHash: hashes.dataHash },
      { ...evidence, assetDataHash: hashes.dataHash },
      { ...evidence, flags: 4 },
    ];
    for (const one of altered) expect(proves(context, claimed, one, chain)).toBe(false);
  });

  test("a root the tree's account does not remember", () => {
    expect(proves(context, claimed, evidence, chain.slice(0, 1))).toBe(false);
    expect(proves(context, claimed, evidence, [])).toBe(false);
  });

  test("a collectible transferred away since the proof was made: its leaf was written after that root", () => {
    const transferred = [...chain, { root: mintedLeaf(stranger, HOLDERS_LEAF), index: HOLDERS_LEAF }];
    expect(proves(context, claimed, evidence, transferred)).toBe(false);
    // A later change to a different leaf leaves the proof standing.
    expect(proves(context, claimed, evidence, [...chain, { root: mintedLeaf(stranger, 5), index: 5 }])).toBe(true);
  });
});

describe("M4-010-S1: the proof of the tree's next, still empty, place", () => {
  const EMPTY = umi.publicKey(new Uint8Array(32));
  const all = Array.from({ length: 2 ** DEPTH }, (_unused, index) => mintedLeaf(holder, index));
  /** What the tree's account keeps once `count` leaves have been added: its newest leaf's path, and the count. */
  const newestOf = (count: number) => ({
    leaf: count === 0 ? EMPTY : all[count - 1]!,
    proof:
      count === 0
        ? Array.from({ length: DEPTH }, () => EMPTY)
        : bubblegum.getMerkleProofAtIndex(all.slice(0, count), DEPTH, count - 1),
    index: count,
  });

  test("for every fill of a small tree it is the proof the whole tree gives for that empty place", () => {
    for (let count = 0; count < 2 ** DEPTH; count++) {
      const expected = bubblegum.getMerkleProofAtIndex([...all.slice(0, count), EMPTY], DEPTH, count);
      expect(nextLeaf(newestOf(count)), `after ${count} leaves`).toEqual({ index: count, proof: expected });
    }
  });

  test("a leaf put there with that proof gives the root the tree will have", () => {
    for (let count = 0; count < 2 ** DEPTH; count++) {
      const { index, proof } = nextLeaf(newestOf(count));
      const walked = rootOf(umi.publicKeyBytes(all[count]!), index, proof.map((node) => umi.publicKeyBytes(node)));
      expect(umi.publicKey(walked), `after ${count} leaves`).toBe(bubblegum.getMerkleRoot(all.slice(0, count + 1), DEPTH));
    }
  });

  test("a full tree has no next place", () => {
    expect(() => nextLeaf(newestOf(2 ** DEPTH))).toThrow("the tree is full");
  });
});

describe("reading the asset API's answer and the tree's account", () => {
  const asset = {
    compression: { leaf_id: 7, data_hash: hashes.dataHash, creator_hash: hashes.creatorHash },
    ownership: { delegate: null },
  } as unknown as DasApiAsset;
  const proof = { proof: evidence.proof } as GetAssetProofRpcResponse;

  test("a leaf with no delegate, extra data or flags", () => {
    expect(evidenceFrom(asset, proof)).toEqual({ ...evidence, leaf: 7 });
  });

  test("a leaf with a delegate, extra data and flags", () => {
    const full = {
      compression: { ...asset.compression, asset_data_hash: hashes.dataHash, flags: 1 },
      ownership: { delegate },
    } as unknown as DasApiAsset;
    expect(evidenceFrom(full, proof)).toEqual({ ...evidence, leaf: 7, delegate, assetDataHash: hashes.dataHash, flags: 1 });
  });

  test("the account's ring of changes is read oldest first, whether or not it has wrapped", () => {
    const log = (index: number) => ({ root: mintedLeaf(holder, index), pathNodes: [], index });
    const ring = [log(0), log(1), log(2), log(3)];
    expect(rememberedBy({ changeLogs: ring, activeIndex: 1n, bufferSize: 2n }).map((change) => change.index)).toEqual([0, 1]);
    expect(rememberedBy({ changeLogs: ring, activeIndex: 1n, bufferSize: 4n }).map((change) => change.index)).toEqual([
      2, 3, 0, 1,
    ]);
    expect(rememberedBy({ changeLogs: ring, activeIndex: 3n, bufferSize: 4n }).map((change) => change.index)).toEqual([
      0, 1, 2, 3,
    ]);
  });
});
