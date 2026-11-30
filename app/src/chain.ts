import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import type { Signer, TransactionBuilder, Umi } from "@metaplex-foundation/umi";

import type { Chain, Prepared, Status } from "./drop.js";
import { MAX_ATTEMPTS, explorerLink, settle } from "./drop.js";
import type { Program } from "./index.js";
import { DEVNET_GENESIS_HASH } from "./index.js";
import { bubblegum, compression, core, das, tokenMetadata, umi, umiDefaults } from "./metaplex.js";
import { nextLeaf } from "./proof.js";
import type { CostInputs, Paid } from "./report.js";
import type { Entry } from "./runlog.js";

export const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** Tree shapes the compression program accepts, smallest first. None has a canopy (D-10). */
const TREES = [
  { maxDepth: 3, maxBufferSize: 8 },
  { maxDepth: 5, maxBufferSize: 8 },
  ...[14, 15, 16, 17, 18, 19, 20].map((maxDepth) => ({ maxDepth, maxBufferSize: 64 })),
];

/** The cheapest tree with a leaf for every address: depth 14 (16,384 leaves) for 10,000. */
export function treeFor(leaves: number): { maxDepth: number; maxBufferSize: number; canopyDepth: 0 } {
  const shape = TREES.find((tree) => 2 ** tree.maxDepth >= leaves);
  if (!shape) throw new Error(`${leaves} addresses do not fit one tree; the largest holds ${2 ** 20}`);
  return { ...shape, canopyDepth: 0 };
}

/** A drop made before v1 was built says nothing about its program, and is V2. */
export function programOf(state: Pick<State, "program">): Program {
  return state.program ?? "v2";
}

export interface Step {
  address: string;
  signature: string;
  lastValidBlockHeight: number;
  done: boolean;
}

/** Saved beside the run log. Holds addresses and signatures, never a key. */
export interface State {
  genesisHash: string;
  payer: string;
  /** Lamports, as a string: JSON has no big integers. */
  startLamports: string;
  name: string;
  uri: string;
  /** Absent in a state file written before v1 was built: that drop is V2. */
  program?: Program;
  /**
   * V2 only. The collection carries the freeze and burn powers, and every card
   * is made non-transferable in the transaction that mints it.
   */
  soulbound?: boolean;
  /** On v1 this is the mint of the collection's Token Metadata NFT; on V2, the Core collection. */
  collection?: Step;
  tree?: Step;
}

/** Removes the RPC address and anything in it that could be a key from text about to be shown. */
export function redactor(rpcUrl: string): (text: string) => string {
  const url = new URL(rpcUrl);
  const secrets = [rpcUrl, url.host, ...url.searchParams.values(), ...url.pathname.split("/")].filter(
    (part) => part.length >= 8,
  );
  return (text) => secrets.reduce((shown, secret) => shown.replaceAll(secret, "[redacted]"), text);
}

/**
 * Signing is refused anywhere but devnet. A validator on this machine is
 * allowed only when asked for by name, and never if it carries mainnet's genesis.
 */
export function assertSafeCluster(genesisHash: string, rpcUrl: string, allowLocal: boolean): void {
  if (genesisHash === DEVNET_GENESIS_HASH) return;
  const host = new URL(rpcUrl).hostname;
  const local = host === "127.0.0.1" || host === "localhost";
  if (allowLocal && local && genesisHash !== MAINNET_GENESIS_HASH) return;
  throw new Error(`refusing to sign: this RPC's genesis hash is ${genesisHash}, not devnet's`);
}

/** `keypairPath` is read and never printed. Without it nothing can be signed. */
export function connect(rpcUrl: string, payer: { keypairPath: string } | { address: string }): Umi {
  const context = umiDefaults
    .createUmi(rpcUrl, { commitment: "confirmed" })
    .use(bubblegum.mplBubblegum())
    .use(core.mplCore())
    .use(tokenMetadata.mplTokenMetadata())
    .use(das.dasApi());
  if ("keypairPath" in payer) {
    const secret = Uint8Array.from(JSON.parse(readFileSync(payer.keypairPath, "utf8")) as number[]);
    context.use(umi.keypairIdentity(context.eddsa.createKeypairFromSecretKey(secret)));
  } else {
    context.use(umi.signerIdentity(umi.createNoopSigner(umi.publicKey(payer.address))));
  }
  return context;
}

