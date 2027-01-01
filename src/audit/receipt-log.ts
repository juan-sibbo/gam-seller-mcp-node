import { readFileSync, appendFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import { assertStateOwned } from "../state-guard.js";

// Local JSONL log of the anchor records an external store (TSA, S3) already accepted, one line per
// submission. It only avoids repeating submissions: the anchor history itself is the local mirror.

// Seqs already submitted. Only a missing file means "none yet"; any other read error fails closed.
// A damaged line (an append cut short by a crash) proves no submission, so it is skipped and its
// record is submitted again on the next cycle.
export function readSubmittedSeqs(path: string): Set<number> {
  const seqs = new Set<number>();
  for (const line of (readLog(path) ?? "").split("\n")) {
    const seq = submittedSeq(line);
    if (seq !== undefined) seqs.add(seq);
  }
  return seqs;
}

// Append one line, on its own line even when the last one was cut short.
export function appendReceipt(path: string, receipt: object): void {
  assertStateOwned();
  const raw = readLog(path);
  const separator = raw !== undefined && raw !== "" && !raw.endsWith("\n") ? "\n" : "";
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, separator + JSON.stringify(receipt) + "\n", "utf-8");
}

function readLog(path: string): string | undefined {
  try {
    return readFileSync(path, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "unknown";
    if (code === "ENOENT") return undefined;
    throw new Error(`[anchor] Cannot read the submission log at ${path} (${code}) — refusing to start (fail-closed)`);
  }
}

function submittedSeq(line: string): number | undefined {
  try {
    const seq = (JSON.parse(line) as { seq?: unknown } | null)?.seq;
    return typeof seq === "number" && Number.isInteger(seq) && seq >= 0 ? seq : undefined;
  } catch {
    return undefined;
  }
}
