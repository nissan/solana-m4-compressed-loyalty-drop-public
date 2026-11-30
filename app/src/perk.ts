import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";

import { PKCS8_ED25519, isAddress } from "./addresses.js";
import type { AssetSource, Collectible } from "./lookup.js";
import { umi } from "./metaplex.js";
import type { Prover } from "./proof.js";

export interface PerkAnswer {
  status: number;
  body:
    | { error: string }
    | { message: string; nonce: string; expires: string }
    | { withheld: string }
    | { perk: string; collectible: Collectible };
}

export interface PerkGate {
  /** A one-time message for this wallet to sign. Signing it sends nothing and costs nothing. */
  challenge(owner: string | null): PerkAnswer;
  /** The perk, if the signature is this wallet's and the tree on chain vouches for its collectible now. */
  claim(body: unknown): Promise<PerkAnswer>;
}

export interface PerkOptions {
  source: AssetSource;
  prover: Prover;
  collection: string;
  perk: string;
  report: (error: unknown) => void;
  now?: () => number;
  nonce?: () => string;
}

/** A sign-in message is good for this long, once. */
export const CHALLENGE_TTL_MS = 5 * 60_000;
/** Unanswered challenges kept at one time; beyond it, new ones wait for old ones to expire. */
export const MAX_OPEN_CHALLENGES = 10_000;

// DER wrapper that turns 32 bytes into an Ed25519 public key Node accepts.
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

/** True when `signature` (base58) is `owner`'s Ed25519 signature over exactly `message`. */
export function signedBy(owner: string, message: string, signature: string): boolean {
  try {
    const bytes = umi.base58.serialize(signature);
    if (bytes.length !== 64) return false;
    const key = createPublicKey({
      key: Buffer.concat([SPKI_ED25519, umi.base58.serialize(owner)]),
      format: "der",
      type: "spki",
    });
    return verify(null, Buffer.from(message, "utf8"), key, bytes);
  } catch {
    return false;
  }
}

/**
 * Sign-in with a wallet message, then a fresh ownership check.
 *
 * The server keeps the exact message it issued. A claim must name a message
 * that is still open, for the same wallet, with that wallet's signature over
 * it. The message is spent on the first claim that names it, whatever the
 * outcome, so a captured signature cannot be used again.
 */
export function perkGate(options: PerkOptions): PerkGate {
  const now = options.now ?? Date.now;
  const nonce = options.nonce ?? (() => randomBytes(16).toString("hex"));
  const open = new Map<string, { owner: string; message: string; expires: number }>();

  return {
    challenge(owner) {
      const address = owner?.trim() ?? "";
      if (!isAddress(address)) return { status: 400, body: { error: "That is not a Solana wallet address." } };
      for (const [key, entry] of open) if (entry.expires <= now()) open.delete(key);
      if (open.size >= MAX_OPEN_CHALLENGES) {
        return { status: 503, body: { error: "Too many sign-ins are waiting. Try again in a few minutes." } };
      }
      const id = nonce();
      const expires = now() + CHALLENGE_TTL_MS;
      const message = [
        "Loyalty drop perk sign-in (Solana devnet)",
        "Signing this proves you control the wallet. It sends no transaction and costs nothing.",
        `Wallet: ${address}`,
        `Collection: ${options.collection}`,
        `Nonce: ${id}`,
        `Expires: ${new Date(expires).toISOString()}`,
      ].join("\n");
      open.set(id, { owner: address, message, expires });
      return { status: 200, body: { message, nonce: id, expires: new Date(expires).toISOString() } };
    },

    async claim(body) {
      const { owner, nonce: id, signature } = (body ?? {}) as Record<string, unknown>;
      if (typeof owner !== "string" || typeof id !== "string" || typeof signature !== "string") {
        return { status: 400, body: { error: "A claim needs owner, nonce and signature." } };
      }
      const entry = open.get(id);
      open.delete(id);
      if (!entry || entry.expires <= now()) {
        return { status: 403, body: { withheld: "This sign-in message has expired or was already used. Start again." } };
      }
      if (entry.owner !== owner || !signedBy(entry.owner, entry.message, signature)) {
        return { status: 403, body: { withheld: "The signature is not this wallet's signature of the sign-in message." } };
      }
      let held: Awaited<ReturnType<AssetSource["collectiblesOf"]>>;
      try {
        held = await options.source.collectiblesOf(entry.owner);
      } catch (error) {
        options.report(error);
        return { status: 502, body: { error: "The asset API did not answer. Try again in a moment." } };
      }
      const collectible = held.items[0];
      if (!collectible) {
        return {
          status: 403,
          body: {
            withheld: held.searchedAll
              ? "This wallet does not hold the collectible."
              : "This wallet holds more assets than could be read, so the collectible was not found.",
          },
        };
      }
      // The asset API's word is not enough: the tree's own account must vouch for this wallet's leaf.
      let proved: boolean;
      try {
        proved = await options.prover.proved(entry.owner, collectible);
      } catch (error) {
        options.report(error);
        return {
          status: 502,
          body: { error: "The collectible could not be checked against the chain. Try again in a moment." },
        };
      }
      if (proved) return { status: 200, body: { perk: options.perk, collectible } };
      return {
        status: 403,
        body: { withheld: "This wallet's collectible could not be proved against the tree on chain." },
      };
    },
  };
}

/** A wallet as a keypair file holds it: 64 numbers, the secret seed then the public key. */
export interface Wallet {
  secretKey: number[];
  address: string;
}

/** A new throwaway wallet, in the form `solana-keygen` writes. */
export function newWallet(): Wallet {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const address = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { secretKey: [...seed, ...address], address: umi.publicKey(address) };
}

/** What a wallet's "sign message" does: an Ed25519 signature over the text, in base58. */
export function signMessage(secretKey: readonly number[], message: string): { address: string; signature: string } {
  if (secretKey.length !== 64) throw new Error("a wallet keypair file holds 64 numbers");
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519, Buffer.from(secretKey.slice(0, 32))]),
    format: "der",
    type: "pkcs8",
  });
  return {
    address: umi.publicKey(Uint8Array.from(secretKey.slice(32))),
    signature: umi.base58.deserialize(sign(null, Buffer.from(message, "utf8"), key))[0],
  };
}
