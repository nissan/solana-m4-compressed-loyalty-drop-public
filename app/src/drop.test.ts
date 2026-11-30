import { describe, expect, test } from "vitest";

import { generateTestAddresses, parseAddressList } from "./addresses.js";
import type { Chain, DropOptions, Prepared, Status } from "./drop.js";
import {
  DropError,
  EXPIRY_MARGIN_BLOCKS,
  FEE_PER_TRANSACTION,
  MAX_ATTEMPTS,
  MAX_RPC_ERRORS,
  PROTOCOL_FEE_PER_MINT,
  runDrop,
} from "./drop.js";
import type { Entry, Log } from "./runlog.js";
import { MemoryLog } from "./runlog.js";

type Fate = "land" | "lost" | "throw-but-land" | "throw-and-lost" | "fail-on-chain";

/** A chain in memory: it counts every collectible each wallet receives. */
class FakeChain implements Chain {
  height = 1_000;
  balance = 1_000_000_000n;
  prepared = 0;
  statusFailures = 0;
  readonly received = new Map<string, number>();
  readonly results = new Map<string, Status>();
  fate: (transaction: number) => Fate = () => "land";

  async prepare(owners: readonly string[]): Promise<Prepared> {
    const number = ++this.prepared;
    const signature = `signature-${number}`;
    return {
      signature,
      lastValidBlockHeight: this.height + 150,
      send: async () => {
        const fate = this.fate(number);
        if (fate === "land" || fate === "throw-but-land") {
          for (const owner of owners) this.received.set(owner, (this.received.get(owner) ?? 0) + 1);
          this.results.set(signature, { state: "finalized" });
          this.balance -= FEE_PER_TRANSACTION + PROTOCOL_FEE_PER_MINT * BigInt(owners.length);
        } else if (fate === "fail-on-chain") {
          this.results.set(signature, { state: "failed", error: "custom program error" });
          this.balance -= FEE_PER_TRANSACTION;
        }
        if (fate.startsWith("throw")) throw new Error("429 Too Many Requests");
      },
    };
  }

  async statuses(signatures: readonly string[]): Promise<Status[]> {
    if (this.statusFailures > 0) {
      this.statusFailures--;
      throw new Error("fetch failed");
    }
    return signatures.map((signature) => this.results.get(signature) ?? { state: "unknown" });
  }

  async finalizedBlockHeight(): Promise<number> {
    return this.height;
  }

  async payerLamports(): Promise<bigint> {
    return this.balance;
  }
}

function options(chain: FakeChain, extra: Partial<DropOptions> = {}): DropOptions {
  return {
    batchSize: 4,
    window: 16,
    startLamports: 1_000_000_000n,
    capLamports: 1_000_000_000n,
    // Waiting is what moves the fake chain forward.
    sleep: async () => {
      chain.height += 50;
    },
    ...extra,
  };
}

function expectEachMintedOnce(chain: FakeChain, addresses: readonly string[]) {
  expect(chain.received.size).toBe(addresses.length);
  for (const address of addresses) expect(chain.received.get(address), address).toBe(1);
}

const list20 = parseAddressList(generateTestAddresses(20, "twenty").join("\n"));

describe("M4-002-S1: the drop runs to completion", () => {
  test("10,000 addresses each receive exactly one collectible, four to a transaction", async () => {
    const list = parseAddressList(generateTestAddresses(10_000, "ten-thousand").join("\n"));
    const chain = new FakeChain();
    const result = await runDrop(list, new MemoryLog(), chain, options(chain));
    expect(result).toEqual({
      complete: true,
      minted: 10_000,
      total: 10_000,
      finalizedTransactions: 2_500,
      failedTransactions: 0,
      expiredTransactions: 0,
    });
    expectEachMintedOnce(chain, list.valid);
    expect(1_000_000_000n - chain.balance).toBe(2_500n * FEE_PER_TRANSACTION + 10_000n * PROTOCOL_FEE_PER_MINT);
  });
});

