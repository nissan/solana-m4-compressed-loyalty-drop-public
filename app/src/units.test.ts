import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import { generateTestAddresses, isAddress, parseAddressList } from "./addresses.js";
import {
  MAINNET_GENESIS_HASH,
  assertSafeCluster,
  connect,
  mintTo,
  programOf,
  redactor,
  soulboundMint,
  umiChain,
} from "./chain.js";
import { FEE_PER_TRANSACTION } from "./drop.js";
import { DEVNET_GENESIS_HASH } from "./index.js";
import { umi } from "./metaplex.js";
import { costReport, formatReport, parseSol, sol } from "./report.js";
import { FileLog } from "./runlog.js";

describe("addresses", () => {
  test("an address is 32 bytes of base58, nothing else", () => {
    expect(isAddress("11111111111111111111111111111111")).toBe(true);
    expect(isAddress("BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY")).toBe(true);
    expect(isAddress("")).toBe(false);
    expect(isAddress("1111111111111111111111111111111")).toBe(false);
    expect(isAddress("BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPU0")).toBe(false);
    expect(isAddress("0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae")).toBe(false);
  });

  test("test wallets are the same for the same seed, all different, all valid", () => {
    const first = generateTestAddresses(50, "seed");
    expect(generateTestAddresses(50, "seed")).toEqual(first);
    expect(generateTestAddresses(50, "other")).not.toEqual(first);
    expect(new Set(first).size).toBe(50);
    expect(first.every(isAddress)).toBe(true);
  });

  test("the list's fingerprint ignores comments and skipped lines but not order", () => {
    const [a, b] = generateTestAddresses(2, "pair") as [string, string];
    expect(parseAddressList(`# customers\n${a}\n\n${b}\nbad\n`).sha256).toBe(parseAddressList(`${a}\n${b}`).sha256);
    expect(parseAddressList(`${b}\n${a}`).sha256).not.toBe(parseAddressList(`${a}\n${b}`).sha256);
  });
});

describe("run log on disk", () => {
  test("a line cut short by a kill is dropped and earlier lines survive", () => {
    const path = join(mkdtempSync(join(tmpdir(), "m4-log-")), "run.jsonl");
    const log = new FileLog(path);
    expect(log.read()).toEqual([]);
    log.append({ t: "start", listSha256: "x", batchSize: 4, total: 8 });
    log.append({ t: "signed", batch: 0, signature: "s", lastValidBlockHeight: 9 });
    writeFileSync(path, '{"t":"signed","batch":1,"sig', { flag: "a" });
    expect(log.read()).toEqual([
      { t: "start", listSha256: "x", batchSize: 4, total: 8 },
      { t: "signed", batch: 0, signature: "s", lastValidBlockHeight: 9 },
    ]);
  });
});

