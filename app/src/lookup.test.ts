import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import type { Umi } from "@metaplex-foundation/umi";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { generateTestAddresses } from "./addresses.js";
import type { AssetSource, Collectible, Server } from "./lookup.js";
import { dasSource, handler, lookup } from "./lookup.js";

const [owner, stranger, collection, otherCollection, tree] = generateTestAddresses(5, "lookup") as [
  string,
  string,
  string,
  string,
  string,
];
const held: Collectible = { id: "asset-1", name: "Loyalty Drop", owner, collection, tree, leaf: 41 };
const SECRET = "https://devnet.helius-rpc.com/?api-key=0123456789abcdef";

const calls: string[] = [];
const source: AssetSource = {
  async collectiblesOf(address) {
    calls.push(address);
    if (address === stranger) throw new Error(`request to ${SECRET} failed, reason: 429`);
    return { items: address === owner ? [held] : [], searchedAll: true };
  },
};

describe("M4-002-S2: the lookup by wallet address", () => {
  test("a wallet that received the drop is shown its collectible with collection and owner", async () => {
    const answer = await lookup(source, ` ${owner} `, () => {});
    expect(answer).toEqual({ status: 200, body: { owner, items: [held], searchedAll: true } });
  });

  test("a wallet that received nothing gets an empty, complete answer", async () => {
    const empty = generateTestAddresses(1, "empty")[0]!;
    expect(await lookup(source, empty, () => {})).toEqual({
      status: 200,
      body: { owner: empty, items: [], searchedAll: true },
    });
  });

  test("text that is not an address is refused before the asset API is asked", async () => {
    calls.length = 0;
    for (const bad of [null, "", "hello", "<script>alert(1)</script>", owner.slice(0, 20)]) {
      expect((await lookup(source, bad, () => {})).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  test("when the asset API fails the caller gets a fixed sentence and the error goes to the operator only", async () => {
    const reported: unknown[] = [];
    const answer = await lookup(source, stranger, (error) => reported.push(error));
    expect(answer.status).toBe(502);
    expect(JSON.stringify(answer.body)).not.toMatch(/helius|api-key|0123456789abcdef|429/);
    expect(reported).toHaveLength(1);
  });
});

describe("reading the asset API", () => {
  const URI = "https://raw.githubusercontent.com/nissan/solana-m4-compressed-loyalty-drop-public/main/metadata/loyalty-drop.json";
  const picture = { uri: URI, image: URI.replace(".json", ".png") };
  const asset = (id: string, group: string, extra: object = {}) => ({
    id,
    burnt: false,
    content: { json_uri: "https://example.com/loyalty-drop.json", metadata: { name: "Loyalty Drop" } },
    ownership: { owner },
    grouping: [{ group_key: "collection", group_value: group }],
    compression: { compressed: true, tree, leaf_id: 41 },
    ...extra,
  });
  const context = (pages: object[][]) =>
    ({
      rpc: {
        getAssetsByOwner: async ({ page }: { page: number }) => ({ items: pages[page - 1] ?? [] }),
      },
    }) as unknown as Umi;

  test("only this drop's live compressed assets are returned", async () => {
    const found = await dasSource(
      context([
        [
          asset("asset-1", collection),
          asset("other-collection", otherCollection),
          asset("burnt", collection, { burnt: true }),
          asset("not-compressed", collection, { compression: { compressed: false, tree, leaf_id: 0 } }),
          asset("no-collection", collection, { grouping: [] }),
        ],
      ]),
      collection,
      null,
    ).collectiblesOf(owner);
    expect(found).toEqual({ items: [held], searchedAll: true });
  });

  test("a wallet with more assets than are read is reported as not fully searched", async () => {
    const full = Array.from({ length: 1_000 }, (_unused, index) => asset(`other-${index}`, otherCollection));
    const found = await dasSource(context(Array<object[]>(10).fill(full)), collection, null).collectiblesOf(owner);
    expect(found).toEqual({ items: [], searchedAll: false });
  });

  test("M4-008: a collectible gets the drop's picture only if it carries the drop's metadata address", async () => {
    const pages = [
      [
        asset("with-picture", collection, { content: { json_uri: URI, metadata: { name: "Loyalty Drop" } } }),
        asset("placeholder", collection),
      ],
    ];
    const withPicture = await dasSource(context(pages), collection, picture).collectiblesOf(owner);
    expect(withPicture.items).toEqual([{ ...held, id: "with-picture", image: picture.image }, { ...held, id: "placeholder" }]);
    const without = await dasSource(context(pages), collection, null).collectiblesOf(owner);
    expect(without.items).toEqual([{ ...held, id: "with-picture" }, { ...held, id: "placeholder" }]);
  });

  test("M4-010: a card the asset API marks non-transferable is shown as soulbound, and no other is", async () => {
    const flagged = (flags: number | undefined) => ({ compression: { compressed: true, tree, leaf_id: 41, flags } });
    const pages = [
      [
        asset("soulbound", collection, flagged(4)),
        asset("soulbound-and-frozen", collection, flagged(6)),
        asset("frozen-only", collection, flagged(2)),
        asset("plain", collection, flagged(0)),
        asset("no-flags", collection, flagged(undefined)),
      ],
    ];
    const found = await dasSource(context(pages), collection, null).collectiblesOf(owner);
    expect(found.items).toEqual([
      { ...held, id: "soulbound", soulbound: true },
      { ...held, id: "soulbound-and-frozen", soulbound: true },
      { ...held, id: "frozen-only" },
      { ...held, id: "plain" },
      { ...held, id: "no-flags" },
    ]);
  });
});

describe("the page's server", () => {
  const summary = {
    program: "v2" as const,
    collection,
    tree,
    name: "Loyalty Drop",
    minted: 7,
    brandCanRevoke: false,
    cost: null,
  };
  let failSummary = false;
  const reported: unknown[] = [];
  const wired: Server = {
    source,
    site: new Map([
      ["/index.html", { type: "text/html; charset=utf-8", body: Buffer.from("<h1>Loyalty drop</h1>") }],
      ["/assets/app.js", { type: "text/javascript; charset=utf-8", body: Buffer.from("console.log(1)") }],
    ]),
    report: (error) => reported.push(error),
    perk: { challenge: () => ({ status: 400, body: { error: "unused" } }), claim: async () => ({ status: 400, body: { error: "unused" } }) },
    summary: async () => {
      if (failSummary) throw new Error(`request to ${SECRET} failed`);
      return summary;
    },
    picture: null,
  };
  const server = createServer(handler(wired));

  test("M4-008: with a picture, the page may load that one address and nothing else from outside", async () => {
    const image = "https://raw.githubusercontent.com/nissan/solana-m4-compressed-loyalty-drop-public/main/metadata/loyalty-drop.png";
    const withPicture = createServer(handler({ ...wired, picture: { uri: image.replace(".png", ".json"), image } }));
    await new Promise<void>((ready) => withPicture.listen(0, "127.0.0.1", ready));
    try {
      const page = await fetch(`http://127.0.0.1:${(withPicture.address() as AddressInfo).port}/`);
      expect(page.headers.get("content-security-policy")).toBe(
        `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: ${image}`,
      );
    } finally {
      withPicture.close();
    }
  });
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
  });

  test("serves the page, answers a lookup, and refuses the rest", async () => {
    for (const path of ["/", "/perk"]) {
      const page = await fetch(`${base}${path}`);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(page.headers.get("content-security-policy")).toBe(
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
      );
      expect(await page.text()).toContain("Loyalty drop");
    }
    const script = await fetch(`${base}/assets/app.js`);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect(await script.text()).toBe("console.log(1)");
    // Only what was read at start can be sent: no path reaches the disk.
    for (const path of ["/assets/../../package.json", "/assets/%2e%2e/%2e%2e/package.json", "/index.html/x"]) {
      expect((await fetch(`${base}${path}`)).status, path).toBe(404);
    }

    const found = await fetch(`${base}/api/lookup?owner=${owner}`);
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({ owner, items: [held], searchedAll: true });

    expect((await fetch(`${base}/api/lookup?owner=nope`)).status).toBe(400);
    expect((await fetch(`${base}/api/lookup`)).status).toBe(400);
    const failed = await fetch(`${base}/api/lookup?owner=${stranger}`);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("api-key");
    expect((await fetch(`${base}/elsewhere`)).status).toBe(404);
    expect((await fetch(`${base}/api/lookup?owner=${owner}`, { method: "POST" })).status).toBe(405);
  });

  test("the drop at a glance is served, and a failed read gives a fixed sentence", async () => {
    expect(await (await fetch(`${base}/api/drop`)).json()).toEqual(summary);
    const before = reported.length;
    failSummary = true;
    const failed = await fetch(`${base}/api/drop`);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toMatch(/api-key|helius/);
    expect(reported).toHaveLength(before + 1);
  });
});