describe("M4-002-S3: a run that is interrupted and started again", () => {
  test("killed at any write to the log, the next run mints no address twice and misses none", async () => {
    // 20 addresses in batches of 4, windows of 2: start + 5 x (signed, finalized) = 11 writes.
    for (let killAt = 1; killAt <= 11; killAt++) {
      const chain = new FakeChain();
      const log = new MemoryLog();
      let writes = 0;
      const dying: Log = {
        read: () => log.read(),
        append(entry: Entry) {
          if (++writes === killAt) throw new Error("killed");
          log.append(entry);
        },
      };
      await expect(runDrop(list20, dying, chain, options(chain, { window: 2 }))).rejects.toThrow("killed");
      const result = await runDrop(list20, log, chain, options(chain, { window: 2 }));
      expect(result.complete, `killed at write ${killAt}`).toBe(true);
      expectEachMintedOnce(chain, list20.valid);
    }
  });

  test("killed after a signature was logged but before it was sent, the batch is minted once, after the old transaction expires", async () => {
    for (let killAt = 1; killAt <= 5; killAt++) {
      const chain = new FakeChain();
      const log = new MemoryLog();
      let lines = 0;
      const dying = options(chain, {
        window: 2,
        print: (line) => {
          if (line.startsWith("batch ") && line.includes("explorer") && ++lines === killAt) throw new Error("killed");
        },
      });
      await expect(runDrop(list20, log, chain, dying)).rejects.toThrow("killed");
      const result = await runDrop(list20, log, chain, options(chain, { window: 2 }));
      expect(result.complete).toBe(true);
      expect(result.expiredTransactions).toBeGreaterThanOrEqual(1);
      expectEachMintedOnce(chain, list20.valid);
    }
  });

  test("invalid and repeated addresses are listed as skipped and the rest are minted", async () => {
    const good = generateTestAddresses(6, "six");
    const list = parseAddressList([good[0], "not-an-address", ...good.slice(1), good[2], "", "0x1234"].join("\n"));
    expect(list.skipped).toEqual([
      { line: 2, text: "not-an-address", reason: "invalid" },
      { line: 8, text: good[2], reason: "duplicate" },
      { line: 10, text: "0x1234", reason: "invalid" },
    ]);
    const chain = new FakeChain();
    const result = await runDrop(list, new MemoryLog(), chain, options(chain));
    expect(result.minted).toBe(6);
    expectEachMintedOnce(chain, good);
  });

  test("a stop at --max-batches is clean and the next run finishes the rest", async () => {
    const chain = new FakeChain();
    const log = new MemoryLog();
    const first = await runDrop(list20, log, chain, options(chain, { maxBatches: 3 }));
    expect(first).toMatchObject({ complete: false, minted: 12, finalizedTransactions: 3 });
    const second = await runDrop(list20, log, chain, options(chain));
    expect(second).toMatchObject({ complete: true, minted: 20 });
    expectEachMintedOnce(chain, list20.valid);
  });

  test("a different address list is refused before anything is signed", async () => {
    const chain = new FakeChain();
    const log = new MemoryLog();
    await runDrop(list20, log, chain, options(chain, { maxBatches: 1 }));
    const before = chain.prepared;
    const other = parseAddressList(generateTestAddresses(20, "another").join("\n"));
    await expect(runDrop(other, log, chain, options(chain))).rejects.toMatchObject({ code: "LIST_CHANGED" });
    await expect(runDrop(list20, log, chain, options(chain, { batchSize: 2 }))).rejects.toMatchObject({
      code: "LIST_CHANGED",
    });
    expect(chain.prepared).toBe(before);
  });
});

