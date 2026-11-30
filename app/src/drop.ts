import { setTimeout as delay } from "node:timers/promises";

import type { AddressList } from "./addresses.js";
import type { Log } from "./runlog.js";

/** A signed transaction that has not been sent. Its signature is its identity on the chain. */
export interface Prepared {
  signature: string;
  lastValidBlockHeight: number;
  send(): Promise<void>;
}

/**
 * What the chain says about a signature, counting only finalized results:
 * `pending` is seen but not finalized, `unknown` is not found at all.
 */
export type Status = { state: "finalized" } | { state: "failed"; error: string } | { state: "pending" } | { state: "unknown" };

export interface Chain {
  /** Build and sign one transaction that mints to each owner. Sends nothing. */
  prepare(owners: readonly string[]): Promise<Prepared>;
  statuses(signatures: readonly string[]): Promise<Status[]>;
  finalizedBlockHeight(): Promise<number>;
  payerLamports(): Promise<bigint>;
}

export class DropError extends Error {
  constructor(
    readonly code: "LIST_CHANGED" | "CAP_EXCEEDED" | "TOO_MANY_ATTEMPTS" | "RPC_UNAVAILABLE",
    message: string,
  ) {
    super(message);
    this.name = "DropError";
  }
}

export interface DropOptions {
  /** Mints per transaction. Fixed for the life of a run log. */
  batchSize: number;
  /** Transactions signed and sent together before waiting for them to finalize. */
  window: number;
  /** The payer's balance before anything was spent on this drop, setup included. */
  startLamports: bigint;
  capLamports: bigint;
  /** Stop cleanly after this many transactions finalize in this invocation. */
  maxBatches?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  print?: (line: string) => void;
}

export interface DropResult {
  complete: boolean;
  minted: number;
  total: number;
  finalizedTransactions: number;
  failedTransactions: number;
  expiredTransactions: number;
}

/** Fee of a transaction with one signature and no priority fee, in lamports. */
export const FEE_PER_TRANSACTION = 5_000n;
/**
 * What the Bubblegum program charges the payer for each V2 mint, in lamports
 * (Metaplex's published protocol fee, 0.00009 SOL, and what a local validator
 * running devnet's program took on 26 November 2026). Used only to look ahead
 * at the spend cap; the cost report reads the real figure from the chain.
 */
export const PROTOCOL_FEE_PER_MINT = 90_000n;
/** A batch that fails or expires this many times stops the run. */
export const MAX_ATTEMPTS = 5;
/**
 * Blocks to wait past a transaction's last valid block before deciding it can
 * never land: room for an RPC node whose signature index trails its block height.
 */
export const EXPIRY_MARGIN_BLOCKS = 32;
/** Polling rounds in a row that may fail on RPC errors before the run stops. */
export const MAX_RPC_ERRORS = 20;

