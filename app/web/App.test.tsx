// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createAgent } from "@ui-sdk/react/agent";
import { afterEach, describe, expect, test } from "vitest";

import type { Collectible, DropSummary } from "../src/lookup.ts";
import type { CostReport } from "../src/report.ts";
import { App } from "./App.tsx";
import type { Api, Claim, Result } from "./api.ts";

afterEach(cleanup);

const agent = createAgent();

const HOLDER = "JBkeDSGNfwgyWyfmGhnP3WjENwRNUx8Wf3NNX8L7SgDm";
const STRANGER = "3tpmZABrRgVrVyirHtMKobV7BX5n7dQawoTriWo4rpLh";
const COLLECTION = "36tuzMskHxP1TaRYvoh2kgnYD1CM5tSZLazMKFYU6ZS5";
const TREE = "C2Kpdrs97gwCXDB8Q8X7cn4T8NpxZP4pVgCBsb7jyRJX";
const collectible: Collectible = {
  id: "341S97oaMTzT72zaeiucbrsDygFdh2LthfcAFTmeE2be",
  name: "Loyalty Drop",
  owner: HOLDER,
  collection: COLLECTION,
  tree: TREE,
  leaf: 5000,
};
const cost: CostReport = {
  minted: 10_000,
  setupDepositsSol: "0.164790120",
  setupFeesSol: "0.000020000",
  mintTransactions: 2_500,
  failedTransactions: 0,
  mintFeesSol: "0.012500000",
  protocolFeePerMintSol: "0.000090000",
  protocolFeesSol: "0.900000000",
  totalSol: "1.077310120",
  perMintSol: "0.000107731",
  perExtraMintSol: "0.000091250",
  sampleProblem: "",
  samples: 5,
  payerBalanceChangeSol: "1.077310120",
  matchesPayerBalance: true,
};
const drop: DropSummary = {
  program: "v2",
  collection: COLLECTION,
  tree: TREE,
  name: "Loyalty Drop",
  minted: 10_000,
  brandCanRevoke: false,
  cost,
};
const MESSAGE = `Loyalty drop perk sign-in (Solana devnet)\nWallet: ${HOLDER}\nNonce: abc123`;

/** A server stand-in that records every call the page makes. */
function fakeApi(overrides: Partial<Api> = {}) {
  const calls: string[] = [];
  const claims: Claim[] = [];
  const api: Api = {
    drop: async () => ({ ok: true, value: drop }),
    async lookup(owner) {
      calls.push(`lookup ${owner}`);
      if (owner.length < 32) return { ok: false, message: "That is not a Solana wallet address." };
      return { ok: true, value: { owner, items: owner === HOLDER ? [collectible] : [], searchedAll: true } };
    },
    async challenge(owner) {
      calls.push(`challenge ${owner}`);
      if (owner.length < 32) return { ok: false, message: "That is not a Solana wallet address." };
      return { ok: true, value: { message: MESSAGE, nonce: "abc123", expires: "2026-11-27T02:16:06.647Z" } };
    },
    async claim(claim) {
      claims.push(claim);
      if (claim.signature !== "good-signature") {
        return { ok: false, message: "The signature is not this wallet's signature of the sign-in message.", withheld: true };
      }
      if (claim.owner !== HOLDER) return { ok: false, message: "This wallet does not hold the collectible.", withheld: true };
      return { ok: true, value: { perk: "one free coffee", collectible } };
    },
    ...overrides,
  };
  return { api, calls, claims };
}

function open(overrides: Partial<Api> = {}, path = "/") {
  const fake = fakeApi(overrides);
  render(<App api={fake.api} path={path} />);
  return { ...fake, user: userEvent.setup() };
}