describe("cost report", () => {
  // Devnet-sized figures: 10,000 mints, four to a transaction, one transaction failed along the way.
  const mint = { feeLamports: 5_000n, paidLamports: 365_000n, mints: 4 };
  const inputs = {
    minted: 10_000,
    setup: [
      { feeLamports: 10_000n, paidLamports: 1_510_000n, mints: 0 },
      { feeLamports: 10_000n, paidLamports: 163_763_280n, mints: 0 },
    ],
    mintTransactions: 2_500,
    failedTransactions: 1,
    samples: [mint, mint, { feeLamports: 5_000n, paidLamports: 185_000n, mints: 2 }],
    startLamports: 2_000_000_000n,
    endLamports: 2_000_000_000n - 1_077_778_280n,
  };

  test("rent, network fees and the protocol fee add up to the total, in SOL, and agree with the payer's balance", () => {
    const report = costReport(inputs);
    expect(report).toMatchObject({
      setupDepositsSol: "0.165253280",
      setupFeesSol: "0.000020000",
      mintFeesSol: "0.012505000",
      protocolFeePerMintSol: "0.000090000",
      protocolFeesSol: "0.900000000",
      totalSol: "1.077778280",
      perMintSol: "0.000107778",
      perExtraMintSol: "0.000091250",
      sampleProblem: "",
      matchesPayerBalance: true,
    });
    const text = formatReport(report);
    expect(text).toContain("Total cost: 1.077778280 SOL");
    expect(text).toContain("Cost per mint, everything included: 0.000107778 SOL");
    expect(text).toContain("Bubblegum protocol fee, 0.000090000 SOL per mint: 0.900000000 SOL");
    expect(text).not.toContain("WARNING");
  });

  test("a balance that moved for another reason is said out loud", () => {
    const moved = costReport({ ...inputs, endLamports: inputs.endLamports - 1n });
    expect(moved.matchesPayerBalance).toBe(false);
    expect(formatReport(moved)).toContain("NOT the total above");
  });

  test("samples that disagree, or are missing, make the report say it is not reliable", () => {
    const dearer = { feeLamports: 5_000n, paidLamports: 405_000n, mints: 4 };
    expect(costReport({ ...inputs, samples: [mint, dearer] }).sampleProblem).toContain("different protocol fees");
    const priority = { feeLamports: 15_000n, paidLamports: 375_000n, mints: 4 };
    expect(costReport({ ...inputs, samples: [priority] }).sampleProblem).toContain("was not 5000 lamports");
    const none = costReport({ ...inputs, samples: [] });
    expect(none.sampleProblem).toContain("protocol fee is unknown");
    expect(formatReport(none)).toContain("WARNING");
    expect(costReport({ ...inputs, minted: 0, mintTransactions: 0, samples: [] }).perMintSol).toBe("not minted");
  });

  test("SOL amounts are parsed and written exactly", () => {
    expect(parseSol("1")).toBe(1_000_000_000n);
    expect(parseSol("0.000005")).toBe(FEE_PER_TRANSACTION);
    expect(sol(1_234_567_890n)).toBe("1.234567890");
    expect(sol(-5_000n)).toBe("-0.000005000");
    for (const bad of ["", "1.", "-1", "1e3", "0.0000000001", "one"]) expect(() => parseSol(bad)).toThrow();
  });
});

describe("cluster guard and secrets", () => {
  test("only devnet may be signed for; a local validator only when asked for, and never mainnet", () => {
    const helius = "https://devnet.helius-rpc.com/?api-key=0123456789abcdef";
    expect(() => assertSafeCluster(DEVNET_GENESIS_HASH, helius, false)).not.toThrow();
    expect(() => assertSafeCluster(MAINNET_GENESIS_HASH, helius, false)).toThrow("refusing to sign");
    expect(() => assertSafeCluster(MAINNET_GENESIS_HASH, helius, true)).toThrow("refusing to sign");
    expect(() => assertSafeCluster("LocalGenesis", "http://127.0.0.1:8899", false)).toThrow("refusing to sign");
    expect(() => assertSafeCluster("LocalGenesis", "http://127.0.0.1:8899", true)).not.toThrow();
    expect(() => assertSafeCluster("LocalGenesis", helius, true)).toThrow("refusing to sign");
    expect(() => assertSafeCluster(MAINNET_GENESIS_HASH, "http://localhost:8899", true)).toThrow("refusing to sign");
  });

  test("the RPC address and its key never survive into printed text", () => {
    const redact = redactor("https://devnet.helius-rpc.com/v0/abcdefgh12345678?api-key=0123456789abcdef");
    const shown = redact(
      "request to https://devnet.helius-rpc.com/v0/abcdefgh12345678?api-key=0123456789abcdef failed; key 0123456789abcdef; host devnet.helius-rpc.com; path abcdefgh12345678",
    );
    expect(shown).not.toMatch(/0123456789abcdef|abcdefgh12345678|helius/);
    expect(shown).toContain("failed");
  });
});

