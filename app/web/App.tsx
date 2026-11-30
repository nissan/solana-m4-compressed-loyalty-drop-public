import { Button } from "@ui-sdk/react/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { Field, FieldDescription, FieldError, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { FormEvent, ReactNode } from "react";
import { useEffect, useState } from "react";

import type { Collectible, DropSummary } from "../src/lookup.ts";
import type { Api, Challenge, Held, Result } from "./api.ts";
import type { Outcome } from "./wallet.tsx";
import { WalletSignIn, useSigningWallets } from "./wallet.tsx";

const explorer = (address: string) => `https://explorer.solana.com/address/${address}?cluster=devnet`;

function Address({ value }: { value: string }) {
  return (
    <a className="mono" href={explorer(value)} target="_blank" rel="noreferrer">
      {value}
    </a>
  );
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="facts">
      {rows.map(([term, value]) => (
        <div key={term}>
          <dt>{term}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function CollectibleCard({ item }: { item: Collectible }) {
  return (
    <Facts
      rows={[
        ...(item.image
          ? [["Picture", <img src={item.image} alt={`Picture on the ${item.name} collectible`} />] as [string, ReactNode]]
          : []),
        ["Name", item.name],
        ["Asset", <span className="mono">{item.id}</span>],
        ["Owner", <Address value={item.owner} />],
        ["Collection", <Address value={item.collection} />],
        ["Tree and leaf", <span className="mono">{`${item.tree} #${item.leaf}`}</span>],
        [
          "Can be given away",
          item.soulbound
            ? "No: this card is soulbound. The program refuses to move it to another wallet."
            : "Yes: its holder can transfer it to any wallet.",
        ],
      ]}
    />
  );
}

/** The drop at a glance: what the tree says was minted, and what the cost report says it cost. */
function Summary({ api }: { api: Api }) {
  const [drop, setDrop] = useState<Result<DropSummary> | null>(null);
  useEffect(() => {
    let current = true;
    void api.drop().then((result) => {
      if (current) setDrop(result);
    });
    return () => {
      current = false;
    };
  }, [api]);

  if (!drop) return <p role="status">Reading the drop from the chain…</p>;
  if (!drop.ok) return <p role="alert">{drop.message}</p>;
  const { program, collection, tree, name, minted, brandCanRevoke, cost } = drop.value;
  return (
    <>
      <Facts
        rows={[
          ["Collectible", name],
          ["Made with", program === "v1" ? "Bubblegum v1, the original program" : "Bubblegum V2, the current program"],
          ["Minted", `${minted.toLocaleString("en")} (read from the tree's account)`],
          ["Collection", <Address value={collection} />],
          ["Tree", <Address value={tree} />],
          [
            "The brand can revoke a card",
            brandCanRevoke
              ? "Yes: the collection carries a burn power, so the drop's key can cancel a card without its holder."
              : "No: only a card's holder can burn it.",
          ],
        ]}
      />
      {cost ? (
        <>
          <Facts
            rows={[
              ["Total cost", `${cost.totalSol} SOL`],
              ["Per mint, everything included", `${cost.perMintSol} SOL`],
              ["Creating the collection, tree and config", `${cost.setupDepositsSol} SOL`],
              [`Protocol fee, ${cost.protocolFeePerMintSol} SOL a mint`, `${cost.protocolFeesSol} SOL`],
              [`Network fees, ${cost.mintTransactions.toLocaleString("en")} mint transactions`, `${cost.mintFeesSol} SOL`],
            ]}
          />
          <p className="note">
            {cost.matchesPayerBalance
              ? "The payer's balance fell by exactly the total."
              : `The payer's balance changed by ${cost.payerBalanceChangeSol} SOL, which is not the total.`}
            {cost.sampleProblem && ` Warning: ${cost.sampleProblem}.`}
          </p>
        </>
      ) : (
        <p className="note">No cost report has been made for this drop yet. Run the report command to add one.</p>
      )}
    </>
  );
}

function Lookup({ api }: { api: Api }) {
  const [owner, setOwner] = useState("");
  const [pending, setPending] = useState(false);
  const [answer, setAnswer] = useState<Result<Held> | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (owner.trim() === "") return;
    setPending(true);
    setAnswer(await api.lookup(owner.trim()));
    setPending(false);
  }

  const refused = answer && !answer.ok ? answer.message : null;
  return (
    <form onSubmit={submit} noValidate>
      <Field invalid={refused ? true : undefined}>
        <FieldLabel>Wallet address</FieldLabel>
        <Input
          value={owner}
          onValueChange={(value) => {
            setOwner(value);
            setAnswer(null);
          }}
          required
          autoComplete="off"
          spellCheck={false}
        />
        <FieldDescription>The answer comes from the asset API, not from this page.</FieldDescription>
        {refused && <FieldError match>{refused}</FieldError>}
      </Field>
      <Button type="submit" disabled={pending} focusableWhenDisabled>
        {pending ? "Looking…" : "Look up"}
      </Button>
      <div role="status">
        {answer?.ok &&
          (answer.value.items.length === 0 ? (
            <p>
              {answer.value.searchedAll
                ? "This wallet holds no collectible from this drop."
                : "This wallet holds more assets than could be read, so the search is incomplete."}
            </p>
          ) : (
            <>
              <p>{`${answer.value.items.length} collectible${answer.value.items.length === 1 ? "" : "s"} from this drop:`}</p>
              {answer.value.items.map((item) => (
                <CollectibleCard key={item.id} item={item} />
              ))}
            </>
          ))}
      </div>
    </form>
  );
}

function PerkClaim({ api }: { api: Api }) {
  const walletsFound = useSigningWallets().length > 0;
  const [owner, setOwner] = useState("");
  const [signature, setSignature] = useState("");
  const [pending, setPending] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<(Challenge & { owner: string }) | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  async function start(event: FormEvent) {
    event.preventDefault();
    if (owner.trim() === "") return;
    setPending(true);
    setOutcome(null);
    setChallenge(null);
    const issued = await api.challenge(owner.trim());
    if (issued.ok) setChallenge({ ...issued.value, owner: owner.trim() });
    setRefused(issued.ok ? null : issued.message);
    setSignature("");
    setPending(false);
  }

  async function claim(event: FormEvent) {
    event.preventDefault();
    if (!challenge || signature.trim() === "") return;
    setPending(true);
    const answer = await api.claim({ owner: challenge.owner, nonce: challenge.nonce, signature: signature.trim() });
    setOutcome(answer.ok ? { shown: answer.value } : answer.withheld ? { withheld: answer.message } : { stopped: answer.message });
    // A sign-in message is spent by the first claim, whatever the answer.
    setChallenge(null);
    setPending(false);
  }

  return (
    <>
      <p className="note">
        The perk is shown only to a wallet that holds the collectible and proves it by signing a message.
      </p>
      <WalletSignIn api={api} onOutcome={setOutcome} />

      <Collapsible defaultOpen={!walletsFound}>
        <CollapsibleTrigger>Sign with a key file</CollapsibleTrigger>
        <CollapsiblePanel>
          <form onSubmit={start} noValidate>
            <Field invalid={refused ? true : undefined}>
              <FieldLabel>Your wallet</FieldLabel>
              <Input
                value={owner}
                onValueChange={(value) => {
                  setOwner(value);
                  setRefused(null);
                }}
                required
                autoComplete="off"
                spellCheck={false}
              />
              <FieldDescription>The address of the wallet whose key file you will sign with.</FieldDescription>
              {refused && <FieldError match>{refused}</FieldError>}
            </Field>
            <Button type="submit" disabled={pending} focusableWhenDisabled>
              Get sign-in message
            </Button>
          </form>

          {challenge && (
            <form onSubmit={claim} noValidate>
              <h3 id="sign-heading">Sign this message with that wallet</h3>
              <pre aria-labelledby="sign-heading" tabIndex={0}>
                {challenge.message}
              </pre>
              <p className="note">
                Signing sends no transaction and costs nothing. With a keypair file:{" "}
                <code>WALLET_KEYPAIR=/path/to/wallet.json pnpm run drop sign --message "…"</code>, giving it the
                message above exactly.
              </p>
              <Field>
                <FieldLabel>Signature</FieldLabel>
                <Input value={signature} onValueChange={setSignature} required autoComplete="off" spellCheck={false} />
                <FieldDescription>In base58, as the sign command prints it.</FieldDescription>
              </Field>
              <Button type="submit" disabled={pending} focusableWhenDisabled>
                {pending ? "Checking…" : "Show my perk"}
              </Button>
            </form>
          )}
        </CollapsiblePanel>
      </Collapsible>

      <div role="status">
        {outcome &&
          ("shown" in outcome ? (
            <div className="result shown">
              <p>
                <strong>Perk:</strong> {outcome.shown.perk}
              </p>
              <p className="note">
                Shown because this wallet holds this collectible, proved against the tree&apos;s root on chain:
              </p>
              <CollectibleCard item={outcome.shown.collectible} />
            </div>
          ) : "withheld" in outcome ? (
            <div className="result withheld">
              <p>
                <strong>Perk withheld.</strong> {outcome.withheld}
              </p>
              <p className="note">A sign-in message works once. Sign in again to try again.</p>
            </div>
          ) : (
            <div className="result">
              <p>{outcome.stopped}</p>
            </div>
          ))}
      </div>
    </>
  );
}

export function App({ api, path }: { api: Api; path: string }) {
  return (
    <main>
      <h1>Loyalty drop</h1>
      <p className="note">
        Solana devnet. Compressed collectibles minted to a list of wallets, what that cost, and what a holder can do
        with one.
      </p>
      <section aria-labelledby="drop-heading">
        <h2 id="drop-heading">The drop</h2>
        <Summary api={api} />
      </section>
      <Tabs defaultValue={path === "/perk" ? "perk" : "lookup"}>
        <TabsList aria-label="What to do">
          <TabsTab value="lookup">Find a collectible</TabsTab>
          <TabsTab value="perk">Claim the perk</TabsTab>
        </TabsList>
        <TabsPanel value="lookup">
          <Lookup api={api} />
        </TabsPanel>
        <TabsPanel value="perk">
          <PerkClaim api={api} />
        </TabsPanel>
      </Tabs>
    </main>
  );
}
