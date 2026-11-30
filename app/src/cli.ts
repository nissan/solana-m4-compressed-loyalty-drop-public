import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import type { AddressList } from "./addresses.js";
import { generateTestAddresses, isAddress, parseAddressList } from "./addresses.js";
import { Refused, giving, revoking, send } from "./cards.js";
import type { State } from "./chain.js";
import {
  assertSafeCluster,
  batchOf,
  brandCanRevoke,
  connect,
  mintedInTree,
  programOf,
  readCosts,
  redactor,
  setUp,
  soulboundMint,
  treeFor,
  umiChain,
} from "./chain.js";
import { explorerLink, runDrop } from "./drop.js";
import type { Program } from "./index.js";
import { DEVNET_GENESIS_HASH } from "./index.js";
import { dasSource, handler, readSite } from "./lookup.js";
import { newWallet, perkGate, signMessage } from "./perk.js";
import { pictureAt, readText } from "./picture.js";
import { chainProver } from "./proof.js";
import type { CostReport } from "./report.js";
import { costReport, formatReport, parseSol, sol } from "./report.js";
import { FileLog } from "./runlog.js";
import { checkDrop, readings, simulateStrangerMint } from "./verify.js";

const USAGE = `Compressed loyalty drop (devnet only)

  addresses --count N --seed TEXT --out FILE   write N test wallet addresses nobody holds keys for
  drop --list FILE --state DIR --name TEXT --uri URL [--program v2] [--soulbound]
       [--cap-sol 1] [--batch 4] [--window 16] [--max-batches N] [--local-validator]
                                               create the collection and tree once, then mint; safe to rerun.
                                               --program v1 uses the original Bubblegum, which charges no
                                               fee for a mint; v2 is the current one. --soulbound (v2 only)
                                               makes every card non-transferable in the transaction that
                                               mints it and lets the drop's key revoke one: one card to a
                                               transaction, in order
  report --state DIR                           cost of the drop, read from the chain
  verify --state DIR --list FILE               read the drop back; fails if it is not what the list says
  serve --state DIR [--port 8787] [--perk TEXT]
                                               lookup page by wallet address at /, and at /perk the perk,
                                               shown only to a wallet that signs in and holds the collectible
  wallet --out FILE                            write a new throwaway wallet keypair file; prints its address
  sign --message TEXT                          sign TEXT with the wallet file named by WALLET_KEYPAIR
  give --state DIR --to ADDRESS                the wallet named by WALLET_KEYPAIR gives the collectible it
                                               holds to another wallet, and pays the network fee
  revoke --state DIR --wallet ADDRESS          the key that made the drop burns the collectible a wallet
                                               holds, without that wallet signing; the program decides
  reproduce [--fresh N] [--cap-sol 0.05]       check the recorded devnet drop of 10,000 (reads only), and
                                               with a payer: show a refused mint, and with --fresh N run a
                                               new drop to N new test wallets, its report and its read-back

Environment: SOLANA_RPC_URL (a devnet RPC that serves the asset API; never printed),
DEVNET_PAYER_KEYPAIR (path to a funded devnet keypair file; needed to sign, read, never printed).`;

/** An option the program does not know ends with one line and the usage, not a stack trace. */
function parsed() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
        count: { type: "string" },
        seed: { type: "string" },
        out: { type: "string" },
        list: { type: "string" },
        state: { type: "string" },
        name: { type: "string" },
        uri: { type: "string" },
        program: { type: "string", default: "v2" },
        soulbound: { type: "boolean", default: false },
        to: { type: "string" },
        wallet: { type: "string" },
        "cap-sol": { type: "string" },
        batch: { type: "string", default: "4" },
        window: { type: "string", default: "16" },
        "max-batches": { type: "string" },
        "local-validator": { type: "boolean", default: false },
        port: { type: "string", default: "8787" },
        fresh: { type: "string" },
        message: { type: "string" },
        perk: { type: "string", default: "Devnet demo perk: one free coffee, code LOYAL-DEVNET. It has no real value." },
      },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message.split(". ")[0] : String(error);
    console.error(`${reason}\n\n${USAGE}`);
    process.exit(1);
  }
}

const { positionals, values } = parsed();

function need(name: keyof typeof values): string {
  const value = values[name];
  if (typeof value !== "string" || value === "") throw new Error(`--${name} is required\n\n${USAGE}`);
  return value;
}