describe("M4-005-S1: the drop at a glance", () => {
  test("shows the collection, how many were minted and the cost in SOL", async () => {
    open();
    const section = within(await screen.findByRole("region", { name: "The drop" }));
    expect(await section.findByText("10,000 (read from the tree's account)")).toBeTruthy();
    expect(section.getByText("1.077310120 SOL")).toBeTruthy();
    expect(section.getByText("0.000107731 SOL")).toBeTruthy();
    expect(section.getByText("0.900000000 SOL")).toBeTruthy();
    expect(section.getByText("The payer's balance fell by exactly the total.")).toBeTruthy();
    expect(section.getByText("Bubblegum V2, the current program")).toBeTruthy();
    expect(section.getByRole("link", { name: COLLECTION }).getAttribute("href")).toBe(
      `https://explorer.solana.com/address/${COLLECTION}?cluster=devnet`,
    );
  });

  test("M4-009: a drop made with the original program says so, and shows a protocol fee of nothing", async () => {
    const free = { ...cost, protocolFeePerMintSol: "0.000000000", protocolFeesSol: "0.000000000" };
    open({ drop: async () => ({ ok: true, value: { ...drop, program: "v1", cost: free } }) });
    const section = within(await screen.findByRole("region", { name: "The drop" }));
    expect(await section.findByText("Bubblegum v1, the original program")).toBeTruthy();
    expect(section.getByText("Protocol fee, 0.000000000 SOL a mint")).toBeTruthy();
    expect(section.queryByText("Bubblegum V2, the current program")).toBeNull();
  });

  test("M4-010: the drop says whether the brand can revoke a card", async () => {
    open();
    const plain = within(await screen.findByRole("region", { name: "The drop" }));
    expect(await plain.findByText("No: only a card's holder can burn it.")).toBeTruthy();
    cleanup();
    open({ drop: async () => ({ ok: true, value: { ...drop, brandCanRevoke: true } }) });
    const revocable = within(await screen.findByRole("region", { name: "The drop" }));
    expect(await revocable.findByText(/^Yes: the collection carries a burn power/)).toBeTruthy();
    expect(revocable.queryByText("No: only a card's holder can burn it.")).toBeNull();
  });

  test("says so when there is no cost report, when the balance does not match, and when the drop cannot be read", async () => {
    open({ drop: async () => ({ ok: true, value: { ...drop, cost: null } }) });
    expect(await screen.findByText(/No cost report has been made/)).toBeTruthy();
    cleanup();

    const off = { ...cost, matchesPayerBalance: false, payerBalanceChangeSol: "1.2", sampleProblem: "samples disagree" };
    open({ drop: async () => ({ ok: true, value: { ...drop, cost: off } }) });
    expect(await screen.findByText(/changed by 1.2 SOL, which is not the total. Warning: samples disagree\./)).toBeTruthy();
    cleanup();

    open({ drop: async (): Promise<Result<DropSummary>> => ({ ok: false, message: "The drop could not be read from the chain." }) });
    expect((await screen.findByRole("alert")).textContent).toBe("The drop could not be read from the chain.");
  });
});