async function prepare(context: Umi, builder: TransactionBuilder): Promise<Prepared> {
  const blockhash = await context.rpc.getLatestBlockhash({ commitment: "confirmed" });
  const transaction = await builder.setBlockhash(blockhash).buildAndSign(context);
  const [signature] = umi.base58.deserialize(transaction.signatures[0]!);
  return {
    signature,
    lastValidBlockHeight: blockhash.lastValidBlockHeight,
    async send() {
      await context.rpc.sendTransaction(transaction, { preflightCommitment: "confirmed" });
    },
  };
}

export interface Minting {
  tree: string;
  collection: string;
  name: string;
  uri: string;
  program: Program;
  /** V2 only: each card is minted and made non-transferable in one transaction. */
  soulbound: boolean;
}

const metadataOf = (minting: Minting) => ({ name: minting.name, uri: minting.uri, sellerFeeBasisPoints: 0, creators: [] });

/**
 * The instruction that mints one collectible to `owner`, in the drop's own
 * version of the program. `treeAuthority` signs as the tree's creator; left
 * out, the payer does.
 */
export function mintTo(context: Umi, minting: Minting, owner: string, treeAuthority?: Signer): TransactionBuilder {
  const collection = umi.publicKey(minting.collection);
  const accounts = {
    merkleTree: umi.publicKey(minting.tree),
    leafOwner: umi.publicKey(owner),
    ...(treeAuthority ? { treeCreatorOrDelegate: treeAuthority } : {}),
  };
  if (minting.program === "v1") {
    // The program itself marks the collection verified while it mints.
    return bubblegum.mintToCollectionV1(context, {
      ...accounts,
      collectionMint: collection,
      metadata: { ...metadataOf(minting), collection: { key: collection, verified: false } },
    });
  }
  return bubblegum.mintV2(context, {
    ...accounts,
    coreCollection: collection,
    metadata: { ...metadataOf(minting), collection: umi.some(collection) },
  });
}

/** Where a tree's next leaf will go, with the root and the proof that show the place is empty now. */
export interface EmptyLeaf {
  root: Uint8Array;
  index: number;
  proof: string[];
}

/**
 * A card that is soulbound from its first moment: one transaction that mints
 * it and then marks that leaf non-transferable, signed by the collection's
 * authority. A transaction happens whole or not at all, so if the mark fails
 * the mint is undone with it, and no card of the drop is ever transferable.
 *
 * The mark has to name the leaf and prove its place in the tree. The leaf does
 * not exist until the first instruction has run, so the proof is of the empty
 * place it will take: the tree keeps a record of its recent changes and accepts
 * a proof made just before them.
 */
export function soulboundMint(context: Umi, minting: Minting, owner: string, place: EmptyLeaf): TransactionBuilder {
  const collection = umi.publicKey(minting.collection);
  const builder = mintTo(context, minting, owner).add(
    bubblegum.setNonTransferableV2(context, {
      merkleTree: umi.publicKey(minting.tree),
      coreCollection: collection,
      leafOwner: umi.publicKey(owner),
      root: place.root,
      dataHash: bubblegum.hashMetadataDataV2({ ...metadataOf(minting), collection: umi.some(collection) }),
      creatorHash: bubblegum.hashMetadataCreators([]),
      flags: 0,
      nonce: place.index,
      index: place.index,
      proof: place.proof.map((node) => umi.publicKey(node)),
    }),
  );
  if (!builder.fitsInOneTransaction(context)) {
    throw new Error("a mint and its soulbound mark do not fit one transaction with this name and metadata address");
  }
  return builder;
}

