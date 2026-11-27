# Compressed loyalty drop on Solana

One script that gives a compressed collectible (a compressed NFT) to a list of wallets on Solana devnet, reports what it cost, and lets a holder prove they hold one to unlock a perk. It runs on devnet with play money.

This is Deed #9 of The Solana Deeds, a series of one-day learning builds.

**The source is not here yet.** This repository was opened early because the collectible's picture and its metadata file need a public address. The source will be added as a snapshot when the deed is released, with a write-up and a demo.

## What is here now

| File | What it is |
|---|---|
| `metadata/loyalty-drop.json` | The metadata a devnet collectible named "Loyalty Drop" points to |
| `metadata/loyalty-drop.png` | Its picture. AI-generated (Z-Image Turbo, run locally) |

Devnet collectibles carry the address of `metadata/loyalty-drop.json` on this repository's `main` branch, so those two files stay at these paths.

The collectible has no monetary value.

MIT licence.
