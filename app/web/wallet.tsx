import type { SolanaSignMessageFeature } from "@solana/wallet-standard-features";
import { SolanaSignMessage } from "@solana/wallet-standard-features";
import { Button } from "@ui-sdk/react/button";
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import type { StandardConnectFeature } from "@wallet-standard/features";
import { StandardConnect } from "@wallet-standard/features";
import { useState, useSyncExternalStore } from "react";

import type { Api, Perk } from "./api.ts";
import { base58 } from "./base58.ts";

/** How a sign-in ended: the perk, the server's refusal, or a stop that decided nothing. */
export type Outcome = { shown: Perk } | { withheld: string } | { stopped: string };

type SigningWallet = Wallet & { features: StandardConnectFeature & SolanaSignMessageFeature };

const registry = getWallets();

function subscribe(changed: () => void): () => void {
  const offRegister = registry.on("register", changed);
  const offUnregister = registry.on("unregister", changed);
  return () => {
    offRegister();
    offUnregister();
  };
}

/** The browser's wallets that can connect and sign a plain message. Extensions announce themselves at any time. */
export function useSigningWallets(): SigningWallet[] {
  const all = useSyncExternalStore(subscribe, registry.get);
  return all.filter(
    (wallet): wallet is SigningWallet => StandardConnect in wallet.features && SolanaSignMessage in wallet.features,
  );
}

/**
 * Ask the server for this wallet's sign-in message, have the wallet sign it,
 * and claim. The wallet shows the text and the person approves it there.
 */
async function signIn(api: Api, wallet: SigningWallet, account: WalletAccount): Promise<Outcome> {
  const issued = await api.challenge(account.address);
  if (!issued.ok) return { stopped: issued.message };
  const message = new TextEncoder().encode(issued.value.message);
  let signed: { signedMessage: Uint8Array; signature: Uint8Array } | undefined;
  try {
    [signed] = await wallet.features[SolanaSignMessage].signMessage({ account, message });
  } catch {
    return { stopped: `${wallet.name} did not sign the message. Nothing was claimed.` };
  }
  if (!signed) return { stopped: `${wallet.name} returned no signature. Nothing was claimed.` };
  // Some wallets wrap the text before signing. The server checks the signature
  // against the exact message it issued, so a wrapped one can never pass.
  if (signed.signedMessage.length !== message.length || signed.signedMessage.some((byte, at) => byte !== message[at])) {
    return {
      stopped: `${wallet.name} signed different text from the sign-in message, so the signature cannot be checked. Nothing was claimed. Use a wallet that signs plain messages, or a key file.`,
    };
  }
  const answer = await api.claim({
    owner: account.address,
    nonce: issued.value.nonce,
    signature: base58(signed.signature),
  });
  if (answer.ok) return { shown: answer.value };
  return answer.withheld ? { withheld: answer.message } : { stopped: answer.message };
}

export function WalletSignIn({ api, onOutcome }: { api: Api; onOutcome: (outcome: Outcome | null) => void }) {
  const wallets = useSigningWallets();
  const [connected, setConnected] = useState<{ wallet: SigningWallet; account: WalletAccount } | null>(null);

  if (wallets.length === 0) {
    return <p className="note">No wallet that can sign a message was found in this browser. Use a key file below.</p>;
  }

  if (!connected || !wallets.includes(connected.wallet)) {
    return (
      <ul className="wallets">
        {wallets.map((wallet) => (
          <li key={wallet.name}>
            <Button
              pendingAnnouncement={`Connecting ${wallet.name}`}
              onClick={async () => {
                onOutcome(null);
                try {
                  const { accounts } = await wallet.features[StandardConnect].connect();
                  const account = accounts[0];
                  if (account) setConnected({ wallet, account });
                  else onOutcome({ stopped: `${wallet.name} shared no account.` });
                } catch {
                  onOutcome({ stopped: `${wallet.name} was not connected.` });
                }
              }}
            >
              Connect {wallet.name}
            </Button>
          </li>
        ))}
      </ul>
    );
  }

  const { wallet, account } = connected;
  return (
    <>
      <p>
        {wallet.name}: <span className="mono">{account.address}</span>
      </p>
      <p className="note">
        Your wallet will show a sign-in message naming this wallet and this drop. Signing it sends no transaction and
        costs nothing.
      </p>
      <div className="row">
        <Button
          data-agent-confirm={`Asks ${wallet.name} to sign the perk sign-in message`}
          pendingAnnouncement="Waiting for your wallet"
          onClick={async () => {
            onOutcome(null);
            onOutcome(await signIn(api, wallet, account));
          }}
        >
          Sign in with {wallet.name}
        </Button>
        <Button
          onClick={() => {
            setConnected(null);
            onOutcome(null);
          }}
        >
          Use another wallet
        </Button>
      </div>
    </>
  );
}