describe("when the RPC or the chain misbehaves", () => {
  test("a send that reports an error but landed is not sent again", async () => {
    const chain = new FakeChain();
    chain.fate = (transaction) => (transaction === 2 ? "throw-but-land" : "land");
    const result = await runDrop(list20, new MemoryLog(), chain, options(chain));
    expect(result).toMatchObject({ complete: true, finalizedTransactions: 5, expiredTransactions: 0 });
    expect(chain.prepared).toBe(5);
    expectEachMintedOnce(chain, list20.valid);
  });

  test("a transaction that never lands is signed again only after it can no longer land", async () => {
    const chain = new FakeChain();
    chain.fate = (transaction) => (transaction === 1 ? "throw-and-lost" : "land");
    const heightsAtPrepare: number[] = [];
    const prepare = chain.prepare.bind(chain);
    chain.prepare = async (owners) => {
      heightsAtPrepare.push(chain.height);
      return prepare(owners);
    };
    const result = await runDrop(list20, new MemoryLog(), chain, options(chain, { window: 1 }));
    expect(result).toMatchObject({ complete: true, expiredTransactions: 1 });
    // The first transaction was valid up to block 1,150.
    expect(heightsAtPrepare[1]).toBeGreaterThan(1_150 + EXPIRY_MARGIN_BLOCKS);
    expectEachMintedOnce(chain, list20.valid);
  });

  test("a transaction that fails on chain mints nothing and its batch is retried", async () => {
    const chain = new FakeChain();
    chain.fate = (transaction) => (transaction === 3 ? "fail-on-chain" : "land");
    const result = await runDrop(list20, new MemoryLog(), chain, options(chain));
    expect(result).toMatchObject({ complete: true, failedTransactions: 1, finalizedTransactions: 5 });
    expectEachMintedOnce(chain, list20.valid);
  });

  test("a transaction that is seen but slow to finalize is waited for and never signed again", async () => {
    const chain = new FakeChain();
    const statuses = chain.statuses.bind(chain);
    // The first transaction stays "seen, not finalized" long after its last valid block.
    chain.statuses = async (signatures) =>
      (await statuses(signatures)).map((status, index): Status =>
        signatures[index] === "signature-1" && chain.height < 1_150 + EXPIRY_MARGIN_BLOCKS + 500
          ? { state: "pending" }
          : status,
      );
    const result = await runDrop(list20, new MemoryLog(), chain, options(chain, { window: 1 }));
    expect(result).toMatchObject({ complete: true, expiredTransactions: 0 });
    expect(chain.prepared).toBe(5);
    expectEachMintedOnce(chain, list20.valid);
  });

  test("a batch that keeps failing stops the run", async () => {
    const chain = new FakeChain();
    chain.fate = () => "fail-on-chain";
    await expect(runDrop(list20, new MemoryLog(), chain, options(chain, { window: 1 }))).rejects.toMatchObject({
      code: "TOO_MANY_ATTEMPTS",
    });
    expect(chain.prepared).toBe(MAX_ATTEMPTS);
    expect(chain.received.size).toBe(0);
  });

  test("status reads that fail decide nothing, and the run carries on when they recover", async () => {
    const chain = new FakeChain();
    chain.statusFailures = MAX_RPC_ERRORS - 1;
    const result = await runDrop(list20, new MemoryLog(), chain, options(chain));
    expect(result).toMatchObject({ complete: true, expiredTransactions: 0 });
    expect(chain.prepared).toBe(5);
    expectEachMintedOnce(chain, list20.valid);
  });

  test("an RPC that stays down stops the run without resending, and a later run reconciles by signature", async () => {
    const chain = new FakeChain();
    const log = new MemoryLog();
    chain.statusFailures = MAX_RPC_ERRORS;
    await expect(runDrop(list20, log, chain, options(chain))).rejects.toMatchObject({ code: "RPC_UNAVAILABLE" });
    expect(chain.prepared).toBe(5);
    const result = await runDrop(list20, log, chain, options(chain));
    expect(result.complete).toBe(true);
    expect(chain.prepared).toBe(5);
    expectEachMintedOnce(chain, list20.valid);
  });

  test("the spend cap stops the run before the transaction that could pass it", async () => {
    const chain = new FakeChain();
    const cap = 3n * (FEE_PER_TRANSACTION + 4n * PROTOCOL_FEE_PER_MINT);
    const error = await runDrop(list20, new MemoryLog(), chain, options(chain, { window: 1, capLamports: cap })).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(DropError);
    expect(error).toMatchObject({ code: "CAP_EXCEEDED" });
    expect(chain.prepared).toBe(3);
    expect(1_000_000_000n - chain.balance).toBe(cap);
  });
});
