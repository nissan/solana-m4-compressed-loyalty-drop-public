import { type DasApiInterface, dasApi } from "@metaplex-foundation/digital-asset-standard-api";
import {
  MPL_BUBBLEGUM_PROGRAM_ID,
  findTreeConfigPda,
  mintV2,
  mplBubblegum,
} from "@metaplex-foundation/mpl-bubblegum";
import { generateSigner, none, signerIdentity } from "@metaplex-foundation/umi";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { expect, test } from "vitest";

import { DEVNET_GENESIS_HASH, NETWORK } from "./index.js";

// The one scaffold test: every package in the stack line loads together under
// the pinned Node and builds one signed Bubblegum mint transaction. Nothing is
// sent: the endpoint is a closed local port and the blockhash is a placeholder.
// No product behaviour.
test("the pinned Umi, Bubblegum and DAS packages build a signed compressed mint offline", async () => {
  expect(NETWORK).toBe("devnet");
  expect(DEVNET_GENESIS_HASH).toBe("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");

  const umi = createUmi("http://127.0.0.1:1").use(mplBubblegum()).use(dasApi());
  umi.use(signerIdentity(generateSigner(umi)));
  const merkleTree = generateSigner(umi).publicKey;

  const builder = mintV2(umi, {
    merkleTree,
    leafOwner: generateSigner(umi).publicKey,
    metadata: {
      name: "Scaffold",
      uri: "https://example.invalid/scaffold.json",
      sellerFeeBasisPoints: 0,
      collection: none(),
      creators: [],
    },
  });

  const [instruction] = builder.getInstructions();
  expect(builder.getInstructions()).toHaveLength(1);
  expect(instruction!.programId).toBe(MPL_BUBBLEGUM_PROGRAM_ID);
  const [treeConfig] = findTreeConfigPda(umi, { merkleTree });
  expect(instruction!.keys.map((key) => key.pubkey)).toContain(treeConfig);

  const transaction = await builder
    .setBlockhash("11111111111111111111111111111111")
    .buildAndSign(umi);
  expect(transaction.signatures).toHaveLength(1);
  expect(umi.transactions.serialize(transaction).length).toBeLessThanOrEqual(1232);

  expect((umi.rpc as unknown as DasApiInterface).getAsset).toBeTypeOf("function");
});
