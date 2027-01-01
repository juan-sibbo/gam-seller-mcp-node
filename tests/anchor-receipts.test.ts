import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { TsaAnchorSink } from "../src/audit/anchor-tsa.js";
import { S3ObjectLockAnchorSink } from "../src/audit/anchor-s3.js";
import type { AnchorRecord, AnchorSink } from "../src/audit/anchor.js";
import { setStateGuard } from "../src/state-guard.js";

// The TSA and S3 sinks keep a local JSONL log of what the external store already accepted. No
// network: the TSA fetch and the S3 putter are doubles that count submissions.

const HASH = "c".repeat(64);
const GRANTED = Buffer.from([0x30, 0x05, 0x30, 0x03, 0x02, 0x01, 0x00]);
const rec = (seq: number): AnchorRecord => ({ seq, head_hash: HASH, timestamp: "2026-01-01T00:00:00.000Z" });

interface Backend {
  sink: (recordsPath: string, receiptsPath: string) => AnchorSink;
  submissions: () => number;
}

function tsaBackend(): Backend {
  const fetchImpl = vi.fn(async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => GRANTED.buffer.slice(GRANTED.byteOffset, GRANTED.byteOffset + GRANTED.byteLength),
  }));
  return {
    sink: (recordsPath, tokensPath) =>
      new TsaAnchorSink({
        tsaUrl: "https://tsa.example/tsr",
        recordsPath,
        tokensPath,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    submissions: () => fetchImpl.mock.calls.length,
  };
}

function s3Backend(): Backend {
  const put = vi.fn(async () => undefined);
  return {
    sink: (recordsPath, manifestPath) => new S3ObjectLockAnchorSink({ putter: { put }, recordsPath, manifestPath }),
    submissions: () => put.mock.calls.length,
  };
}

describe.each([
  ["TSA tokens", tsaBackend],
  ["S3 manifest", s3Backend],
])("submission log: %s", (_name, makeBackend) => {
  let dir: string;
  let recordsPath: string;
  let receiptsPath: string;
  const lines = () => readFileSync(receiptsPath, "utf-8").split("\n").filter((l) => l !== "");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anchor-receipts-"));
    recordsPath = join(dir, "records.jsonl");
    receiptsPath = join(dir, "receipts.jsonl");
    writeFileSync(recordsPath, [0, 1, 2].map((s) => JSON.stringify(rec(s)) + "\n").join(""));
  });
  afterEach(() => {
    setStateGuard(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses to open when the log exists but cannot be read", () => {
    mkdirSync(receiptsPath);
    expect(() => makeBackend().sink(recordsPath, receiptsPath)).toThrow(/EISDIR.*fail-closed/);
  });

  it("a damaged line resubmits only its own record and is never joined to the next one", async () => {
    const torn = '{"seq":2,"head_h';
    writeFileSync(receiptsPath, ['{"seq":0}', "not json", '{"seq":1}', torn].join("\n"));
    const backend = makeBackend();
    const sink = backend.sink(recordsPath, receiptsPath);
    sink.readAll();

    await sink.reconcile?.();

    expect(backend.submissions()).toBe(1);
    expect(lines().slice(0, 4)).toEqual(['{"seq":0}', "not json", '{"seq":1}', torn]);
    expect(JSON.parse(lines()[4]).seq).toBe(2);

    const reopened = makeBackend();
    const again = reopened.sink(recordsPath, receiptsPath);
    again.readAll();
    await again.reconcile?.();
    expect(reopened.submissions()).toBe(0);
  });

  it("does not write the log after ownership is lost", async () => {
    const sink = makeBackend().sink(recordsPath, receiptsPath);
    sink.readAll();
    setStateGuard(() => {
      throw new Error("lost");
    });
    await sink.reconcile?.();
    expect(() => readFileSync(receiptsPath)).toThrow(/ENOENT/);
  });
});
