import { readFileSync, readdirSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, relative, sep } from "node:path";

import type { Umi } from "@metaplex-foundation/umi";

import { isAddress } from "./addresses.js";
import type { Program } from "./index.js";
import { dasRpc, umi } from "./metaplex.js";
import type { PerkGate } from "./perk.js";
import type { Picture } from "./picture.js";
import type { CostReport } from "./report.js";

/** The bit Bubblegum V2 sets in a leaf's flags when the card can never be transferred. */
const NON_TRANSFERABLE = 4;

export interface Collectible {
  id: string;
  name: string;
  owner: string;
  collection: string;
  tree: string;
  leaf: number;
  /** Present only when the collectible carries the drop's own metadata address and that names a picture. */
  image?: string;
  /**
   * Present only when the asset API says the card is marked non-transferable.
   * For display: a sign-in does not rest on it, because the mark is part of
   * the leaf the proof check hashes.
   */
  soulbound?: true;
}

export interface Found {
  items: Collectible[];
  /** False when the wallet holds more assets than were read: "none found" then means "not searched". */
  searchedAll: boolean;
}

export interface AssetSource {
  collectiblesOf(owner: string): Promise<Found>;
}

const PAGE_SIZE = 1_000;
const MAX_PAGES = 10;

/**
 * The drop's collectibles a wallet holds, as the asset API (DAS) reports them.
 * A collectible gets the drop's picture only if it carries the drop's metadata address.
 */
export function dasSource(context: Umi, collection: string, picture: Picture | null): AssetSource {
  return {
    async collectiblesOf(owner) {
      const items: Collectible[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const list = await dasRpc(context).getAssetsByOwner({ owner: umi.publicKey(owner), limit: PAGE_SIZE, page });
        for (const asset of list.items) {
          const inCollection = asset.grouping.some(
            (group) => group.group_key === "collection" && group.group_value === collection,
          );
          if (!inCollection || !asset.compression.compressed || asset.burnt) continue;
          items.push({
            id: asset.id,
            name: asset.content.metadata.name,
            owner: asset.ownership.owner,
            collection,
            tree: asset.compression.tree,
            leaf: asset.compression.leaf_id,
            ...(picture && asset.content.json_uri === picture.uri ? { image: picture.image } : {}),
            ...(((asset.compression.flags ?? 0) & NON_TRANSFERABLE) !== 0 ? { soulbound: true as const } : {}),
          });
        }
        if (list.items.length < PAGE_SIZE) return { items, searchedAll: true };
      }
      return { items, searchedAll: false };
    },
  };
}

export interface Answer {
  status: number;
  body: { error: string } | (Found & { owner: string });
}

/** The address is checked before the asset API is asked anything. */
export async function lookup(
  source: AssetSource,
  owner: string | null,
  report: (error: unknown) => void,
): Promise<Answer> {
  const address = owner?.trim() ?? "";
  if (!isAddress(address)) return { status: 400, body: { error: "That is not a Solana wallet address." } };
  try {
    return { status: 200, body: { owner: address, ...(await source.collectiblesOf(address)) } };
  } catch (error) {
    // The RPC address carries a key: the caller gets a fixed sentence, never the error.
    report(error);
    return { status: 502, body: { error: "The asset API did not answer. Try again in a moment." } };
  }
}

/** A claim is three short fields; anything longer is not a claim. */
const MAX_BODY_BYTES = 4_096;

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** The built page: every file the server may send, read once at start. Nothing else on disk can be reached. */
export type Site = ReadonlyMap<string, { type: string; body: Buffer }>;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

/** Read the output of `pnpm run build` (Vite's `dist/web`) into memory. */
export function readSite(dir: string): Site {
  const site = new Map<string, { type: string; body: Buffer }>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    site.set(`/${relative(dir, file).split(sep).join("/")}`, {
      type: TYPES[extname(file)] ?? "application/octet-stream",
      body: readFileSync(file),
    });
  }
  if (!site.has("/index.html")) throw new Error(`no built page in ${dir}: run pnpm run build`);
  return site;
}

/** What the page shows about the drop before anyone types anything. */
export interface DropSummary {
  program: Program;
  collection: string;
  tree: string;
  name: string;
  minted: number;
  /** Read from the collection's account: whether the drop's key can burn a card its holder still has. */
  brandCanRevoke: boolean;
  /** Absent until `report` has been run for this drop. */
  cost: CostReport | null;
}

export interface Server {
  source: AssetSource;
  site: Site;
  report: (error: unknown) => void;
  perk: PerkGate;
  summary: () => Promise<DropSummary>;
  /** The one picture the page may load from outside this server, if the drop has one. */
  picture: Picture | null;
}

export function handler({ source, site, report, perk, summary, picture }: Server) {
  // UI SDK adds a small <style> element at run time and draws its icons from data: addresses
  // in its stylesheet, so styles may be inline and images may be data. Scripts may be neither.
  const policy = `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:${picture ? ` ${picture.image}` : ""}`;
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const send = (status: number, type: string, body: string | Buffer) => {
      response.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": policy,
      });
      response.end(body);
    };
    const json = (answer: { status: number; body: object }) =>
      send(answer.status, "application/json; charset=utf-8", JSON.stringify(answer.body));
    // The perk tab is the same page at its own address.
    const file = site.get(url.pathname === "/" || url.pathname === "/perk" ? "/index.html" : url.pathname);

    if (request.method === "POST" && url.pathname === "/api/perk/claim") {
      let body: unknown;
      try {
        body = await jsonBody(request);
      } catch {
        json({ status: 400, body: { error: "A claim is a small JSON object." } });
        return;
      }
      json(await perk.claim(body));
    } else if (request.method !== "GET") send(405, "text/plain; charset=utf-8", "Method not allowed");
    else if (url.pathname === "/api/lookup") json(await lookup(source, url.searchParams.get("owner"), report));
    else if (url.pathname === "/api/perk/challenge") json(perk.challenge(url.searchParams.get("owner")));
    else if (url.pathname === "/api/drop") {
      try {
        json({ status: 200, body: await summary() });
      } catch (error) {
        report(error);
        json({ status: 502, body: { error: "The drop could not be read from the chain. Try again in a moment." } });
      }
    } else if (file) send(200, file.type, file.body);
    else send(404, "text/plain; charset=utf-8", "Not found");
  };
}
