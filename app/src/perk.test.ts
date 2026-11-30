import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { isAddress } from "./addresses.js";
import type { AssetSource, Collectible } from "./lookup.js";
import { handler } from "./lookup.js";
import type { Wallet } from "./perk.js";
import { CHALLENGE_TTL_MS, MAX_OPEN_CHALLENGES, newWallet, perkGate, signMessage, signedBy } from "./perk.js";
import type { Prover } from "./proof.js";

const holder = newWallet();
const stranger = newWallet();
const collection = newWallet().address;
const PERK = "one free coffee";
const SECRET = "https://devnet.helius-rpc.com/?api-key=0123456789abcdef";
const collectible: Collectible = {
  id: "asset-1",
  name: "Loyalty Drop",
  owner: holder.address,
  collection,
  tree: "tree",
  leaf: 0,
};

function gate(overrides: { source?: AssetSource; prover?: Prover; clock?: { now: number } } = {}) {
  const calls: string[] = [];
  const proofs: [string, Collectible][] = [];
  const reported: unknown[] = [];
  const clock = overrides.clock ?? { now: 1_800_000_000_000 };
  const source: AssetSource = overrides.source ?? {
    async collectiblesOf(owner) {
      calls.push(owner);
      return { items: owner === holder.address ? [collectible] : [], searchedAll: true };
    },
  };
  const prover: Prover = overrides.prover ?? {
    async proved(owner, item) {
      proofs.push([owner, item]);
      return true;
    },
  };
  return {
    calls,
    proofs,
    reported,
    clock,
    gate: perkGate({
      source,
      prover,
      collection,
      perk: PERK,
      report: (error) => reported.push(error),
      now: () => clock.now,
    }),
  };
}

/** What a wallet does: ask for the message for `as`, sign it with `signer`'s key. */
function signIn(under: ReturnType<typeof gate>, as: Wallet, signer: Wallet = as) {
  const issued = under.gate.challenge(as.address).body as { message: string; nonce: string };
  return { owner: as.address, nonce: issued.nonce, signature: signMessage(signer.secretKey, issued.message).signature };
}

describe("M4-004-S1: a signed-in wallet that holds the collectible", () => {
  test("is shown the perk and the collectible it holds", async () => {
    const under = gate();
    expect(await under.gate.claim(signIn(under, holder))).toEqual({ status: 200, body: { perk: PERK, collectible } });
  });

  test("signs a message that names the wallet, the collection, a nonce and an expiry, and says it costs nothing", () => {
    const under = gate();
    const issued = under.gate.challenge(` ${holder.address} `);
    expect(issued.status).toBe(200);
    const { message, nonce, expires } = issued.body as { message: string; nonce: string; expires: string };
    expect(message).toContain(`Wallet: ${holder.address}`);
    expect(message).toContain(`Collection: ${collection}`);
    expect(message).toContain(`Nonce: ${nonce}`);
    expect(message).toContain("sends no transaction");
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(Date.parse(expires)).toBe(under.clock.now + CHALLENGE_TTL_MS);
    expect((under.gate.challenge(holder.address).body as { nonce: string }).nonce).not.toBe(nonce);
  });
});

