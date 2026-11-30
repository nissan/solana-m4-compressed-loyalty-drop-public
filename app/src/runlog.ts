import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";

export type Entry =
  | { t: "start"; listSha256: string; batchSize: number; total: number }
  /** Written and flushed to disk BEFORE the transaction is sent. */
  | { t: "signed"; batch: number; signature: string; lastValidBlockHeight: number }
  | { t: "finalized"; batch: number; signature: string }
  /** Finalized with an on-chain error: the transaction is atomic, so nothing was minted. */
  | { t: "failed"; batch: number; signature: string; error: string }
  /** Never landed and can no longer land: its blockhash is too old. */
  | { t: "expired"; batch: number; signature: string };

export interface Log {
  read(): Entry[];
  append(entry: Entry): void;
}

/** Append-only, one JSON object per line. Each append reaches the disk before it returns. */
export class FileLog implements Log {
  constructor(private readonly path: string) {}

  read(): Entry[] {
    if (!existsSync(this.path)) return [];
    const lines = readFileSync(this.path, "utf8").split("\n");
    const complete = lines.slice(0, -1);
    // A process killed mid-write leaves a last line with no newline. Its
    // transaction was never sent (sending follows the write), so it is dropped.
    return complete.filter((line) => line !== "").map((line) => JSON.parse(line) as Entry);
  }

  append(entry: Entry): void {
    const fd = openSync(this.path, "a");
    try {
      writeSync(fd, JSON.stringify(entry) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

export class MemoryLog implements Log {
  readonly entries: Entry[] = [];
  read(): Entry[] {
    return [...this.entries];
  }
  append(entry: Entry): void {
    this.entries.push(entry);
  }
}
