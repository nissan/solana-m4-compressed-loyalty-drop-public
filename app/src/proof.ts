import type { DasApiAsset, GetAssetProofRpcResponse } from "@metaplex-foundation/digital-asset-standard-api";
import type { ChangeLog, ConcurrentMerkleTree } from "@metaplex-foundation/mpl-account-compression";
import type { Umi } from "@metaplex-foundation/umi";

import type { Program } from "./index.js";
import type { Collectible } from "./lookup.js";
import { bubblegum, compression, dasRpc, splCompression, umi } from "./metaplex.js";

/**
 * What the asset API says about one leaf of the tree. None of it is trusted:
 * it counts only if, hashed together with the wallet, the collection and the
 * tree this server already knows, it leads to a root the chain holds.
 */
export interface LeafEvidence {
  leaf: number;
  /** Null when the leaf has no delegate: Bubblegum then stores the owner in its place. */
  delegate: string | null;
  dataHash: string;
  creatorHash: string;
  /** Null when the leaf carries no extra data: Bubblegum then stores the hash of nothing. */
  assetDataHash: string | null;
  flags: number;
  /** Sibling hashes from the leaf up, one per level of the tree. */
  proof: string[];
}

/** What this server claims on its own account: its drop's program, tree and collection, and the wallet that signed in. */
export interface Claimed {
  program: Program;
  tree: string;
  collection: string;
  owner: string;
}

/** One change the tree's account remembers: the root after it, and the leaf it wrote. */
export type Remembered = Pick<ChangeLog, "root" | "index">;

const bytes = (address: string): Uint8Array => umi.publicKeyBytes(umi.publicKey(address));

/**
 * The hash Bubblegum keeps for a leaf: its leaf schema, in order, through keccak-256.
 *
 * A V2 leaf names its collection, so the server's own collection goes into the
 * hash. A v1 leaf does not: the collection is inside the data hash, which comes
 * from the asset API. There the tree stands for the drop, because only the
 * tree's creator can mint into it.
 */
export function leafHash(context: Pick<Umi, "eddsa" | "programs">, claimed: Claimed, evidence: LeafEvidence): Uint8Array {
  const [assetId] = bubblegum.findLeafAssetIdPda(context, {
    merkleTree: umi.publicKey(claimed.tree),
    leafIndex: evidence.leaf,
  });
  const nonce = new Uint8Array(8);
  new DataView(nonce.buffer).setBigUint64(0, BigInt(evidence.leaf), true);
  const shared = [
    bytes(assetId),
    bytes(claimed.owner),
    bytes(evidence.delegate ?? claimed.owner),
    nonce,
    bytes(evidence.dataHash),
    bytes(evidence.creatorHash),
  ];
  if (claimed.program === "v1") return bubblegum.hash([Uint8Array.of(1), ...shared]);
  return bubblegum.hash([
    Uint8Array.of(2),
    ...shared,
    bubblegum.hashCollection(umi.publicKey(claimed.collection)),
    evidence.assetDataHash === null ? bubblegum.hashAssetData() : bytes(evidence.assetDataHash),
    Uint8Array.of(evidence.flags),
  ]);
}

/** Walk from a leaf to the root: at each level, hash with the sibling, left or right by the leaf's position. */
export function rootOf(leaf: Uint8Array, index: number, proof: readonly Uint8Array[]): Uint8Array {
  let node = leaf;
  let position = index;
  for (const sibling of proof) {
    node = bubblegum.hash(position % 2 === 0 ? [node, sibling] : [sibling, node]);
    position = Math.floor(position / 2);
  }
  return node;
}

/**
 * True when the tree, as the chain holds it now, has this leaf with this owner
 * and this collection.
 *
 * The proof must lead to a root the tree's account remembers, and no change
 * the account has recorded since that root may have written this leaf. The
 * second half is what makes an older root safe to accept: a collectible that
 * was transferred away after the proof was made writes its leaf, and is refused.
 */