/** The tree's next empty place, read from the tree's own account: no indexer is asked. */
export async function emptyLeaf(context: Umi, tree: string): Promise<EmptyLeaf> {
  const account = await compression.fetchMerkleTree(context, umi.publicKey(tree));
  const newest = account.tree.changeLogs[Number(account.tree.activeIndex)]!;
  return { root: umi.publicKeyBytes(newest.root), ...nextLeaf(account.tree.rightMostPath) };
}

/**
 * One transaction that mints to each owner. Every mint carries the name and
 * the metadata address, so a long address leaves room for fewer mints; a batch
 * that cannot fit is refused here, before anything is signed.
 */
export function batchOf(context: Umi, minting: Minting, owners: readonly string[]): TransactionBuilder {
  let builder = umi.transactionBuilder();
  for (const owner of owners) builder = builder.add(mintTo(context, minting, owner));
  if (!builder.fitsInOneTransaction(context)) {
    throw new Error(
      `${owners.length} mints with this name and metadata address do not fit one transaction; use a smaller --batch`,
    );
  }
  return builder;
}

/** Reads work without `minting`; `prepare` needs it. */
export function umiChain(context: Umi, minting?: Minting): Chain {
  return {
    async prepare(owners) {
      if (!minting) throw new Error("no tree and collection to mint into");
      if (!minting.soulbound) return prepare(context, batchOf(context, minting, owners));
      // Each card's proof is of the place straight after the card before it, so they go one at a time, in order.
      if (owners.length !== 1) throw new Error("a soulbound drop mints one card to a transaction");
      return prepare(context, soulboundMint(context, minting, owners[0]!, await emptyLeaf(context, minting.tree)));
    },
    async statuses(signatures) {
      const found = await context.rpc.getSignatureStatuses(
        signatures.map((signature) => umi.base58.serialize(signature)),
        { searchTransactionHistory: true },
      );
      return found.map((status): Status => {
        if (status === null) return { state: "unknown" };
        if (status.commitment !== "finalized") return { state: "pending" };
        if (status.error === null) return { state: "finalized" };
        return {
          state: "failed",
          error: JSON.stringify(status.error, (_key, value: unknown) =>
            typeof value === "bigint" ? value.toString() : value,
          ),
        };
      });
    },
    finalizedBlockHeight: () => context.rpc.call<number>("getBlockHeight", [{ commitment: "finalized" }]),
    async payerLamports() {
      return (await context.rpc.getBalance(context.payer.publicKey, { commitment: "confirmed" })).basisPoints;
    },
  };
}

/**
 * Create the collection and the tree, each at most once. A step's address and
 * signature are saved before its transaction is sent, so a restart checks the
 * old transaction by signature instead of creating a second account.
 */
