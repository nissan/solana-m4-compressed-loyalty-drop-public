import { createRequire } from "node:module";

import type * as Das from "@metaplex-foundation/digital-asset-standard-api";
import type * as Compression from "@metaplex-foundation/mpl-account-compression";
import type * as Bubblegum from "@metaplex-foundation/mpl-bubblegum";
import type * as Core from "@metaplex-foundation/mpl-core";
import type * as TokenMetadata from "@metaplex-foundation/mpl-token-metadata";
import type * as SplCompression from "@metaplex-foundation/spl-account-compression";
import type * as Umi from "@metaplex-foundation/umi";
import type * as UmiDefaults from "@metaplex-foundation/umi-bundle-defaults";

// Bubblegum, Core and the DAS client are published as CommonJS whose exports
// Node cannot see from an `import { name }` (they re-export through a helper),
// so a named import that typechecks and passes under Vitest fails under plain
// Node. Everything Metaplex is loaded here through `require`, which also keeps
// one copy of Umi in the process instead of an ES-module copy beside the
// CommonJS copy the other packages load.
const load = createRequire(import.meta.url);

export const umi = load("@metaplex-foundation/umi") as typeof Umi;
export const umiDefaults = load("@metaplex-foundation/umi-bundle-defaults") as typeof UmiDefaults;
export const bubblegum = load("@metaplex-foundation/mpl-bubblegum") as typeof Bubblegum;
export const compression = load("@metaplex-foundation/mpl-account-compression") as typeof Compression;
export const core = load("@metaplex-foundation/mpl-core") as typeof Core;
export const das = load("@metaplex-foundation/digital-asset-standard-api") as typeof Das;
/** Bubblegum v1 only: its collections are Token Metadata NFTs and its trees belong to the SPL compression program. */
export const tokenMetadata = load("@metaplex-foundation/mpl-token-metadata") as typeof TokenMetadata;
export const splCompression = load("@metaplex-foundation/spl-account-compression") as typeof SplCompression;

/**
 * The DAS plugin adds its methods to `rpc` at run time; its type declaration
 * for that does not reach a NodeNext build, so the type is applied here.
 */
export function dasRpc(context: Umi.Umi): Das.DasApiInterface {
  return context.rpc as unknown as Das.DasApiInterface;
}