describe("M4-004-S2: the perk is withheld and the reason is stated", () => {
  test("a wallet that signs in correctly but holds nothing", async () => {
    const under = gate();
    expect(await under.gate.claim(signIn(under, stranger))).toEqual({
      status: 403,
      body: { withheld: "This wallet does not hold the collectible." },
    });
  });

  test("a holder's address with another wallet's signature, and the asset API is never asked", async () => {
    const under = gate();
    expect(await under.gate.claim(signIn(under, holder, stranger))).toEqual({
      status: 403,
      body: { withheld: "The signature is not this wallet's signature of the sign-in message." },
    });
    expect(under.calls).toEqual([]);
  });

  test("a holder's signature presented for another wallet, or over a message for another wallet", async () => {
    const under = gate();
    const forHolder = signIn(under, holder);
    expect((await under.gate.claim({ ...forHolder, owner: stranger.address })).status).toBe(403);
    // The stranger asks for their own message and attaches the holder's signature of the holder's message.
    const holders = signIn(under, holder);
    const strangers = signIn(under, stranger);
    expect((await under.gate.claim({ ...strangers, signature: holders.signature })).status).toBe(403);
    expect(under.calls).toEqual([]);
  });

  test("a sign-in used twice: the second use is refused even with the valid signature", async () => {
    const under = gate();
    const signed = signIn(under, holder);
    expect((await under.gate.claim(signed)).status).toBe(200);
    expect(await under.gate.claim(signed)).toEqual({
      status: 403,
      body: { withheld: "This sign-in message has expired or was already used. Start again." },
    });
  });

  test("a failed attempt spends the message, so guessing signatures against it is one try", async () => {
    const under = gate();
    const signed = signIn(under, holder);
    expect((await under.gate.claim({ ...signed, signature: signIn(under, stranger).signature })).status).toBe(403);
    expect((await under.gate.claim(signed)).status).toBe(403);
  });

  test("a sign-in older than five minutes, a made-up nonce, and a signature of other text", async () => {
    const under = gate();
    const signed = signIn(under, holder);
    under.clock.now += CHALLENGE_TTL_MS;
    expect((await under.gate.claim(signed)).status).toBe(403);
    expect((await under.gate.claim({ ...signIn(under, holder), nonce: "0".repeat(32) })).status).toBe(403);
    const other = signIn(under, holder);
    other.signature = signMessage(holder.secretKey, "Transfer everything").signature;
    expect((await under.gate.claim(other)).status).toBe(403);
    expect(under.calls).toEqual([]);
  });

  test("a wallet with more assets than could be read is told the search was incomplete, not that it holds nothing", async () => {
    const under = gate({ source: { collectiblesOf: async () => ({ items: [], searchedAll: false }) } });
    expect(await under.gate.claim(signIn(under, holder))).toEqual({
      status: 403,
      body: { withheld: "This wallet holds more assets than could be read, so the collectible was not found." },
    });
  });
});

describe("M4-007: the asset API's word is checked against the tree on chain", () => {
  test("S1: the proof is asked for the wallet that signed and the collectible found, and the perk is shown", async () => {
    const under = gate();
    expect((await under.gate.claim(signIn(under, holder))).status).toBe(200);
    expect(under.proofs).toEqual([[holder.address, collectible]]);
  });

  test("S2: an asset API that names a wallet as owner is not believed when the tree does not vouch for it", async () => {
    // The asset API hands the holder's collectible to whoever asks. The tree vouches for the holder only,
    // and the question put to it is about the wallet that signed, not the owner the asset API named.
    const lying: AssetSource = { collectiblesOf: async () => ({ items: [collectible], searchedAll: true }) };
    const under = gate({ source: lying, prover: { proved: async (owner) => owner === holder.address } });
    expect((await under.gate.claim(signIn(under, holder))).status).toBe(200);
    expect(await under.gate.claim(signIn(under, stranger))).toEqual({
      status: 403,
      body: { withheld: "This wallet's collectible could not be proved against the tree on chain." },
    });
  });

  test("S3: when the proof or the tree cannot be read, that is a failure and not a refusal, and nothing leaks", async () => {
    const under = gate({
      prover: {
        proved: async () => {
          throw new Error(`request to ${SECRET} failed`);
        },
      },
    });
    const answer = await under.gate.claim(signIn(under, holder));
    expect(answer).toEqual({
      status: 502,
      body: { error: "The collectible could not be checked against the chain. Try again in a moment." },
    });
    expect(under.reported).toHaveLength(1);
  });

  test("no proof is asked for a wrong signature or for a wallet that holds nothing", async () => {
    const under = gate();
    await under.gate.claim(signIn(under, holder, stranger));
    await under.gate.claim(signIn(under, stranger));
    expect(under.proofs).toEqual([]);
  });
});

