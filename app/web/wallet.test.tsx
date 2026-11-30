// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createAgent } from "@ui-sdk/react/agent";
import { afterEach, describe, expect, test } from "vitest";

import type { Collectible } from "../src/lookup.ts";
import { umi } from "../src/metaplex.ts";
import { newWallet, signMessage, signedBy } from "../src/perk.ts";
import { App } from "./App.tsx";
import type { Api, Claim } from "./api.ts";
import { base58 } from "./base58.ts";
import type { MockWallet } from "./mock-wallet.ts";
import { addMockWallet } from "./mock-wallet.ts";

const agent = createAgent({ allow: (step) => !step.confirm });

const holder = newWallet();
const stranger = newWallet();
const collectible: Collectible = {
  id: "asset-1",
  name: "Loyalty Drop",
  owner: holder.address,
  collection: "collection",
  tree: "tree",
  leaf: 0,
};
const messageFor = (owner: string) => `Loyalty drop perk sign-in (Solana devnet)\nWallet: ${owner}\nNonce: n-1`;

const added: MockWallet[] = [];
afterEach(() => {
  cleanup();
  for (const wallet of added.splice(0)) wallet.remove();
});

/** A server stand-in that checks the signature the way the real one does. */
function open(...wallets: MockWallet[]) {
  added.push(...wallets);
  const claims: Claim[] = [];
  const asked: string[] = [];
  const api: Api = {
    drop: async () => ({ ok: false, message: "not under test" }),
    lookup: async () => ({ ok: false, message: "not under test" }),
    async challenge(owner) {
      asked.push(owner);
      return { ok: true, value: { message: messageFor(owner), nonce: "n-1", expires: "2026-11-27T03:00:00.000Z" } };
    },
    async claim(claim) {
      claims.push(claim);
      if (!signedBy(claim.owner, messageFor(claim.owner), claim.signature)) {
        return { ok: false, message: "The signature is not this wallet's signature of the sign-in message.", withheld: true };
      }
      if (claim.owner !== holder.address) {
        return { ok: false, message: "This wallet does not hold the collectible.", withheld: true };
      }
      return { ok: true, value: { perk: "one free coffee", collectible } };
    },
  };
  render(<App api={api} path="/perk" />);
  return { api, claims, asked, user: userEvent.setup() };
}

async function connectAndSignIn(user: ReturnType<typeof userEvent.setup>, name = "Test Wallet") {
  await user.click(await screen.findByRole("button", { name: `Connect ${name}` }));
  await user.click(await screen.findByRole("button", { name: `Sign in with ${name}` }));
}

describe("M4-006-S1: a browser wallet that holds the collectible", () => {
  test("connects, signs the server's message, and is shown the perk", async () => {
    const wallet = addMockWallet(holder);
    const { user, claims, asked } = open(wallet);
    await user.click(screen.getByRole("button", { name: "Connect Test Wallet" }));
    expect(await screen.findByText(holder.address)).toBeTruthy();
    expect(asked).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Sign in with Test Wallet" }));
    expect(await screen.findByText(/one free coffee/)).toBeTruthy();
    expect(asked).toEqual([holder.address]);
    expect(wallet.signed).toBe(1);
    expect(claims).toEqual([
      { owner: holder.address, nonce: "n-1", signature: signMessage(holder.secretKey, messageFor(holder.address)).signature },
    ]);
  });

  test("a wallet that announces itself after the page has loaded is offered too", async () => {
    const { user } = open();
    expect(screen.queryByRole("button", { name: /^Connect / })).toBeNull();
    added.push(addMockWallet(holder, "Late Wallet"));
    await connectAndSignIn(user, "Late Wallet");
    expect(await screen.findByText(/one free coffee/)).toBeTruthy();
  });

  test("with two wallets, each has its own button, and another can be chosen after connecting", async () => {
    const { user } = open(addMockWallet(stranger, "First Wallet"), addMockWallet(holder, "Second Wallet"));
    await connectAndSignIn(user, "First Wallet");
    expect(await screen.findByText("This wallet does not hold the collectible.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Use another wallet" }));
    expect(screen.queryByText("This wallet does not hold the collectible.")).toBeNull();
    await connectAndSignIn(user, "Second Wallet");
    expect(await screen.findByText(/one free coffee/)).toBeTruthy();
  });
});

describe("M4-006-S2: a browser wallet that does not hold the collectible", () => {
  test("signs in correctly and is told why the perk is withheld", async () => {
    const { user, claims } = open(addMockWallet(stranger));
    await connectAndSignIn(user);
    expect(await screen.findByText("This wallet does not hold the collectible.")).toBeTruthy();
    expect(screen.getByText("Perk withheld.")).toBeTruthy();
    expect(screen.queryByText(/one free coffee/)).toBeNull();
    expect(claims).toHaveLength(1);
  });
});

