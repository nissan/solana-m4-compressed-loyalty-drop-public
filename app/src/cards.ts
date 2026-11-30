import type { Signer, TransactionBuilder, Umi } from "@metaplex-foundation/umi";

import { umiChain } from "./chain.js";
import type { Status } from "./drop.js";
import { settle } from "./drop.js";
import type { Program } from "./index.js";
import { bubblegum, umi } from "./metaplex.js";

/** A drop as the commands that change one collectible need it. */
export interface Drop {
  program: Program;
  tree: string;
  collection: string;
}

/** A program said no. The message is the program's own reason; nothing on the chain changed. */
export class Refused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "Refused";
  }
}

/** The reason a program gave for failing, read from the transaction's logs; null when the logs give none. */
export function refusal(logs: readonly string[]): string | null {
  for (const line of logs) {
    const named = /Error Code: (\w+)\. Error Number: \d+\. Error Message: (.+?)\.?$/.exec(line);
    if (named) return `${named[1]}: ${named[2]}`;
  }
  const tree = logs.find((line) => line.includes("Error using concurrent merkle tree"));
  return tree ? tree.replace(/^Program log: /, "") : null;
}

/** Logs are on the error the RPC client throws, or on what caused it. */
function logsOf(error: unknown): string[] {
  for (let at: unknown = error, depth = 0; at instanceof Object && depth < 5; depth++) {
    const { logs, cause } = at as { logs?: unknown; cause?: unknown };
    if (Array.isArray(logs)) return logs.filter((line): line is string => typeof line === "string");
    at = cause;
  }
  return [];
}

/**
 * What the asset API says is needed to change one leaf: its place, its hashes
 * and its proof. None of it is trusted by the program, which checks all of it
 * against the tree; a wrong answer makes the transaction fail, not succeed.
 */
async function leafOf(context: Umi, drop: Drop, asset: string) {
  const found = await bubblegum.getAssetWithProof(
    context as unknown as Parameters<typeof bubblegum.getAssetWithProof>[0],
    umi.publicKey(asset),
  );
  if (found.merkleTree !== drop.tree) throw new Error(`collectible ${asset} is not in this drop's tree`);
  return {
    owner: found.leafOwner,
    delegate: found.leafDelegate,
    leaf: {
      merkleTree: found.merkleTree,
      root: found.root,
      dataHash: found.dataHash,
      creatorHash: found.creatorHash,
      nonce: found.nonce,
      index: found.index,
      proof: found.proof,
    },
    v2: { assetDataHash: found.asset_data_hash ?? null, flags: found.flags ?? 0 },
  };
}

/** The transaction in which `holder` gives a collectible it holds to another wallet. */
export async function giving(context: Umi, drop: Drop, asset: string, holder: Signer, to: string): Promise<TransactionBuilder> {
  const { leaf, v2 } = await leafOf(context, drop, asset);
  const newLeafOwner = umi.publicKey(to);
  if (drop.program === "v1") return bubblegum.transfer(context, { ...leaf, leafOwner: holder, newLeafOwner });
  return bubblegum.transferV2(context, {
    ...leaf,
    ...v2,
    authority: holder,
    leafOwner: holder.publicKey,
    newLeafOwner,
    coreCollection: umi.publicKey(drop.collection),
  });
}

/**
 * The transaction in which the drop's own key, which does not hold the
 * collectible, burns it. Whether the program allows that is the program's
 * answer, not this function's: on v1 nobody but the holder may burn.
 */
export async function revoking(context: Umi, drop: Drop, asset: string): Promise<TransactionBuilder> {
  const { owner, delegate, leaf, v2 } = await leafOf(context, drop, asset);
  if (drop.program === "v1") return bubblegum.burn(context, { ...leaf, leafOwner: owner, leafDelegate: delegate });
  return bubblegum.burnV2(context, {
    ...leaf,
    ...v2,
    leafOwner: owner,
    leafDelegate: delegate,
    coreCollection: umi.publicKey(drop.collection),
  });
}

/**
 * Send one transaction and wait until it is final. Returns its signature; a
 * program's refusal is thrown as `Refused`.
 *
 * The wait polls the signature's status, as the drop does. Waiting through a
 * subscription leaves a websocket open, and the command never exits. As in the
 * drop, a send that throws without a program's reason decides nothing: the
 * transaction may still have reached a validator, so its status is asked for.
 */
export async function send(context: Umi, builder: TransactionBuilder): Promise<string> {
  const blockhash = await context.rpc.getLatestBlockhash({ commitment: "confirmed" });
  const transaction = await builder.setBlockhash(blockhash).buildAndSign(context);
  const [signature] = umi.base58.deserialize(transaction.signatures[0]!);
  let sendError: unknown = null;
  try {
    await context.rpc.sendTransaction(transaction, { preflightCommitment: "confirmed" });
  } catch (error) {
    const reason = refusal(logsOf(error));
    if (reason !== null) throw new Refused(reason);
    sendError = error;
  }
  let outcome: Status | { state: "expired" } = { state: "unknown" };
  await settle(
    umiChain(context),
    new Map([[0, { signature, lastValidBlockHeight: blockhash.lastValidBlockHeight }]]),
    (_batch, _signature, status) => {
      outcome = status;
    },
    {},
  );
  const decided = outcome as Status | { state: "expired" };
  if (decided.state === "finalized") return signature;
  if (decided.state === "failed") throw new Error(`transaction ${signature} failed on chain: ${decided.error}`);
  throw new Error(
    `transaction ${signature} never landed and can no longer land; nothing changed${sendError === null ? "" : ` (the send reported: ${String(sendError)})`}`,
  );
}