export function proves(
  context: Pick<Umi, "eddsa" | "programs">,
  claimed: Claimed,
  evidence: LeafEvidence,
  remembered: readonly Remembered[],
): boolean {
  const root = umi.publicKey(rootOf(leafHash(context, claimed, evidence), evidence.leaf, evidence.proof.map(bytes)));
  const at = remembered.findLastIndex((change) => change.root === root);
  return at >= 0 && remembered.slice(at + 1).every((change) => change.index !== evidence.leaf);
}

/** The asset API's answers about one collectible, reduced to what the leaf hash needs. */
export function evidenceFrom(asset: DasApiAsset, proof: GetAssetProofRpcResponse): LeafEvidence {
  return {
    leaf: asset.compression.leaf_id,
    delegate: asset.ownership.delegate,
    dataHash: asset.compression.data_hash,
    creatorHash: asset.compression.creator_hash,
    assetDataHash: asset.compression.asset_data_hash ?? null,
    flags: asset.compression.flags ?? 0,
    proof: proof.proof,
  };
}

/** The changes the tree's account remembers, oldest first. The account keeps them in a ring. */
export function rememberedBy(tree: Pick<ConcurrentMerkleTree, "activeIndex" | "bufferSize" | "changeLogs">): Remembered[] {
  const ring = tree.changeLogs.length;
  const newest = Number(tree.activeIndex);
  const kept = Number(tree.bufferSize);
  return Array.from({ length: kept }, (_, place) => tree.changeLogs[(newest - (kept - 1 - place) + ring) % ring]!);
}

/**
 * Where the tree's next leaf will go, and the proof that the place is empty,
 * worked out from the one path the tree's account keeps: its newest leaf's.
 *
 * Climbing from the new place, the sibling at each level is an empty subtree
 * until the level where the new place is a right child. There the sibling is
 * the subtree that ends in the newest leaf, which is rebuilt from that leaf
 * and its proof. Above that level the two paths are the same path.
 */
export function nextLeaf(newest: ConcurrentMerkleTree["rightMostPath"]): { index: number; proof: string[] } {
  const depth = newest.proof.length;
  const index = Number(newest.index);
  if (index >= 2 ** depth) throw new Error("the tree is full");
  const empty: Uint8Array[] = [new Uint8Array(32)];
  for (let level = 0; level < depth; level++) empty.push(bubblegum.hash([empty[level]!, empty[level]!]));
  if (index === 0) return { index, proof: empty.slice(0, depth).map((node) => umi.publicKey(node)) };

  const last = index - 1;
  let node = bytes(newest.leaf);
  let joined = false;
  const proof: string[] = [];
  for (let level = 0; level < depth; level++) {
    const sibling = bytes(newest.proof[level]!);
    if (joined) proof.push(newest.proof[level]!);
    else if (((index >> level) & 1) === 1) {
      proof.push(umi.publicKey(node));
      joined = true;
    } else proof.push(umi.publicKey(empty[level]!));
    node = ((last >> level) & 1) === 0 ? bubblegum.hash([node, sibling]) : bubblegum.hash([sibling, node]);
  }
  return { index, proof };
}

export interface Prover {
  /** Whether the chain's own tree account vouches for this wallet holding this collectible. Throws when it cannot be read. */
  proved(owner: string, collectible: Collectible): Promise<boolean>;
}

/**
 * Checks a collectible against the tree's account read from the RPC. The asset
 * API supplies the proof and the leaf's other fields; the program, the tree,
 * the collection and the owner are this server's own.
 */
export function chainProver(context: Umi, drop: { program: Program; tree: string; collection: string }): Prover {
  // The two compression programs keep the same account; each library reads its own program's.
  const treeAccount = drop.program === "v1" ? splCompression.fetchMerkleTree : compression.fetchMerkleTree;
  return {
    async proved(owner, collectible) {
      const id = umi.publicKey(collectible.id);
      const [asset, proof, account] = await Promise.all([
        dasRpc(context).getAsset(id),
        dasRpc(context).getAssetProof(id),
        treeAccount(context, umi.publicKey(drop.tree)),
      ]);
      return proves(context, { ...drop, owner }, evidenceFrom(asset, proof), rememberedBy(account.tree));
    },
  };
}