describe("M4-006-S3: nothing is claimed, and the page says what happened", () => {
  test("when the person declines in the wallet", async () => {
    const wallet = addMockWallet(holder);
    wallet.signs = "declines";
    const { user, claims } = open(wallet);
    await connectAndSignIn(user);
    expect(await screen.findByText("Test Wallet did not sign the message. Nothing was claimed.")).toBeTruthy();
    expect(claims).toEqual([]);
    // Approving on a second try works: the button is still there.
    wallet.signs = "plainly";
    await user.click(screen.getByRole("button", { name: "Sign in with Test Wallet" }));
    expect(await screen.findByText(/one free coffee/)).toBeTruthy();
  });

  test("when the wallet signs text other than the sign-in message", async () => {
    const wallet = addMockWallet(holder);
    wallet.signs = "wraps the text";
    const { user, claims } = open(wallet);
    await connectAndSignIn(user);
    expect(await screen.findByText(/Test Wallet signed different text from the sign-in message/)).toBeTruthy();
    expect(wallet.signed).toBe(1);
    expect(claims).toEqual([]);
  });

  test("when the person refuses the connection", async () => {
    const wallet = addMockWallet(holder);
    wallet.connects = false;
    const { user, asked } = open(wallet);
    await user.click(screen.getByRole("button", { name: "Connect Test Wallet" }));
    expect(await screen.findByText("Test Wallet was not connected.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in with Test Wallet" })).toBeNull();
    expect(asked).toEqual([]);
  });

  test("when the server could not check: the page reports a failure, not a refusal", async () => {
    const { api, user } = open(addMockWallet(holder));
    api.claim = async () => ({ ok: false, message: "The asset API did not answer. Try again in a moment." });
    await connectAndSignIn(user);
    expect(await screen.findByText("The asset API did not answer. Try again in a moment.")).toBeTruthy();
    expect(screen.queryByText("Perk withheld.")).toBeNull();
  });
});

describe("M4-006-S4: with and without a browser wallet", () => {
  test("no wallet: the page says so and the key-file path is open", () => {
    open();
    expect(screen.getByText(/No wallet that can sign a message was found in this browser/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign with a key file" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("textbox", { name: "Your wallet" })).toBeTruthy();
  });

  test("a wallet that cannot sign a message is not offered", () => {
    open(addMockWallet(holder, "Transactions Only", false));
    expect(screen.queryByRole("button", { name: /^Connect / })).toBeNull();
    expect(screen.getByText(/No wallet that can sign a message was found in this browser/)).toBeTruthy();
  });

  test("with a wallet: the key-file path is folded away, and opening it still works", async () => {
    const { user, claims } = open(addMockWallet(stranger));
    const fold = screen.getByRole("button", { name: "Sign with a key file" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("textbox", { name: "Your wallet" })).toBeNull();
    await user.click(fold);
    await user.type(await screen.findByRole("textbox", { name: "Your wallet" }), `${holder.address}{Enter}`);
    const signature = signMessage(holder.secretKey, messageFor(holder.address)).signature;
    await user.type(await screen.findByRole("textbox", { name: "Signature" }), `${signature}{Enter}`);
    expect(await screen.findByText(/one free coffee/)).toBeTruthy();
    expect(claims).toEqual([{ owner: holder.address, nonce: "n-1", signature }]);
  });
});

describe("for an agent, through UI SDK's bridge", () => {
  test("it can connect a wallet but may not ask it for a signature", async () => {
    const wallet = addMockWallet(holder);
    const { claims } = open(wallet);
    const controls = () => agent.snapshot().filter((entry) => !entry.offPage && entry.component !== "more");
    for (const entry of controls()) expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    const connected = await agent.act({ steps: [{ ref: "Connect Test Wallet", action: "press" }] });
    expect(connected.ok, connected.error?.message).toBe(true);
    await screen.findByRole("button", { name: "Sign in with Test Wallet" });
    expect(controls().map((entry) => entry.label)).toEqual(
      expect.arrayContaining(["Sign in with Test Wallet", "Use another wallet", "Sign with a key file"]),
    );
    const signed = await agent.act({ steps: [{ ref: "Sign in with Test Wallet", action: "press" }] });
    expect(signed.ok).toBe(false);
    expect(wallet.signed).toBe(0);
    expect(claims).toEqual([]);
  });
});

describe("base58, as the page writes a signature", () => {
  test("matches the server's encoding, leading zero bytes included", () => {
    const samples = [
      new Uint8Array(0),
      new Uint8Array([0]),
      new Uint8Array([0, 0, 1]),
      new Uint8Array([255]),
      new Uint8Array(64).fill(0),
      new Uint8Array(64).fill(255),
      umi.base58.serialize(holder.address),
      umi.base58.serialize(signMessage(holder.secretKey, "hello").signature),
    ];
    for (const bytes of samples) expect(base58(bytes)).toBe(umi.base58.deserialize(bytes)[0]);
  });
});