function whole(name: keyof typeof values, min: number, max: number): number {
  const value = Number(need(name));
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`--${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

const rpcUrl = process.env.SOLANA_RPC_URL ?? "";
const keypairPath = process.env.DEVNET_PAYER_KEYPAIR ?? "";
const redact = rpcUrl === "" ? (text: string) => text : redactor(rpcUrl);
const print = (line: string) => console.log(redact(line));

function rpc(): string {
  if (rpcUrl === "") throw new Error("SOLANA_RPC_URL is not set");
  return rpcUrl;
}

function loadState(dir: string): State {
  const path = join(dir, "state.json");
  if (!existsSync(path)) throw new Error(`no drop has been started in ${dir}`);
  return JSON.parse(readFileSync(path, "utf8")) as State;
}

/** Create the collection and tree if this state folder has none, then mint what is left of the list. */
async function drop(
  list: AddressList,
  dir: string,
  name: string,
  uri: string,
  capSol: string,
  { program, soulbound }: { program: Program; soulbound: boolean },
): Promise<State> {
  if (soulbound && program !== "v2") throw new Error("--soulbound needs --program v2: Bubblegum v1 cannot mark a card non-transferable");
  if (keypairPath === "") throw new Error("DEVNET_PAYER_KEYPAIR is not set");
  const context = connect(rpc(), { keypairPath });
  const genesisHash = await context.rpc.getGenesisHash();
  assertSafeCluster(genesisHash, rpc(), values["local-validator"]);

  mkdirSync(dir, { recursive: true });
  const statePath = join(dir, "state.json");
  const save = (state: State) => writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
  const payer = context.payer.publicKey;
  let state: State;
  if (existsSync(statePath)) {
    state = loadState(dir);
    if (state.genesisHash !== genesisHash || state.payer !== payer) {
      throw new Error("this state folder belongs to a drop on another cluster or from another payer");
    }
    if (programOf(state) !== program) {
      throw new Error(`this state folder holds a ${programOf(state)} drop; run it again with --program ${programOf(state)}`);
    }
    if ((state.soulbound ?? false) !== soulbound) {
      throw new Error(`this state folder holds a drop that is ${state.soulbound ? "" : "not "}soulbound; run it again ${state.soulbound ? "with" : "without"} --soulbound`);
    }
  } else {
    const balance = await umiChain(context).payerLamports();
    state = { genesisHash, payer, startLamports: balance.toString(), name, uri, program, ...(soulbound ? { soulbound } : {}) };
    save(state);
  }
  print(`payer ${payer} balance before this drop ${sol(BigInt(state.startLamports))} SOL`);
  print(`${list.valid.length} valid addresses, ${list.skipped.length} skipped`);
  for (const skipped of list.skipped) print(`skipped line ${skipped.line} (${skipped.reason}): ${skipped.text}`);

  // Asked before anything is created. The tree and collection do not exist yet; any two addresses are the same size.
  const batchSize = soulbound ? 1 : whole("batch", 1, 4);
  const [tree, collection] = generateTestAddresses(2, "not yet created") as [string, string];
  const sized = { tree, collection, name: state.name, uri: state.uri, program, soulbound };
  if (soulbound) {
    const proof = generateTestAddresses(treeFor(list.valid.length).maxDepth, "a proof this deep");
    soulboundMint(context, sized, list.valid[0] ?? tree, { root: new Uint8Array(32), index: 0, proof });
    print("soulbound: each card is minted and marked non-transferable in one transaction, one at a time and in order");
  } else {
    batchOf(context, sized, list.valid.slice(0, batchSize));
  }
  await setUp(context, state, save, print, list.valid.length);
  const result = await runDrop(
    list,
    new FileLog(join(dir, "run.jsonl")),
    umiChain(context, {
      tree: state.tree!.address,
      collection: state.collection!.address,
      name: state.name,
      uri: state.uri,
      program,
      soulbound,
    }),
    {
      batchSize,
      window: soulbound ? 1 : whole("window", 1, 64),
      startLamports: BigInt(state.startLamports),
      capLamports: parseSol(capSol),
      ...(values["max-batches"] === undefined ? {} : { maxBatches: whole("max-batches", 1, 1_000_000) }),
      print,
    },
  );
  print(
    `${result.complete ? "complete" : "stopped before the end"}: ${result.minted} of ${result.total} minted in ${result.finalizedTransactions} transactions; ${result.failedTransactions} failed and ${result.expiredTransactions} expired along the way`,
  );
  print(`collection ${state.collection!.address} tree ${state.tree!.address}`);
  return state;
}

async function report(dir: string): Promise<void> {
  const state = loadState(dir);
  const context = connect(rpc(), { address: state.payer });
  const costs = costReport(await readCosts(context, state, new FileLog(join(dir, "run.jsonl")).read()));
  writeFileSync(join(dir, "report.json"), JSON.stringify(costs, null, 2) + "\n");
  print(formatReport(costs));
}

/** The devnet drop of 26 November 2026, as committed in `app/devnet-drop.json`. */
interface Recorded {
  collection: string;
  tree: string;
  payer: string;
  addressSeed: string;
  addressCount: number;
  listSha256: string;
  createCollection: string;
  createTree: string;
}

async function reproduce(): Promise<string[]> {
  const recorded = JSON.parse(readFileSync(new URL("../devnet-drop.json", import.meta.url), "utf8")) as Recorded;
  const context = connect(rpc(), keypairPath === "" ? { address: recorded.payer } : { keypairPath });
  const genesisHash = await context.rpc.getGenesisHash();
  assertSafeCluster(genesisHash, rpc(), values["local-validator"]);
  const problems: string[] = [];
  let target = { program: "v2" as Program, tree: recorded.tree, collection: recorded.collection };

  if (genesisHash === DEVNET_GENESIS_HASH) {
    print("== 1. The recorded drop of 10,000 on devnet (reads only, costs nothing)");
    print(`collection ${recorded.collection} ${explorerLink(recorded.createCollection)}`);
    print(`tree ${recorded.tree} ${explorerLink(recorded.createTree)}`);
    const list = parseAddressList(generateTestAddresses(recorded.addressCount, recorded.addressSeed).join("\n"));
    if (list.sha256 !== recorded.listSha256) problems.push("the regenerated address list is not the recorded one");
    const setup = await umiChain(context).statuses([recorded.createCollection, recorded.createTree]);
    print(`the two setup transactions are ${setup.map((status) => status.state).join(" and ")}`);
    if (setup.some((status) => status.state !== "finalized")) problems.push("a setup transaction is not finalized");
    problems.push(...(await checkDrop(readings(context, recorded), list.valid, print)));
  } else {
    print("== 1. Skipped: the recorded drop exists on devnet only");
  }

  if (keypairPath === "") {
    print("== 2 and 3. Skipped: DEVNET_PAYER_KEYPAIR is not set, so nothing can be signed");
    return problems;
  }

  if (values.fresh !== undefined) {
    const count = whole("fresh", 1, 10_000);
    const dir = values.state ?? mkdtempSync(join(tmpdir(), "loyalty-drop-"));
    print(`== 2. A new drop to ${count} new test wallets (spends devnet SOL; state in ${dir})`);
    const list = parseAddressList(generateTestAddresses(count, `reproduce-${Date.now()}`).join("\n"));
    const state = await drop(
      list,
      dir,
      "Loyalty Drop",
      "https://example.com/loyalty-drop.json",
      values["cap-sol"] ?? "0.05",
      { program: "v2", soulbound: false },
    );
    await report(dir);
    target = { program: "v2", tree: state.tree!.address, collection: state.collection!.address };
    // The asset API indexes a mint a little after it finalizes: ask up to six times.
    let fresh: string[] = [];
    let lines: string[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt > 0) await delay(5_000);
      lines = [];
      fresh = await checkDrop(readings(context, target), list.valid, (line) => lines.push(line));
      if (fresh.length === 0) break;
    }
    lines.forEach(print);
    problems.push(...fresh);
    const balance = await umiChain(context).payerLamports();
    print(`payer balance after ${sol(balance)} SOL`);
  } else {
    print("== 2. Skipped: no --fresh N, so no new drop was made");
  }

  if (genesisHash !== DEVNET_GENESIS_HASH && values.fresh === undefined) return problems;
  print(`== 3. A mint signed by a key that does not own the tree ${target.tree} (simulated, nothing sent)`);
  const refused = await simulateStrangerMint(context, target);
  for (const line of refused.logs.filter((log) => log.includes("Error"))) print(`  ${line}`);
  print(
    `refused: ${refused.rejected}; error named TreeAuthorityIncorrect: ${refused.namedError}; tree count before ${refused.mintedBefore}, after ${refused.mintedAfter}`,
  );
  if (!refused.rejected || !refused.namedError) problems.push("a stranger's mint was not refused with TreeAuthorityIncorrect");
  if (refused.mintedBefore !== refused.mintedAfter) problems.push("the tree's count changed during the simulation");
  return problems;
}

async function main(): Promise<void> {
  const command = positionals[0];

  if (command === "help" || values.help) {
    print(USAGE);
    return;
  }
  const commands = ["addresses", "drop", "report", "verify", "serve", "reproduce", "wallet", "sign", "give", "revoke"];
  if (!commands.includes(command ?? "")) throw new Error(USAGE);

  if (command === "wallet") {
    const wallet = newWallet();
    // `wx`: never write over an existing key. Readable by its owner only.
    writeFileSync(need("out"), JSON.stringify(wallet.secretKey), { flag: "wx", mode: 0o600 });
    print(`wrote a new wallet to ${need("out")}; its address is ${wallet.address}`);
    return;
  }

  if (command === "sign") {
    const path = process.env.WALLET_KEYPAIR ?? "";
    if (path === "") throw new Error("WALLET_KEYPAIR is not set");
    const signed = signMessage(JSON.parse(readFileSync(path, "utf8")) as number[], need("message"));
    print(`wallet ${signed.address}`);
    print(`signature ${signed.signature}`);
    return;
  }

  if (command === "addresses") {
    const addresses = generateTestAddresses(whole("count", 1, 1_000_000), need("seed"));
    writeFileSync(need("out"), addresses.join("\n") + "\n");
    print(`wrote ${addresses.length} test wallet addresses to ${need("out")}`);
    return;
  }

  if (command === "drop") {
    const list = parseAddressList(readFileSync(need("list"), "utf8"));
    const program = need("program");
    if (program !== "v1" && program !== "v2") throw new Error(`--program must be v1 or v2\n\n${USAGE}`);
    await drop(list, need("state"), need("name"), need("uri"), values["cap-sol"] ?? "1", {
      program,
      soulbound: values.soulbound,
    });
    return;
  }

  if (command === "report") {
    await report(need("state"));
    return;
  }

  if (command === "reproduce") {
    const problems = await reproduce();
    if (problems.length > 0) throw new Error(`NOT REPRODUCED:\n- ${problems.join("\n- ")}`);
    print("REPRODUCED: every check above matched");
    return;
  }

  const state = loadState(need("state"));
  if (!state.collection?.done || !state.tree?.done) throw new Error("the tree and collection are not created yet");
  const context = connect(rpc(), { address: state.payer });
  const target = { program: programOf(state), tree: state.tree.address, collection: state.collection.address };

  if (command === "give" || command === "revoke") {
    const gift = command === "give";
    const signerPath = gift ? (process.env.WALLET_KEYPAIR ?? "") : keypairPath;
    if (signerPath === "") throw new Error(`${gift ? "WALLET_KEYPAIR" : "DEVNET_PAYER_KEYPAIR"} is not set`);
    const other = need(gift ? "to" : "wallet");
    if (!isAddress(other)) throw new Error(`${other} is not a Solana wallet address`);
    const signing = connect(rpc(), { keypairPath: signerPath });
    assertSafeCluster(await signing.rpc.getGenesisHash(), rpc(), values["local-validator"]);
    const signer = signing.identity.publicKey;
    if (!gift && signer !== state.payer) throw new Error("revoking is for the key that made the drop");
    const holder = gift ? signer : other;
    const card = (await dasSource(signing, target.collection, null).collectiblesOf(holder)).items[0];
    if (!card) throw new Error(`wallet ${holder} holds no collectible of this drop`);
    try {
      const signature = await send(
        signing,
        gift
          ? await giving(signing, target, card.id, signing.identity, other)
          : await revoking(signing, target, card.id),
      );
      print(
        gift
          ? `wallet ${holder} gave ${card.id} to ${other} ${explorerLink(signature)}`
          : `revoked ${card.id}, which wallet ${holder} held ${explorerLink(signature)}`,
      );
    } catch (error) {
      if (error instanceof Refused) throw new Error(`refused by the program, nothing changed: ${error.message}`);
      throw error;
    }
    return;
  }

  if (command === "verify") {
    const list = parseAddressList(readFileSync(need("list"), "utf8"));
    const problems = await checkDrop(readings(context, target), list.valid, print, state.soulbound ?? false);
    if (problems.length > 0) throw new Error(`the drop is not what the list says:\n- ${problems.join("\n- ")}`);
    return;
  }

  const port = whole("port", 1, 65_535);
  const picture = await pictureAt(state.uri, readText);
  print(picture ? `picture: ${picture.image}` : `no picture: ${state.uri} names none this page may load`);
  const source = dasSource(context, target.collection, picture);
  const reportError = (error: unknown) => console.error(redact(String(error)));
  const reportPath = join(need("state"), "report.json");
  createServer(
    handler({
      source,
      site: readSite(fileURLToPath(new URL("./web", import.meta.url))),
      report: reportError,
      perk: perkGate({
        source,
        prover: chainProver(context, target),
        collection: target.collection,
        perk: need("perk"),
        report: reportError,
      }),
      summary: async () => ({
        ...target,
        name: state.name,
        minted: await mintedInTree(context, target.tree),
        brandCanRevoke: await brandCanRevoke(context, target),
        cost: existsSync(reportPath) ? (JSON.parse(readFileSync(reportPath, "utf8")) as CostReport) : null,
      }),
      picture,
    }),
  ).listen(port, "127.0.0.1", () =>
    print(`collection ${target.collection}: http://127.0.0.1:${port}/ (lookup) and http://127.0.0.1:${port}/perk`),
  );
}

main().catch((error: unknown) => {
  console.error(redact(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