describe("the Umi side, with no network", () => {
  function offline() {
    const dir = mkdtempSync(join(tmpdir(), "m4-key-"));
    const context = connect("http://127.0.0.1:1", { address: "11111111111111111111111111111111" });
    const keypair = context.eddsa.generateKeypair();
    writeFileSync(join(dir, "throwaway.json"), JSON.stringify([...keypair.secretKey]));
    const signing = connect("http://127.0.0.1:1", { keypairPath: join(dir, "throwaway.json") });
    expect(signing.payer.publicKey).toBe(keypair.publicKey);
    return signing;
  }

  test("four mints into the collection are built and signed as one transaction, and nothing is sent", async () => {
    const context = offline();
    context.rpc.getLatestBlockhash = async () => ({
      blockhash: "11111111111111111111111111111111",
      lastValidBlockHeight: 777,
    });
    const [tree, collection] = generateTestAddresses(2, "accounts") as [string, string];
    const chain = umiChain(context, {
      tree,
      collection,
      name: "Loyalty Drop",
      uri: "https://example.com/drop.json",
      program: "v2",
      soulbound: false,
    });
    const prepared = await chain.prepare(generateTestAddresses(4, "owners"));
    expect(prepared.lastValidBlockHeight).toBe(777);
    expect(umi.base58.serialize(prepared.signature)).toHaveLength(64);
    await expect(umiChain(context).prepare(["11111111111111111111111111111111"])).rejects.toThrow("no tree");
  });

  test("M4-009: a v1 drop mints into a collection of its own in an SPL tree, four to a transaction", async () => {
    const context = offline();
    const [tree, collection, owner] = generateTestAddresses(3, "v1 accounts") as [string, string, string];
    const minting = { tree, collection, name: "Loyalty Drop", uri: "https://example.com/drop.json", soulbound: false };
    const programs = (program: "v1" | "v2") =>
      mintTo(context, { ...minting, program }, owner)
        .getInstructions()[0]!
        .keys.map((key) => key.pubkey as string);
    const SPL_COMPRESSION = "cmtDvXumGCrqC1Age74AVPhSRVXJMd8PJS91L8KbNCK";
    const MPL_COMPRESSION = "mcmt6YrQEMKw8Mw43FmpRLmf7BqRnFMKmAcbxE3xkAW";
    const CORE = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";
    expect(programs("v1")).toEqual(expect.arrayContaining([SPL_COMPRESSION, tree, collection, owner]));
    expect(programs("v1")).not.toContain(MPL_COMPRESSION);
    expect(programs("v1")).not.toContain(CORE);
    expect(programs("v2")).toEqual(expect.arrayContaining([MPL_COMPRESSION, CORE, tree, collection, owner]));
    expect(programs("v2")).not.toContain(SPL_COMPRESSION);

    // Every mint carries the metadata address: four fit with a short one, three with the drop's real one.
    const fits = (uri: string, count: number) => {
      let builder = umi.transactionBuilder();
      for (const to of generateTestAddresses(count, "v1 owners")) {
        builder = builder.add(mintTo(context, { ...minting, uri, program: "v1" }, to));
      }
      return builder.fitsInOneTransaction(context);
    };
    const published =
      "https://raw.githubusercontent.com/nissan/solana-m4-compressed-loyalty-drop-public/main/metadata/loyalty-drop.json";
    expect(fits(minting.uri, 4)).toBe(true);
    expect(fits(published, 4)).toBe(false);
    expect(fits(published, 3)).toBe(true);

    context.rpc.getLatestBlockhash = async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 });
    const tooLong = umiChain(context, { ...minting, uri: published, program: "v1" });
    await expect(tooLong.prepare(generateTestAddresses(4, "v1 owners"))).rejects.toThrow("use a smaller --batch");
    expect((await tooLong.prepare(generateTestAddresses(3, "v1 owners"))).lastValidBlockHeight).toBe(1);
  });

  test("M4-010-S1: a soulbound card is minted and marked non-transferable in one transaction, one card at a time", async () => {
    const context = offline();
    const [tree, collection, owner] = generateTestAddresses(3, "soulbound accounts") as [string, string, string];
    const short = "https://example.com/loyalty-drop.json";
    const minting = { tree, collection, name: "Loyalty Drop", uri: short, program: "v2" as const, soulbound: true };
    const proof = generateTestAddresses(14, "fourteen levels");
    const place = { root: new Uint8Array(32).fill(9), index: 41, proof };

    const [mint, mark, ...rest] = soulboundMint(context, minting, owner, place).getInstructions();
    expect(rest).toEqual([]);
    // The mint comes first: the mark names the leaf the mint has just written.
    expect(mint!.keys.map((key) => key.pubkey as string)).not.toEqual(expect.arrayContaining(proof));
    const marked = mark!.keys.map((key) => key.pubkey as string);
    expect(marked).toEqual(expect.arrayContaining([tree, collection, owner]));
    // The proof is the last thing the mark carries, one account for each level of the tree, in order.
    expect(marked.slice(-14)).toEqual(proof);
    // The collection's authority signs the mark, and it is the payer: the holder signs nothing.
    expect(mark!.keys.filter((key) => key.isSigner).map((key) => key.pubkey)).toEqual([context.payer.publicKey]);

    // At fourteen levels one pair fits a transaction and two do not, so a soulbound drop goes one card at a time.
    const pair = soulboundMint(context, minting, owner, place);
    expect(pair.fitsInOneTransaction(context)).toBe(true);
    expect(pair.add(soulboundMint(context, minting, generateTestAddresses(1, "second")[0]!, place)).fitsInOneTransaction(context)).toBe(false);
    await expect(umiChain(context, minting).prepare(generateTestAddresses(2, "two at once"))).rejects.toThrow(
      "one card to a transaction",
    );

    // The proof is 32 bytes a level. At fourteen levels that leaves 88 characters for the metadata address,
    // and the drop's published one is 110: it fits a tree of five levels, not one of fourteen.
    const published =
      "https://raw.githubusercontent.com/nissan/solana-m4-compressed-loyalty-drop-public/main/metadata/loyalty-drop.json";
    const fits = (uri: string, levels: number) => {
      try {
        soulboundMint(context, { ...minting, uri }, owner, { ...place, proof: proof.slice(0, levels) });
        return true;
      } catch (error) {
        expect(String(error)).toContain("do not fit one transaction");
        return false;
      }
    };
    expect(fits("u".repeat(88), 14)).toBe(true);
    expect(fits("u".repeat(89), 14)).toBe(false);
    expect(fits(published, 14)).toBe(false);
    expect(fits(published, 5)).toBe(true);
  });

  test("a state file that names no program is a V2 drop", () => {
    expect(programOf({})).toBe("v2");
    expect(programOf({ program: "v1" })).toBe("v1");
  });

  test("only a finalized status decides anything", async () => {
    const context = offline();
    const status = (commitment: "processed" | "confirmed" | "finalized", error: null | object) => ({
      slot: 1,
      confirmations: null,
      error,
      commitment,
    });
    context.rpc.getSignatureStatuses = async () => [
      null,
      status("processed", null),
      status("confirmed", { InstructionError: [0, { Custom: 6001 }] }),
      status("finalized", null),
      status("finalized", { InstructionError: [0, { Custom: 6001 }] }),
    ];
    const signature = umi.base58.deserialize(new Uint8Array(64).fill(7))[0];
    expect(await umiChain(context).statuses(Array<string>(5).fill(signature))).toEqual([
      { state: "unknown" },
      { state: "pending" },
      { state: "pending" },
      { state: "finalized" },
      { state: "failed", error: '{"InstructionError":[0,{"Custom":6001}]}' },
    ]);
  });
});