describe("M4-005-S2: looking a wallet up", () => {
  test("a recipient's address shows the collectible with its collection and owner", async () => {
    const { user, calls } = open();
    await user.type(screen.getByRole("textbox", { name: "Wallet address" }), ` ${HOLDER} `);
    await user.click(screen.getByRole("button", { name: "Look up" }));
    const panel = within(screen.getByRole("tabpanel", { name: "Find a collectible" }));
    expect(await panel.findByText("1 collectible from this drop:")).toBeTruthy();
    expect(panel.getByText(collectible.id)).toBeTruthy();
    expect(panel.getByRole("link", { name: HOLDER })).toBeTruthy();
    expect(panel.getByRole("link", { name: COLLECTION })).toBeTruthy();
    expect(panel.getByText(`${TREE} #5000`)).toBeTruthy();
    expect(panel.getByText("Yes: its holder can transfer it to any wallet.")).toBeTruthy();
    expect(calls).toEqual([`lookup ${HOLDER}`]);
    expect(panel.queryByRole("img")).toBeNull();
  });

  test("M4-010: a soulbound card says it cannot be given away", async () => {
    const { user } = open({
      lookup: async () => ({ ok: true, value: { owner: HOLDER, items: [{ ...collectible, soulbound: true }], searchedAll: true } }),
    });
    await user.type(screen.getByRole("textbox", { name: "Wallet address" }), HOLDER);
    await user.click(screen.getByRole("button", { name: "Look up" }));
    const panel = within(screen.getByRole("tabpanel", { name: "Find a collectible" }));
    expect(await panel.findByText(/^No: this card is soulbound/)).toBeTruthy();
    expect(panel.queryByText("Yes: its holder can transfer it to any wallet.")).toBeNull();
  });

  test("M4-008-S2: a collectible that has a picture shows it beside its name", async () => {
    const image = "https://raw.githubusercontent.com/nissan/solana-m4-compressed-loyalty-drop-public/main/metadata/loyalty-drop.png";
    const { user } = open({
      lookup: async (owner) => ({ ok: true, value: { owner, items: [{ ...collectible, image }], searchedAll: true } }),
    });
    await user.type(screen.getByRole("textbox", { name: "Wallet address" }), HOLDER);
    await user.click(screen.getByRole("button", { name: "Look up" }));
    const found = await screen.findByRole("img", { name: "Picture on the Loyalty Drop collectible" });
    expect(found.getAttribute("src")).toBe(image);
  });

  test("text that is not an address gets the error beside the field, and typing clears it", async () => {
    const { user } = open();
    const field = screen.getByRole("textbox", { name: "Wallet address" });
    await user.type(field, "hello{Enter}");
    const error = await screen.findByText("That is not a Solana wallet address.");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.getAttribute("aria-describedby")).toContain(error.id);
    await user.type(field, "x");
    expect(screen.queryByText("That is not a Solana wallet address.")).toBeNull();
  });

  test("a wallet that received nothing is told so, and an empty field asks nothing", async () => {
    const { user, calls } = open();
    await user.click(screen.getByRole("button", { name: "Look up" }));
    expect(calls).toEqual([]);
    await user.type(screen.getByRole("textbox", { name: "Wallet address" }), `${STRANGER}{Enter}`);
    expect(await screen.findByText("This wallet holds no collectible from this drop.")).toBeTruthy();
  });

  test("pressing the button or Enter again while a lookup is running asks once", async () => {
    const waiting = Promise.withResolvers<Result<never>>();
    let asked = 0;
    const { user } = open({ lookup: () => (asked++, waiting.promise) });
    const field = screen.getByRole("textbox", { name: "Wallet address" });
    await user.type(field, HOLDER);
    await user.click(screen.getByRole("button", { name: "Look up" }));
    await user.click(await screen.findByRole("button", { name: "Looking…" }));
    await user.type(field, "{Enter}");
    expect(asked).toBe(1);
    waiting.resolve({ ok: false, message: "The server could not be reached." });
    expect(await screen.findByText("The server could not be reached.")).toBeTruthy();
  });
});

describe("M4-005-S3: claiming the perk", () => {
  async function signIn(user: ReturnType<typeof userEvent.setup>, owner: string, signature: string) {
    await user.click(screen.getByRole("tab", { name: "Claim the perk" }));
    await user.type(screen.getByRole("textbox", { name: "Your wallet" }), owner);
    await user.click(screen.getByRole("button", { name: "Get sign-in message" }));
    expect((await screen.findByRole("heading", { name: "Sign this message with that wallet" })).tagName).toBe("H3");
    expect(screen.getByText(/Loyalty drop perk sign-in/).textContent).toBe(MESSAGE);
    await user.type(screen.getByRole("textbox", { name: "Signature" }), signature);
    await user.click(screen.getByRole("button", { name: "Show my perk" }));
  }

  test("a holder who pastes the wallet's signature of the message is shown the perk", async () => {
    const { user, claims } = open();
    await signIn(user, HOLDER, " good-signature ");
    const shown = within(await screen.findByText("Perk:").then((label) => label.closest(".result") as HTMLElement));
    expect(shown.getByText(/one free coffee/)).toBeTruthy();
    expect(shown.getByText(collectible.id)).toBeTruthy();
    expect(claims).toEqual([{ owner: HOLDER, nonce: "abc123", signature: "good-signature" }]);
  });

  test("a wallet that holds nothing, and a wrong signature, are refused with the reason and must start again", async () => {
    const { user } = open();
    await signIn(user, STRANGER, "good-signature");
    expect(await screen.findByText("This wallet does not hold the collectible.")).toBeTruthy();
    expect(screen.getByText("Perk withheld.")).toBeTruthy();
    // The message is spent: the signature step is gone until a new message is asked for.
    expect(screen.queryByRole("textbox", { name: "Signature" })).toBeNull();
    expect(screen.getByText("A sign-in message works once. Sign in again to try again.")).toBeTruthy();
    cleanup();

    const again = open();
    await signIn(again.user, HOLDER, "someone-elses-signature");
    expect(await screen.findByText("The signature is not this wallet's signature of the sign-in message.")).toBeTruthy();
    expect(screen.queryByText("Perk:")).toBeNull();
  });

  test("text that is not an address gets no message, and the error sits beside the field", async () => {
    const { user, claims } = open({}, "/perk");
    const field = screen.getByRole("textbox", { name: "Your wallet" });
    await user.type(field, "hello{Enter}");
    const error = await screen.findByText("That is not a Solana wallet address.");
    expect(field.getAttribute("aria-describedby")).toContain(error.id);
    expect(screen.queryByRole("textbox", { name: "Signature" })).toBeNull();
    expect(claims).toEqual([]);
  });
});