export function explorerLink(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

/**
 * Wait for one signature to be decided. Never resends. A read that fails
 * decides nothing: only a finalized result, or an expiry confirmed by the
 * chain's own block height, ends the wait.
 */
export async function settle(
  chain: Chain,
  open: Map<number, { signature: string; lastValidBlockHeight: number }>,
  onDecided: (batch: number, signature: string, status: Status | { state: "expired" }) => void,
  options: Pick<DropOptions, "pollMs" | "sleep">,
): Promise<void> {
  const sleep = options.sleep ?? delay;
  let errors = 0;
  while (open.size > 0) {
    let height: number;
    let statuses: Status[];
    const batches = [...open.keys()];
    try {
      // Height first, then statuses: a transaction valid up to a block that
      // was already finalized before the lookup has either landed or never will.
      height = await chain.finalizedBlockHeight();
      statuses = await chain.statuses(batches.map((batch) => open.get(batch)!.signature));
      errors = 0;
    } catch (error) {
      if (++errors >= MAX_RPC_ERRORS) {
        throw new DropError(
          "RPC_UNAVAILABLE",
          `the RPC failed ${errors} times in a row while waiting; nothing was resent, run again to resume (${String(error)})`,
        );
      }
      await sleep(options.pollMs ?? 2_000);
      continue;
    }
    batches.forEach((batch, index) => {
      const { signature, lastValidBlockHeight } = open.get(batch)!;
      const status = statuses[index]!;
      if (status.state === "finalized" || status.state === "failed") {
        open.delete(batch);
        onDecided(batch, signature, status);
      } else if (status.state === "unknown" && height > lastValidBlockHeight + EXPIRY_MARGIN_BLOCKS) {
        open.delete(batch);
        onDecided(batch, signature, { state: "expired" });
      }
    });
    if (open.size > 0) await sleep(options.pollMs ?? 2_000);
  }
}

/**
 * Mint one collectible to every valid address in the list, exactly once.
 *
 * The rule that makes a restart safe: a transaction's signature is written to
 * the log before it is sent, and a batch is only ever signed again after the
 * chain has shown its previous transaction failed or can no longer land.
 */
export async function runDrop(list: AddressList, log: Log, chain: Chain, options: DropOptions): Promise<DropResult> {
  const print = options.print ?? (() => {});
  const total = list.valid.length;
  const batchCount = Math.ceil(total / options.batchSize);
  const ownersOf = (batch: number) => list.valid.slice(batch * options.batchSize, (batch + 1) * options.batchSize);

  const done = new Set<number>();
  const open = new Map<number, { signature: string; lastValidBlockHeight: number }>();
  const attempts = new Map<number, number>();
  let failedTransactions = 0;
  let expiredTransactions = 0;
  let started = false;
  for (const entry of log.read()) {
    if (entry.t === "start") {
      started = true;
      if (entry.listSha256 !== list.sha256 || entry.batchSize !== options.batchSize) {
        throw new DropError(
          "LIST_CHANGED",
          "this run log was made for a different address list or batch size; use the original list, or a new state folder for a new drop",
        );
      }
    } else if (entry.t === "signed") {
      open.set(entry.batch, { signature: entry.signature, lastValidBlockHeight: entry.lastValidBlockHeight });
    } else {
      open.delete(entry.batch);
      if (entry.t === "finalized") done.add(entry.batch);
      else {
        attempts.set(entry.batch, (attempts.get(entry.batch) ?? 0) + 1);
        if (entry.t === "failed") failedTransactions++;
        else expiredTransactions++;
      }
    }
  }
  if (!started) log.append({ t: "start", listSha256: list.sha256, batchSize: options.batchSize, total });

  let finalizedNow = 0;
  const onDecided = (batch: number, signature: string, status: Status | { state: "expired" }) => {
    if (status.state === "finalized") {
      log.append({ t: "finalized", batch, signature });
      done.add(batch);
      finalizedNow++;
      return;
    }
    if (status.state === "failed") {
      log.append({ t: "failed", batch, signature, error: status.error });
      failedTransactions++;
      print(`batch ${batch} failed on chain, nothing minted, will retry: ${status.error}`);
    } else {
      log.append({ t: "expired", batch, signature });
      expiredTransactions++;
      print(`batch ${batch} never landed and has expired, will retry`);
    }
    const count = (attempts.get(batch) ?? 0) + 1;
    attempts.set(batch, count);
    if (count >= MAX_ATTEMPTS) {
      throw new DropError("TOO_MANY_ATTEMPTS", `batch ${batch} did not mint in ${count} attempts; stopping`);
    }
  };

  if (open.size > 0) print(`resuming: ${open.size} transaction(s) from the last run are checked by signature, not resent`);
  await settle(chain, open, onDecided, options);

  const result = (): DropResult => ({
    complete: done.size === batchCount,
    minted: [...done].reduce((sum, batch) => sum + ownersOf(batch).length, 0),
    total,
    finalizedTransactions: done.size,
    failedTransactions,
    expiredTransactions,
  });

  for (;;) {
    const room = options.maxBatches === undefined ? options.window : options.maxBatches - finalizedNow;
    const next: number[] = [];
    for (let batch = 0; batch < batchCount && next.length < Math.min(options.window, room); batch++) {
      if (!done.has(batch)) next.push(batch);
    }
    if (next.length === 0) return result();

    const spent = options.startLamports - (await chain.payerLamports());
    const mints = next.reduce((sum, batch) => sum + ownersOf(batch).length, 0);
    const worstCase = spent + FEE_PER_TRANSACTION * BigInt(next.length) + PROTOCOL_FEE_PER_MINT * BigInt(mints);
    if (worstCase > options.capLamports) {
      throw new DropError(
        "CAP_EXCEEDED",
        `spent ${spent} lamports; the next ${next.length} transaction(s) could pass the cap of ${options.capLamports}; nothing more was sent`,
      );
    }

    const sends: Promise<void>[] = [];
    for (const batch of next) {
      const prepared = await chain.prepare(ownersOf(batch));
      log.append({
        t: "signed",
        batch,
        signature: prepared.signature,
        lastValidBlockHeight: prepared.lastValidBlockHeight,
      });
      open.set(batch, prepared);
      print(`batch ${batch} (${ownersOf(batch).length} mints) ${explorerLink(prepared.signature)}`);
      // A send that throws decides nothing: the transaction may still have
      // reached a validator. Only its status on the chain is trusted.
      sends.push(prepared.send().catch((error) => print(`batch ${batch} send reported: ${String(error)}`)));
    }
    await Promise.all(sends);
    await settle(chain, open, onDecided, options);
    print(`${result().minted} of ${total} minted`);
  }
}