export async function setUp(
  context: Umi,
  state: State,
  save: (state: State) => void,
  print: (line: string) => void,
  leaves: number,
): Promise<void> {
  const chain = umiChain(context);
  const step = async (
    key: "collection" | "tree",
    build: (signer: Signer) => TransactionBuilder | Promise<TransactionBuilder>,
  ) => {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let current = state[key];
      if (current?.done) return;
      if (!current) {
        const signer = umi.generateSigner(context);
        const prepared = await prepare(context, await build(signer));
        current = {
          address: signer.publicKey,
          signature: prepared.signature,
          lastValidBlockHeight: prepared.lastValidBlockHeight,
          done: false,
        };
        state[key] = current;
        save(state);
        print(`create ${key} ${current.address} ${explorerLink(current.signature)}`);
        await prepared.send().catch((error) => print(`create ${key} send reported: ${String(error)}`));
      } else {
        print(`create ${key}: checking the earlier transaction by signature, not resending`);
      }
      let finalized = false;
      await settle(
        chain,
        new Map([[0, current]]),
        (_batch, _signature, status) => {
          finalized = status.state === "finalized";
          if (status.state === "failed") print(`create ${key} failed on chain: ${status.error}`);
        },
        {},
      );
      if (finalized) {
        current.done = true;
        save(state);
        return;
      }
      delete state[key];
      save(state);
    }
    throw new Error(`could not create the ${key} in ${MAX_ATTEMPTS} attempts`);
  };

  if (programOf(state) === "v1") {
    await step("collection", (signer) =>
      tokenMetadata.createNft(context, {
        mint: signer,
        name: state.name,
        uri: state.uri,
        sellerFeeBasisPoints: umi.percentAmount(0),
        isCollection: true,
      }),
    );
    await step("tree", (signer) =>
      bubblegum.createTree(context, { merkleTree: signer, ...treeFor(leaves), public: false }),
    );
    return;
  }
  await step("collection", (signer) =>
    core.createCollection(context, {
      collection: signer,
      name: state.name,
      uri: state.uri,
      plugins: state.soulbound
        ? [
            { type: "BubblegumV2" },
            // Without the freeze power on the collection the program will not mark a card non-transferable.
            { type: "PermanentFreezeDelegate", frozen: false, authority: { type: "UpdateAuthority" } },
            // The burn power is what lets the drop's key revoke a card its holder still has.
            { type: "PermanentBurnDelegate", authority: { type: "UpdateAuthority" } },
          ]
        : [{ type: "BubblegumV2" }],
    }),
  );
  await step("tree", (signer) =>
    bubblegum.createTreeV2(context, { merkleTree: signer, ...treeFor(leaves), public: false }),
  );
}

/**
 * Whether the drop's key can burn a card its holder still has: read from the
 * collection's own account. Bubblegum v1 has no such power to give.
 */
export async function brandCanRevoke(context: Umi, drop: { program: Program; collection: string }): Promise<boolean> {
  if (drop.program === "v1") return false;
  return (await core.fetchCollection(context, drop.collection)).permanentBurnDelegate !== undefined;
}

export async function mintedInTree(context: Umi, tree: string): Promise<number> {
  const config = await bubblegum.fetchTreeConfigFromSeeds(context, { merkleTree: umi.publicKey(tree) });
  return Number(config.numMinted);
}

/** Everything the cost report states, read from the chain and the run log. */
export async function readCosts(context: Umi, state: State, entries: readonly Entry[]): Promise<CostInputs> {
  const start = entries.find((entry) => entry.t === "start");
  if (!state.tree?.done || !state.collection?.done || !start) throw new Error("the drop has not started minting yet");
  const paid = async (signature: string, mints: number): Promise<Paid> => {
    // A node can report a signature finalized a moment before it serves the transaction.
    let transaction = null;
    for (let attempt = 0; attempt < 10 && !transaction; attempt++) {
      if (attempt > 0) await delay(1_000);
      transaction = await context.rpc.getTransaction(umi.base58.serialize(signature), { commitment: "finalized" });
    }
    if (!transaction) throw new Error(`transaction ${signature} could not be read back`);
    const { fee, preBalances, postBalances } = transaction.meta;
    // The fee payer is always a transaction's first account.
    return {
      feeLamports: fee.basisPoints,
      paidLamports: preBalances[0]!.basisPoints - postBalances[0]!.basisPoints,
      mints,
    };
  };
  const finalized = entries.filter((entry) => entry.t === "finalized");
  const every = Math.max(1, Math.floor(finalized.length / 5));
  const sample = finalized.filter((_entry, index) => index % every === 0).slice(0, 5);
  return {
    minted: await mintedInTree(context, state.tree.address),
    setup: [await paid(state.collection.signature, 0), await paid(state.tree.signature, 0)],
    mintTransactions: finalized.length,
    failedTransactions: entries.filter((entry) => entry.t === "failed").length,
    samples: await Promise.all(
      sample.map((entry) =>
        paid(entry.signature, Math.min(start.batchSize, start.total - entry.batch * start.batchSize)),
      ),
    ),
    startLamports: BigInt(state.startLamports),
    endLamports: (await context.rpc.getBalance(umi.publicKey(state.payer), { commitment: "finalized" })).basisPoints,
  };
}
