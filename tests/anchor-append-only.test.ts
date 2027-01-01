import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  AppendOnlyFileAnchorSink,
  HeadHashAnchor,
  type AnchorSink,
  type AnchorRecord,
} from "../src/audit/anchor.js";
import { setStateGuard } from "../src/state-guard.js";

// C-08 — the head-hash anchor is the external tamper-evidence for the ledger. Its whole value
// against T-1 (an operator who rewrites the ledger) rests on the anchor being APPEND-ONLY and,
// in production, living in a write-once destination. The pre-fix save() rewrote the entire file
// on every anchor (a JSON array re-serialized), contradicting its own "append-only" doc comment
// and giving a programmatic path that rewrites anchor history. These tests pin: (1) genuine
// append-only bytes on disk, (2) an injectable sink so a cloud WORM store (S3 Object Lock /
// GCS Bucket Lock) is operator config, not a code change, (3) legacy-format migration on first
// append (never on read), (4) tolerance/detection of a torn trailing append, and (5) read and
// write failures fail closed without inventing persisted anchors.

describe("HeadHashAnchor — append-only persistence + WORM sink seam (C-08)", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anchor-append-"));
    path = join(dir, "anchor-records.jsonl");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("is genuinely append-only: a new anchor never rewrites the bytes of prior records", () => {
    const anchor = new HeadHashAnchor(path);
    anchor.anchor("hashA", 0);
    const afterA = readFileSync(path, "utf-8");
    anchor.anchor("hashB", 1);
    const afterB = readFileSync(path, "utf-8");
    // The file after the second anchor must be the first file plus appended bytes — the prefix is
    // byte-identical, proving prior records were never rewritten (the C-08 immutability property).
    expect(afterB.startsWith(afterA)).toBe(true);
    expect(afterB.length).toBeGreaterThan(afterA.length);
  });

  it("round-trips every record across a reload", () => {
    const anchor = new HeadHashAnchor(path);
    anchor.anchor("h0", 0);
    anchor.anchor("h1", 1);
    anchor.anchor("h2", 2);

    const reloaded = new HeadHashAnchor(path);
    expect(reloaded.count()).toBe(3);
    expect(reloaded.latest()?.head_hash).toBe("h2");
    expect(reloaded.all().map((r) => r.seq)).toEqual([0, 1, 2]);
  });

  it("accepts an injectable sink — the seam for a cloud WORM store — routing appends to it", () => {
    const appended: AnchorRecord[] = [];
    const sink: AnchorSink = {
      append: (r) => appended.push(r),
      readAll: () => appended,
      isHealthy: () => true,
    };
    const anchor = new HeadHashAnchor(sink);
    anchor.anchor("h1", 5);
    expect(appended).toHaveLength(1);
    expect(appended[0].head_hash).toBe("h1");
    expect(anchor.latest()?.seq).toBe(5);
    expect(anchor.isPersistenceHealthy()).toBe(true);
  });

  it("reading a legacy JSON-array file never rewrites it (migration waits for the first append)", () => {
    const legacy = [
      { seq: 0, head_hash: "old0", timestamp: "2026-01-01T00:00:00.000Z" },
      { seq: 1, head_hash: "old1", timestamp: "2026-01-02T00:00:00.000Z" },
    ];
    const original = JSON.stringify(legacy, null, 2);
    writeFileSync(path, original, "utf-8");

    const anchor = new HeadHashAnchor(path);
    expect(anchor.count()).toBe(2);
    expect(anchor.latest()?.head_hash).toBe("old1");
    expect(readFileSync(path, "utf-8")).toBe(original);
    expect(readdirSync(dir)).toEqual(["anchor-records.jsonl"]);
  });

  it("migrates a legacy JSON-array anchor file to append-only JSONL on the first append, preserving records", () => {
    const old = { seq: 0, head_hash: "old", timestamp: "2026-01-01T00:00:00.000Z" };
    writeFileSync(path, JSON.stringify([old]) + "\n", "utf-8");

    const anchor = new HeadHashAnchor(path);
    expect(anchor.count()).toBe(1);
    expect(anchor.latest()?.head_hash).toBe("old");
    expect(readFileSync(path, "utf-8")).toContain("["); // load did not migrate

    // The first append migrates atomically, writing the old record(s) plus the new one as JSONL.
    anchor.anchor("new", 1);
    const raw = readFileSync(path, "utf-8");
    const lines = raw.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual(old);
    const second = JSON.parse(lines[1]) as AnchorRecord;
    expect(second.seq).toBe(1);
    expect(second.head_hash).toBe("new");

    const reloaded = new HeadHashAnchor(path);
    expect(reloaded.count()).toBe(2);
    expect(reloaded.latest()?.head_hash).toBe("new");
  });

  it("tolerates a torn trailing line (interrupted append) by returning the valid prefix", () => {
    const anchor = new HeadHashAnchor(path);
    anchor.anchor("h1", 0);
    appendFileSync(path, '{"seq":1,"head_hash":"tor'); // simulate a crash mid-append

    const reloaded = new HeadHashAnchor(path);
    expect(reloaded.count()).toBe(1);
    expect(reloaded.latest()?.head_hash).toBe("h1");
  });

  it("reports a torn trailing line as anchor_torn_tail and read/append keep the bytes unchanged", () => {
    const first = { seq: 0, head_hash: "h1", timestamp: "2026-01-01T00:00:00.000Z" };
    const raw = JSON.stringify(first) + "\n" + '{"seq":1,"head_hash":"tor';
    writeFileSync(path, raw, "utf-8");

    const sink = new AppendOnlyFileAnchorSink(path);
    expect(sink.readAll()).toEqual([first]);
    expect(sink.integrityIssue()).toBe("anchor_torn_tail");
    expect(sink.persistedHead()).toBeUndefined();

    const anchor = new HeadHashAnchor(path);
    expect(anchor.count()).toBe(1);
    anchor.anchor("h2", 1);
    expect(readFileSync(path, "utf-8")).toBe(raw);
    expect(anchor.latest()?.head_hash).toBe("h1"); // unconfirmed record was not kept in memory
    expect(anchor.isPersistenceHealthy()).toBe(false);
  });

  it("reports an invalid line before the end as anchor_corrupt and refuses to write", () => {
    const first = { seq: 0, head_hash: "h1", timestamp: "2026-01-01T00:00:00.000Z" };
    const third = { seq: 2, head_hash: "h3", timestamp: "2026-01-03T00:00:00.000Z" };
    const raw = [JSON.stringify(first), "not-json", JSON.stringify(third)].join("\n") + "\n";
    writeFileSync(path, raw, "utf-8");

    const sink = new AppendOnlyFileAnchorSink(path);
    expect(sink.readAll()).toEqual([first]);
    expect(sink.integrityIssue()).toBe("anchor_corrupt");
    sink.append({ seq: 3, head_hash: "h4", timestamp: "2026-01-04T00:00:00.000Z" });
    expect(readFileSync(path, "utf-8")).toBe(raw);
    expect(sink.isHealthy()).toBe(false);
  });

  it("treats an unparseable legacy array as empty with anchor_corrupt, without touching it", () => {
    const raw = "[{not json";
    writeFileSync(path, raw, "utf-8");
    const sink = new AppendOnlyFileAnchorSink(path);
    expect(sink.readAll()).toEqual([]);
    expect(sink.integrityIssue()).toBe("anchor_corrupt");
    expect(sink.persistedHead()).toBeUndefined();
    expect(readFileSync(path, "utf-8")).toBe(raw);
  });

  it("rejects records with an invalid structure in a legacy array as anchor_corrupt", () => {
    const badRecords = [
      { seq: -1, head_hash: "h", timestamp: "2026-01-01T00:00:00.000Z" },
      { seq: 1.5, head_hash: "h", timestamp: "2026-01-01T00:00:00.000Z" },
      { seq: 0, head_hash: "", timestamp: "2026-01-01T00:00:00.000Z" },
      { seq: 0, head_hash: "h", timestamp: "not-a-date" },
      { seq: 0, head_hash: "h" },
    ];
    for (const rec of badRecords) {
      const legacyRaw = JSON.stringify([rec]);
      writeFileSync(path, legacyRaw, "utf-8");
      const sink = new AppendOnlyFileAnchorSink(path);
      expect(sink.readAll()).toEqual([]);
      expect(sink.integrityIssue()).toBe("anchor_corrupt");
      expect(readFileSync(path, "utf-8")).toBe(legacyRaw);
    }
  });

  it("stops the JSONL diagnostic prefix at a structurally invalid line and flags anchor_corrupt in the middle", () => {
    const valid = { seq: 0, head_hash: "h0", timestamp: "2026-01-01T00:00:00.000Z" };
    const invalid = { seq: 1, head_hash: "", timestamp: "2026-01-02T00:00:00.000Z" };
    const tail = { seq: 2, head_hash: "h2", timestamp: "2026-01-03T00:00:00.000Z" };
    const raw = [JSON.stringify(valid), JSON.stringify(invalid), JSON.stringify(tail)].join("\n") + "\n";
    writeFileSync(path, raw, "utf-8");

    const sink = new AppendOnlyFileAnchorSink(path);
    expect(sink.readAll()).toEqual([valid]);
    expect(sink.integrityIssue()).toBe("anchor_corrupt");
  });

  it("does not treat a complete JSON object without a final newline as an integrity problem", () => {
    const first = { seq: 0, head_hash: "h0", timestamp: "2026-01-01T00:00:00.000Z" };
    writeFileSync(path, JSON.stringify(first), "utf-8");
    const sink = new AppendOnlyFileAnchorSink(path);
    expect(sink.integrityIssue()).toBeNull();
    expect(sink.persistedHead()).toEqual(first);
  });

  it("appends a newline before the new record when a complete JSON object lacks a final newline", () => {
    const first = { seq: 0, head_hash: "h0", timestamp: "2026-01-01T00:00:00.000Z" };
    writeFileSync(path, JSON.stringify(first), "utf-8");

    const anchor = new HeadHashAnchor(path);
    expect(anchor.latest()?.head_hash).toBe("h0");
    anchor.anchor("h1", 1);

    const raw = readFileSync(path, "utf-8");
    const lines = raw.split("\n").filter((l) => l.trim() !== "");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual(first);
    expect((JSON.parse(lines[1]) as AnchorRecord).head_hash).toBe("h1");
    const sink = new AppendOnlyFileAnchorSink(path);
    expect(sink.integrityIssue()).toBeNull();

    const reloaded = new HeadHashAnchor(path);
    expect(reloaded.count()).toBe(2);
  });

  it("fails closed on an unreadable anchor file (only ENOENT means no file)", () => {
    const asDir = join(dir, "anchor-dir");
    mkdirSync(asDir);
    const sink = new AppendOnlyFileAnchorSink(asDir);
    expect(() => sink.readAll()).toThrow(
      /Cannot read anchor records \(EISDIR\) — refusing to start \(fail-closed\)/
    );
    expect(sink.integrityIssue()).toBe("anchor_corrupt");
  });

  it("does not keep the record when the parent path is a file (write failure)", () => {
    const parentFile = join(dir, "blocked");
    const blocked = join(parentFile, "anchor-records.jsonl");
    const anchor = new HeadHashAnchor(blocked);
    expect(anchor.count()).toBe(0);
    writeFileSync(parentFile, "x");

    anchor.anchor("h-blocked", 0);
    expect(anchor.latest()).toBeUndefined();
    expect(anchor.isPersistenceHealthy()).toBe(false);
  });

  it("does not keep the record when the path is a directory (write failure)", () => {
    const asDir = join(dir, "anchor-dir");
    const anchor = new HeadHashAnchor(asDir);
    mkdirSync(asDir);

    anchor.anchor("h-dir", 0);
    expect(anchor.latest()).toBeUndefined();
    expect(anchor.isPersistenceHealthy()).toBe(false);
    expect(readdirSync(asDir)).toEqual([]);
  });

  it("calls assertStateOwned before examining the file and propagates its refusal without writing", () => {
    const anchor = new HeadHashAnchor(path);
    setStateGuard(() => {
      throw new Error("state not owned");
    });
    try {
      expect(() => anchor.anchor("h", 0)).toThrow(/state not owned/);
      expect(existsSync(path)).toBe(false);
      expect(anchor.latest()).toBeUndefined();
    } finally {
      setStateGuard(null);
    }
  });
});
