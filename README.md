# Compressed loyalty drop on Solana

One script that gives a membership card (a compressed NFT) to a list of wallets on Solana devnet, reports what it cost, and lets a holder prove they hold one to unlock a perk. It runs on devnet with play money.

This is Deed #9 of The Solana Deeds, a series of one-day learning builds.

It has a [write-up](https://reddi.tech/blog/solana-m4-compressed-loyalty-drop) and a demo in two parts: [the free way](https://youtu.be/-xl9bsRquUk), about five minutes, and [what the fee buys](https://youtu.be/U9xg5p3yiE4), about six.

## What is here

| Path | What it is |
|---|---|
| `app/src/` | The drop script, its run log, the cost report, the lookup and perk server, and their tests |
| `app/web/` | One browser page, built with React and UI SDK: the drop at a glance, a lookup by wallet address, and the perk |
| `app/devnet-drop.json` | The addresses and setup transactions of one recorded devnet drop, which `reproduce` reads back |
| `metadata/` | The metadata file a devnet card named "Loyalty Drop" points to, and its picture. The picture is AI-generated (Z-Image Turbo, run locally) |
| `mise.toml` | The pinned Node and pnpm versions |

Devnet cards carry the address of `metadata/loyalty-drop.json` on this repository's `main` branch, so those two files stay at these paths.

## What it does

- **A drop.** Give it a list of wallet addresses. It creates one collection and one Merkle tree sized to the list, then mints one card to each address. Invalid and repeated addresses are listed and skipped. It uses Metaplex's Bubblegum program, either version: V2 (the default) or the original, with `--program v1`.
- **Restarts are safe.** Each transaction's signature is written to disk before the transaction is sent. After a crash, the next run asks the chain about every logged signature and signs a batch again only once its earlier transaction has failed or can no longer land. No address is minted twice.
- **A cost report in SOL**, read from the chain, not estimated.
- **A perk.** A holder proves they control a wallet by signing a one-time message, which sends no transaction. The server proves the card against the tree's root on chain before it shows the perk.
- **Give and revoke.** `give` lets a holder hand a card to another wallet. `revoke` has the key that made the drop try to burn a card someone else holds. On the original Bubblegum the program refuses.
- **Soulbound, revocable cards.** `drop --soulbound` (V2 only) mints each card and marks it non-transferable in the same transaction, under a collection with permanent freeze and burn powers. Its holder cannot hand it on; the drop's key can revoke it.

### What it cost on devnet

| 10,000 cards, in SOL | Bubblegum V2 | Bubblegum v1 |
|---|---|---|
| Creating the collection, the tree and its config (rent deposits) | 0.164790120 | 0.180373040 |
| Bubblegum protocol fee: 0.00009 a card on V2, nothing on v1 | 0.900000000 | 0.000000000 |
| Network fees | 0.012520000 | 0.016690000 |
| **Total** | **1.077310120** | **0.197063040** |

A soulbound drop of 32 cards on V2 cost 0.016359440 SOL. In each run the payer's balance fell by exactly the total.

## Run it

You need Git and [mise](https://mise.jdx.dev), which installs the pinned Node and pnpm from `mise.toml`. Without mise, install Node 22.23.5 and pnpm 12.23.0 some other way; any other Node major is refused.

### 1. Build and test, with no network and no key

```sh
mise trust && mise install
cd app
pnpm install --frozen-lockfile
pnpm run ci        # typecheck, build the program and the page, the tests, then start the built program once
```

The tests run the whole drop against a chain held in memory, including a kill at every write to the log.

### 2. Read the recorded devnet drop back (free)

This needs a devnet RPC that serves the asset API (DAS). The public devnet RPC does not; a free Helius key does.

```sh
export SOLANA_RPC_URL='https://devnet.helius-rpc.com/?api-key=YOUR_KEY'
pnpm run reproduce
```

It regenerates the 10,000 addresses, checks the two setup transactions are finalized, reads the tree's own count, counts the collection in the asset API, and checks that the first, middle and last wallet each hold exactly one card. It ends with `REPRODUCED` or `NOT REPRODUCED`.

### 3. Run a small drop of your own (about 0.011 devnet SOL for 8 wallets)

```sh
export DEVNET_PAYER_KEYPAIR=/path/to/a-funded-devnet-keypair.json
pnpm run reproduce --fresh 8
```

### 4. The page, and a drop from your own list

```sh
pnpm run drop addresses --count 100 --seed any-text --out /tmp/customers.txt
pnpm run drop drop --list /tmp/customers.txt --state /tmp/drop-state \
  --name "Loyalty Drop" --uri https://example.com/loyalty-drop.json --cap-sol 0.2
pnpm run drop report --state /tmp/drop-state
pnpm run drop verify --state /tmp/drop-state --list /tmp/customers.txt
pnpm run drop serve --state /tmp/drop-state        # the page: http://127.0.0.1:8787/
```

`drop` is safe to stop and run again with the same list and state folder. It stops before a transaction that could take spending past `--cap-sol`. The state folder holds addresses and signatures, never a key; keep it outside the repository. `pnpm run drop help` lists every command.

## What this is a snapshot of

Every file here except this README is byte-identical to commit `2d8f5de9d9042551df4ed0efde80ff448766f8be` of the private repository the deed was built in. That commit passed that repository's hosted checks.

Not here: the build journal, the evidence pages, the plan, the agent's instructions, the workflows, the repository's own scripts and the demo video files.

Comments and test names carry labels such as `M4-002-S1` and `D-10`. `M4-002` is an outcome in the private plan, `-S1` one of its scenarios, and `D-10` a recorded decision. They point at nothing public.

The addresses in the source are Metaplex's and Solana's program ids, devnet's genesis hash (and mainnet's, to refuse it), the collection, tree and payer of the recorded devnet drop, and two throwaway devnet test wallets.

## Limits

- Devnet only. The program refuses any other cluster by its genesis hash. No mainnet transaction was signed.
- Not audited. The code was written by an AI coding agent directed by the author, and reviewed by that agent only.
- Nearly all of the 10,000 recipients are generated test addresses nobody holds keys to.
- The soulbound, revocable behaviour was shown on 32 cards. Freezing and royalties are not built.
- The server keeps sign-ins in memory and listens on 127.0.0.1 with no TLS. It is a demonstration, not a deployment.
- The browser-wallet sign-in was tried with one wallet, Solflare in Chromium.
- The cards have no monetary value, and nothing here is financial advice.

MIT licence.
