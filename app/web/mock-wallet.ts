import { getWallets } from "@wallet-standard/app";

import { umi } from "../src/metaplex.ts";
import type { Wallet as KeyFile } from "../src/perk.ts";
import { signMessage } from "../src/perk.ts";

/** What the test wallet does when asked: a real wallet's person can approve, decline, or the wallet can wrap the text. */
export interface MockWallet {
  name: string;
  connects: boolean;
  signs: "plainly" | "declines" | "wraps the text";
  signed: number;
  /** Takes the wallet out of the browser again. */
  remove(): void;
}

/**
 * A Wallet Standard wallet for tests, added to the registry the page reads.
 * Its signatures are real Ed25519 signatures by `key`.
 */
export function addMockWallet(key: KeyFile, name = "Test Wallet", canSignMessages = true): MockWallet {
  const account = {
    address: key.address,
    publicKey: Uint8Array.from(key.secretKey.slice(32)),
    chains: ["solana:devnet"] as const,
    features: ["solana:signMessage"] as const,
  };
  const mock: MockWallet = { name, connects: true, signs: "plainly", signed: 0, remove: () => {} };
  // Real wallets expose no account until the person approves a connection.
  let accounts: (typeof account)[] = [];
  const signing = {
    "solana:signMessage": {
      version: "1.0.0",
      signMessage: async ({ message }: { message: Uint8Array }) => {
        if (mock.signs === "declines") throw new Error("User rejected the request.");
        mock.signed++;
        const text = new TextDecoder().decode(message);
        const signedText = mock.signs === "wraps the text" ? `\u00ffsolana offchain${text}` : text;
        return [
          {
            signedMessage: new TextEncoder().encode(signedText),
            signature: umi.base58.serialize(signMessage(key.secretKey, signedText).signature),
          },
        ];
      },
    },
  };
  mock.remove = getWallets().register({
    name,
    version: "1.0.0",
    icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
    chains: ["solana:devnet"],
    get accounts() {
      return accounts;
    },
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async () => {
          if (!mock.connects) throw new Error("User rejected the request.");
          accounts = [account];
          return { accounts };
        },
      },
      "standard:events": { version: "1.0.0", on: () => () => {} },
      ...(canSignMessages ? signing : {}),
    },
  });
  return mock;
}