describe("M4-005-S4: with a keyboard", () => {
  test("the page opens on the lookup, or on the perk at /perk, and the arrow keys move between the tabs", async () => {
    const { user } = open();
    const lookupTab = screen.getByRole("tab", { name: "Find a collectible" });
    expect(lookupTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tablist", { name: "What to do" })).toBeTruthy();
    lookupTab.focus();
    await user.keyboard("{ArrowRight}");
    await waitFor(() => expect(screen.getByRole("tab", { name: "Claim the perk" }).getAttribute("aria-selected")).toBe("true"));
    expect(screen.getByRole("textbox", { name: "Your wallet" })).toBeTruthy();
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(lookupTab.getAttribute("aria-selected")).toBe("true"));
    cleanup();

    open({}, "/perk");
    expect(screen.getByRole("tab", { name: "Claim the perk" }).getAttribute("aria-selected")).toBe("true");
  });

  test("a lookup can be done without a mouse, and its result is in a status region that does not take focus", async () => {
    const { user } = open();
    const field = screen.getByRole("textbox", { name: "Wallet address" });
    field.focus();
    await user.keyboard(`${HOLDER}{Enter}`);
    const result = await screen.findByText("1 collectible from this drop:");
    expect(result.closest('[role="status"]')).toBeTruthy();
    expect(document.activeElement === field || document.activeElement?.getAttribute("data-slot") === "button").toBe(true);
  });

});

describe("for an agent, through UI SDK's bridge", () => {
  test("every control has a name, and a lookup and a claim can be done by those names", async () => {
    const { claims } = open();
    await screen.findByText("1.077310120 SOL");
    const controls = () => agent.snapshot().filter((entry) => !entry.offPage && entry.component !== "more");
    const names = () => controls().map((entry) => entry.label);
    for (const entry of controls()) expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    expect(names()).toEqual(expect.arrayContaining(["Wallet address", "Look up", "What to do"]));

    const looked = await agent.act({
      steps: [
        { ref: "Wallet address", action: "setValue", args: [HOLDER] },
        { ref: "Look up", action: "press" },
      ],
    });
    expect(looked.ok, looked.error?.message).toBe(true);
    expect(await screen.findByText("1 collectible from this drop:")).toBeTruthy();

    const tabs = controls().find((entry) => entry.label === "What to do");
    const perkTab = tabs?.items?.find((item) => item.label === "Claim the perk");
    const asked = await agent.act({
      steps: [
        { ref: "What to do", action: "setValue", args: [perkTab?.value] },
        { ref: "Your wallet", action: "setValue", args: [HOLDER] },
        { ref: "Get sign-in message", action: "press" },
      ],
    });
    expect(asked.ok, asked.error?.message).toBe(true);
    await screen.findByRole("heading", { name: "Sign this message with that wallet" });
    for (const entry of controls()) expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    expect(names()).toEqual(expect.arrayContaining(["Your wallet", "Get sign-in message", "Signature", "Show my perk"]));

    const claimed = await agent.act({
      steps: [
        { ref: "Signature", action: "setValue", args: ["good-signature"] },
        { ref: "Show my perk", action: "press" },
      ],
    });
    expect(claimed.ok, claimed.error?.message).toBe(true);
    expect(await screen.findByText(/one free coffee/)).toBeTruthy();
    expect(claims).toEqual([{ owner: HOLDER, nonce: "abc123", signature: "good-signature" }]);
  });
});
