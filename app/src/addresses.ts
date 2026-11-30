import { createHash, createPrivateKey, createPublicKey } from "node:crypto";

import { umi } from "./metaplex.js";

export interface Skipped {
  line: number;
  text: string;
  reason: "invalid" | "duplicate";
}

export interface AddressList {
  /** Valid addresses, first occurrence only, in file order. */
  valid: string[];
  skipped: Skipped[];
  /** Identifies the work: a run log made for one list refuses another. */
  sha256: string;
}

/** A Solana address is 32 bytes written in base58. Nothing is asked of the network. */
export function isAddress(text: string): boolean {
  return umi.isPublicKey(text);
}

/** One address per line. Blank lines and lines starting with `#` are ignored. */
export function parseAddressList(text: string): AddressList {
  const valid: string[] = [];
  const skipped: Skipped[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    if (!isAddress(line)) skipped.push({ line: index + 1, text: line, reason: "invalid" });
    else if (seen.has(line)) skipped.push({ line: index + 1, text: line, reason: "duplicate" });
    else {
      seen.add(line);
      valid.push(line);
    }
  });
  return { valid, skipped, sha256: createHash("sha256").update(valid.join("\n")).digest("hex") };
}

// DER wrapper that turns a 32-byte seed into an Ed25519 private key Node accepts.
export const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

/**
 * Test wallets for a devnet drop: `count` addresses derived from `seed`, the
 * same every time. Only the public halves leave this function, so nobody holds
 * these wallets' keys and nothing sent to them can be moved.
 */
export function generateTestAddresses(count: number, seed: string): string[] {
  const addresses: string[] = [];
  for (let index = 0; index < count; index++) {
    const secret = createHash("sha256").update(`${seed}:${index}`).digest();
    const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, secret]), format: "der", type: "pkcs8" });
    const publicKey = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32);
    addresses.push(umi.publicKey(publicKey));
  }
  return addresses;
}
