// The cluster this deed builds and verifies on. Scripts that sign compare the
// RPC's genesis hash with this before sending anything.
export const NETWORK = "devnet";
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

/**
 * Which Bubblegum instructions a drop is made with. v1 is the original: its
 * trees belong to the SPL compression program, its collections are Token
 * Metadata NFTs, and a mint costs nothing beyond the network fee. V2 keeps its
 * trees in Metaplex's own compression program and its collections in Core, and
 * charges a protocol fee for each mint.
 */
export type Program = "v1" | "v2";
