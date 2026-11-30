import { FEE_PER_TRANSACTION } from "./drop.js";

/** One transaction as the chain recorded it. */
export interface Paid {
  /** The network's transaction fee. */
  feeLamports: bigint;
  /** Everything that left the payer's account in the transaction, fee included. */
  paidLamports: bigint;
  /** Collectibles the transaction minted; 0 for a setup transaction. */
  mints: number;
}

export interface CostInputs {
  /** Collectibles the tree's own account says were minted. */
  minted: number;
  /** The transactions that created the collection and the tree. */
  setup: Paid[];
  /** Mint transactions that finalized without an error. */
  mintTransactions: number;
  /** Mint transactions that finalized with an error: a fee was paid and nothing minted. */
  failedTransactions: number;
  /** Successful mint transactions read back from the chain. */
  samples: Paid[];
  startLamports: bigint;
  endLamports: bigint;
}

export interface CostReport {
  minted: number;
  /**
   * What the two setup transactions took beyond their network fees: the rent
   * deposits for the collection, the tree and its config, and any creation fee.
   */
  setupDepositsSol: string;
  setupFeesSol: string;
  mintTransactions: number;
  failedTransactions: number;
  mintFeesSol: string;
  /** What the Bubblegum program itself charges for each mint. */
  protocolFeePerMintSol: string;
  protocolFeesSol: string;
  totalSol: string;
  /** Everything, rent included, divided by the number minted. */
  perMintSol: string;
  /** What one more mint into this tree costs: its share of a transaction fee plus the protocol fee. */
  perExtraMintSol: string;
  /** Empty when the sampled transactions agree with each other and with the fee this report assumes. */
  sampleProblem: string;
  samples: number;
  /** What left the payer's account while the drop ran. */
  payerBalanceChangeSol: string;
  matchesPayerBalance: boolean;
}

export function sol(lamports: bigint): string {
  const sign = lamports < 0n ? "-" : "";
  const value = lamports < 0n ? -lamports : lamports;
  return `${sign}${value / 1_000_000_000n}.${(value % 1_000_000_000n).toString().padStart(9, "0")}`;
}

export function parseSol(text: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,9}))?$/.exec(text);
  if (!match) throw new Error(`not an amount of SOL: ${text}`);
  return BigInt(match[1]!) * 1_000_000_000n + BigInt((match[2] ?? "").padEnd(9, "0"));
}

export function costReport(inputs: CostInputs): CostReport {
  const sum = (values: bigint[]) => values.reduce((total, value) => total + value, 0n);
  const rent = sum(inputs.setup.map((paid) => paid.paidLamports - paid.feeLamports));
  const setupFees = sum(inputs.setup.map((paid) => paid.feeLamports));
  const mintFees = FEE_PER_TRANSACTION * BigInt(inputs.mintTransactions + inputs.failedTransactions);

  // The protocol fee is not in the client library: it is whatever a mint
  // transaction took from the payer beyond the network fee, per collectible.
  const perMint = inputs.samples.map((paid) => (paid.paidLamports - paid.feeLamports) / BigInt(paid.mints));
  const protocolFeePerMint = perMint[0] ?? 0n;
  const problems: string[] = [];
  if (inputs.samples.length === 0 && inputs.mintTransactions > 0) {
    problems.push("no mint transaction was read back, so the protocol fee is unknown and counted as zero");
  }
  if (inputs.samples.some((paid) => paid.feeLamports !== FEE_PER_TRANSACTION)) {
    problems.push(`a sampled transaction fee was not ${FEE_PER_TRANSACTION} lamports`);
  }
  if (
    perMint.some((fee) => fee !== protocolFeePerMint) ||
    inputs.samples.some((paid) => (paid.paidLamports - paid.feeLamports) % BigInt(paid.mints) !== 0n)
  ) {
    problems.push("sampled transactions paid different protocol fees per mint");
  }
  const protocolFees = protocolFeePerMint * BigInt(inputs.minted);
  const total = rent + setupFees + mintFees + protocolFees;
  const each = (lamports: bigint) =>
    inputs.minted === 0 ? "not minted" : (Number(lamports) / inputs.minted / 1e9).toFixed(9);
  const balanceChange = inputs.startLamports - inputs.endLamports;
  return {
    minted: inputs.minted,
    setupDepositsSol: sol(rent),
    setupFeesSol: sol(setupFees),
    mintTransactions: inputs.mintTransactions,
    failedTransactions: inputs.failedTransactions,
    mintFeesSol: sol(mintFees),
    protocolFeePerMintSol: sol(protocolFeePerMint),
    protocolFeesSol: sol(protocolFees),
    totalSol: sol(total),
    perMintSol: each(total),
    perExtraMintSol: each(FEE_PER_TRANSACTION * BigInt(inputs.mintTransactions) + protocolFees),
    sampleProblem: problems.join("; "),
    samples: inputs.samples.length,
    payerBalanceChangeSol: sol(balanceChange),
    matchesPayerBalance: balanceChange === total,
  };
}

export function formatReport(report: CostReport): string {
  return [
    `Collectibles minted (read from the tree): ${report.minted}`,
    `Paid to create the collection, the tree and its config (rent deposits and any creation fee): ${report.setupDepositsSol} SOL`,
    `Network fees for the two setup transactions: ${report.setupFeesSol} SOL`,
    `Network fees for ${report.mintTransactions} mint transactions and ${report.failedTransactions} failed ones: ${report.mintFeesSol} SOL`,
    `Bubblegum protocol fee, ${report.protocolFeePerMintSol} SOL per mint: ${report.protocolFeesSol} SOL`,
    `Total cost: ${report.totalSol} SOL`,
    `Cost per mint, everything included: ${report.perMintSol} SOL`,
    `Cost of one more mint into this tree: ${report.perExtraMintSol} SOL`,
    report.sampleProblem === ""
      ? `Checked against ${report.samples} mint transactions read back from the chain`
      : `WARNING, the figures above are not reliable: ${report.sampleProblem}`,
    report.matchesPayerBalance
      ? `The payer's balance fell by exactly the total: ${report.payerBalanceChangeSol} SOL`
      : `The payer's balance changed by ${report.payerBalanceChangeSol} SOL, which is NOT the total above: either something else moved funds in or out of the payer during the drop, or a figure above is wrong`,
  ].join("\n");
}
