import type { Collectible, DropSummary } from "../src/lookup.ts";

/**
 * What the server said, or the sentence to show when it said no. `withheld`
 * marks a decision (the perk is refused) apart from a failure (try again).
 */
export type Result<T> = { ok: true; value: T } | { ok: false; message: string; withheld?: true };

export interface Held {
  owner: string;
  items: Collectible[];
  searchedAll: boolean;
}

export interface Challenge {
  message: string;
  nonce: string;
  expires: string;
}

export interface Claim {
  owner: string;
  nonce: string;
  signature: string;
}

export interface Perk {
  perk: string;
  collectible: Collectible;
}

/** Everything the page asks of the server. The tests swap it for a stand-in. */
export interface Api {
  drop(): Promise<Result<DropSummary>>;
  lookup(owner: string): Promise<Result<Held>>;
  challenge(owner: string): Promise<Result<Challenge>>;
  claim(claim: Claim): Promise<Result<Perk>>;
}

async function ask<T>(path: string, init?: RequestInit): Promise<Result<T>> {
  try {
    const response = await fetch(path, init);
    const body: unknown = await response.json();
    if (response.ok) return { ok: true, value: body as T };
    // The server's refusals are sentences meant for the visitor.
    const refusal = body as { error?: string; withheld?: string };
    if (refusal.withheld) return { ok: false, message: refusal.withheld, withheld: true };
    return { ok: false, message: refusal.error ?? "The server refused the request." };
  } catch {
    return { ok: false, message: "The server could not be reached." };
  }
}

export const httpApi: Api = {
  drop: () => ask("/api/drop"),
  lookup: (owner) => ask(`/api/lookup?owner=${encodeURIComponent(owner)}`),
  challenge: (owner) => ask(`/api/perk/challenge?owner=${encodeURIComponent(owner)}`),
  claim: (claim) =>
    ask("/api/perk/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(claim),
    }),
};