describe("bad input and failures", () => {
  test("claims that are not three strings, and addresses that are not addresses, are refused", async () => {
    const under = gate();
    for (const bad of [null, "text", {}, { owner: holder.address }, { owner: 1, nonce: 2, signature: 3 }]) {
      expect((await under.gate.claim(bad)).status).toBe(400);
    }
    for (const bad of [null, "", "hello", "0x1234"]) expect(under.gate.challenge(bad).status).toBe(400);
  });

  test("when the asset API fails the perk is not shown and the error does not reach the caller", async () => {
    const under = gate({
      source: {
        collectiblesOf: async () => {
          throw new Error(`request to ${SECRET} failed`);
        },
      },
    });
    const answer = await under.gate.claim(signIn(under, holder));
    expect(answer.status).toBe(502);
    expect(JSON.stringify(answer.body)).not.toMatch(/helius|api-key/);
    expect(under.reported).toHaveLength(1);
  });

  test("unanswered sign-ins are capped, and expired ones make room", () => {
    const under = gate();
    for (let count = 0; count < MAX_OPEN_CHALLENGES; count++) under.gate.challenge(holder.address);
    expect(under.gate.challenge(holder.address).status).toBe(503);
    under.clock.now += CHALLENGE_TTL_MS;
    expect(under.gate.challenge(holder.address).status).toBe(200);
  });

  test("a signature check never throws on junk", () => {
    const { signature } = signMessage(holder.secretKey, "hello");
    expect(signedBy(holder.address, "hello", signature)).toBe(true);
    expect(signedBy(holder.address, "hello ", signature)).toBe(false);
    expect(signedBy(stranger.address, "hello", signature)).toBe(false);
    for (const junk of ["", "not base58 !!!", "1111", signature.slice(0, 40)]) {
      expect(signedBy(holder.address, "hello", junk)).toBe(false);
    }
    expect(signedBy("not-an-address", "hello", signature)).toBe(false);
  });

  test("a new wallet is a valid address with a 64-number secret, and wallets differ", () => {
    expect(isAddress(holder.address)).toBe(true);
    expect(holder.secretKey).toHaveLength(64);
    expect(holder.address).not.toBe(stranger.address);
    expect(() => signMessage([1, 2, 3], "hello")).toThrow("64 numbers");
  });
});

describe("the perk over HTTP", () => {
  const under = gate();
  const withPerk = createServer(
    handler({
      source: { collectiblesOf: async () => ({ items: [], searchedAll: true }) },
      site: new Map([["/index.html", { type: "text/html; charset=utf-8", body: Buffer.from("<h1>Loyalty drop</h1>") }]]),
      report: () => {},
      perk: under.gate,
      summary: async () => ({
        program: "v2",
        collection,
        tree: "tree",
        name: "Loyalty Drop",
        minted: 1,
        brandCanRevoke: false,
        cost: null,
      }),
      picture: null,
    }),
  );
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((ready) => withPerk.listen(0, "127.0.0.1", ready));
    base = `http://127.0.0.1:${(withPerk.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    withPerk.close();
  });
  const claim = (body: string) =>
    fetch(`${base}/api/perk/claim`, { method: "POST", headers: { "content-type": "application/json" }, body });

  test("challenge, claim: shown to the holder, withheld from the stranger", async () => {
    for (const [wallet, status] of [
      [holder, 200],
      [stranger, 403],
    ] as const) {
      const issued = (await (await fetch(`${base}/api/perk/challenge?owner=${wallet.address}`)).json()) as {
        message: string;
        nonce: string;
      };
      const { signature } = signMessage(wallet.secretKey, issued.message);
      const answer = await claim(JSON.stringify({ owner: wallet.address, nonce: issued.nonce, signature }));
      expect(answer.status).toBe(status);
      expect(JSON.stringify(await answer.json())).toContain(status === 200 ? PERK : "does not hold");
    }
  });

  test("junk bodies, oversized bodies and other methods are refused", async () => {
    expect((await claim("{not json")).status).toBe(400);
    expect((await claim(JSON.stringify({ owner: "x".repeat(5_000) }))).status).toBe(400);
    expect((await fetch(`${base}/api/perk/challenge?owner=nope`)).status).toBe(400);
    expect((await fetch(`${base}/api/perk/claim`)).status).toBe(404);
    expect((await fetch(`${base}/api/perk/challenge`, { method: "POST" })).status).toBe(405);
  });
});
