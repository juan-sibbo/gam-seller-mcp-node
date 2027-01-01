import { describe, it, expect } from "vitest";
import { execFile } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

// Operator CLI state safety, end to end: real processes against real files. Each case gets its own
// temporary data/keys dirs (as containers share one volume, so do these processes). Commands must
// refuse suspect audit state before writing anything, surface persistence failures instead of a
// false success, and anchor where MCP_ANCHOR_SINK says.

const ROOT = resolve(__dirname, "..");
const TSX = ["--import", "tsx"];

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function run(script: string, args: string[], env: NodeJS.ProcessEnv): Promise<Run> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [...TSX, join(ROOT, script), ...args],
      { env, cwd: ROOT, timeout: 50_000 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        done({ code, stdout, stderr });
      }
    );
  });
}

function makeEnv(dataDir: string, keysDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.MCP_ANCHOR_SINK;
  return { ...base, MCP_DATA_DIR: dataDir, MCP_KEYS_DIR: keysDir, ...extra };
}

interface TempCase {
  root: string;
  dataDir: string;
  keysDir: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

function tempCase(): TempCase {
  const root = mkdtempSync(join(tmpdir(), "operator-cli-state-"));
  const dataDir = join(root, "data");
  const keysDir = join(root, "keys");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(keysDir, { recursive: true });
  return {
    root,
    dataDir,
    keysDir,
    env: makeEnv(dataDir, keysDir),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function snapshotDir(root: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const walk = (dir: string, relBase: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".owner.lease") continue;
      const full = join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.set(`${rel}/`, Buffer.from(""));
        walk(full, rel);
      } else if (entry.isFile()) {
        out.set(rel, readFileSync(full));
      }
    }
  };
  if (existsSync(root)) walk(root, "");
  return out;
}

interface StateSnapshot {
  data: Map<string, Buffer>;
  keys: Map<string, Buffer>;
}

function stateSnapshot(c: TempCase): StateSnapshot {
  return { data: snapshotDir(c.dataDir), keys: snapshotDir(c.keysDir) };
}

function expectSameSnapshot(before: StateSnapshot, after: StateSnapshot): void {
  const sameMap = (label: string, a: Map<string, Buffer>, b: Map<string, Buffer>): void => {
    expect([...b.keys()].sort(), `${label} files`).toEqual([...a.keys()].sort());
    for (const [name, bytes] of a) {
      expect(b.get(name)?.equals(bytes), `${label}/${name} bytes`).toBe(true);
    }
  };
  sameMap("data", before.data, after.data);
  sameMap("keys", before.keys, after.keys);
}

interface LedgerEntry {
  seq: number;
  event_class: string;
  request_id?: string;
  payload: Record<string, unknown>;
  hash: string;
}

interface AnchorRecord {
  seq: number;
  head_hash: string;
  timestamp: string;
}

function readLedger(dataDir: string): { entries: LedgerEntry[] } {
  return JSON.parse(readFileSync(join(dataDir, "audit-ledger.json"), "utf-8")) as { entries: LedgerEntry[] };
}

function readAnchorRecords(path: string): AnchorRecord[] {
  return readFileSync(path, "utf-8")
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as AnchorRecord);
}

async function seedValidVolume(c: TempCase, buyerId = "seed-buyer"): Promise<Run> {
  const seeded = await run("src/admin/cli.ts", ["issue-token", buyerId], c.env);
  expect(seeded.code, seeded.stderr).toBe(0);
  return seeded;
}

function tamperLedgerPayload(dataDir: string): void {
  const path = join(dataDir, "audit-ledger.json");
  const file = JSON.parse(readFileSync(path, "utf-8")) as { entries: Array<Record<string, unknown>> };
  const entry = file.entries.find((e) => e["event_class"] === "token_issuance");
  expect(entry, "seed ledger must contain token_issuance").toBeDefined();
  const payload = entry!["payload"] as Record<string, unknown>;
  payload["exp"] = Number(payload["exp"]) + 1;
  writeFileSync(path, JSON.stringify(file, null, 2), "utf-8");
}

describe("operator CLI state safety (real processes, per-case temp dirs)", () => {
  it.concurrent(
    "a1: issue-token as first order seeds genesis, audits and anchors the head",
    async () => {
      const c = tempCase();
      try {
        const r = await run("src/admin/cli.ts", ["issue-token", "pilot-buyer-001"], c.env);
        expect(r.code, r.stderr).toBe(0);
        expect(r.stdout.trim().split(".")).toHaveLength(3);

        const { entries } = readLedger(c.dataDir);
        const genesis = entries.findIndex(
          (e) => e.event_class === "anchoring" && e.payload["initialization"] === true
        );
        const issuance = entries.findIndex((e) => e.event_class === "token_issuance");
        expect(genesis).toBeGreaterThanOrEqual(0);
        expect(issuance).toBeGreaterThan(genesis);
        expect(entries.some((e) => e.event_class === "restore")).toBe(false);

        const lastEntry = entries[entries.length - 1];
        const anchors = readAnchorRecords(join(c.dataDir, "anchor-records.json"));
        expect(anchors[anchors.length - 1]).toMatchObject({
          seq: lastEntry.seq,
          head_hash: lastEntry.hash,
        });
      } finally {
        c.cleanup();
      }
    },
    60_000
  );

  it.concurrent(
    "a2: revoke-token --jti as first order seeds genesis, audits and anchors the head",
    async () => {
      const c = tempCase();
      try {
        const exp = Date.now() + 3_600_000;
        const r = await run("src/admin/cli.ts", ["revoke-token", "--jti", "jti-first-revoke", String(exp)], c.env);
        expect(r.code, r.stderr).toBe(0);
        expect(r.stdout).toBe("");

        const { entries } = readLedger(c.dataDir);
        const genesis = entries.findIndex(
          (e) => e.event_class === "anchoring" && e.payload["initialization"] === true
        );
        const revocation = entries.findIndex((e) => e.event_class === "token_revocation");
        expect(genesis).toBeGreaterThanOrEqual(0);
        expect(revocation).toBeGreaterThan(genesis);
        expect(entries.some((e) => e.event_class === "restore")).toBe(false);

        const lastEntry = entries[entries.length - 1];
        const anchors = readAnchorRecords(join(c.dataDir, "anchor-records.json"));
        expect(anchors[anchors.length - 1]).toMatchObject({
          seq: lastEntry.seq,
          head_hash: lastEntry.hash,
        });
        const denylist = JSON.parse(readFileSync(join(c.dataDir, "denylist.json"), "utf-8")) as {
          entries: Array<{ jti: string }>;
        };
        expect(denylist.entries.some((e) => e.jti === "jti-first-revoke")).toBe(true);
      } finally {
        c.cleanup();
      }
    },
    60_000
  );

  it.concurrent(
    "b: tampered ledger rejects issue, revoke and dsr restrict without touching data or keys",
    async () => {
      const c = tempCase();
      try {
        await seedValidVolume(c);
        tamperLedgerPayload(c.dataDir);
        const before = stateSnapshot(c);

        const issued = await run("src/admin/cli.ts", ["issue-token", "buyer-x"], c.env);
        expect(issued.code).toBe(1);
        expect(issued.stdout).toBe("");
        expectSameSnapshot(before, stateSnapshot(c));

        const exp = Date.now() + 3_600_000;
        const revoked = await run("src/admin/cli.ts", ["revoke-token", "--jti", "jti-x", String(exp)], c.env);
        expect(revoked.code).toBe(1);
        expect(revoked.stdout).toBe("");
        expectSameSnapshot(before, stateSnapshot(c));

        const dsr = await run("src/dsr/cli.ts", ["restrict", "pilot-buyer-001"], c.env);
        expect(dsr.code).toBe(1);
        expect(dsr.stdout).toBe("");
        expectSameSnapshot(before, stateSnapshot(c));
      } finally {
        c.cleanup();
      }
    },
    60_000
  );

  it.concurrent(
    "c: torn trailing anchor line rejects issue, revoke and dsr restrict with files unchanged",
    async () => {
      const c = tempCase();
      try {
        await seedValidVolume(c);
        const anchorPath = join(c.dataDir, "anchor-records.json");
        const raw = readFileSync(anchorPath, "utf-8");
        expect(raw.trimEnd().includes("\n")).toBe(true);
        writeFileSync(anchorPath, raw.slice(0, raw.length - 5), "utf-8");
        const before = stateSnapshot(c);

        const issued = await run("src/admin/cli.ts", ["issue-token", "buyer-x"], c.env);
        expect(issued.code).toBe(1);
        expect(issued.stdout).toBe("");
        expectSameSnapshot(before, stateSnapshot(c));

        const exp = Date.now() + 3_600_000;
        const revoked = await run("src/admin/cli.ts", ["revoke-token", "--jti", "jti-x", String(exp)], c.env);
        expect(revoked.code).toBe(1);
        expect(revoked.stdout).toBe("");
        expectSameSnapshot(before, stateSnapshot(c));

        const dsr = await run("src/dsr/cli.ts", ["restrict", "pilot-buyer-001"], c.env);
        expect(dsr.code).toBe(1);
        expect(dsr.stdout).toBe("");
        expectSameSnapshot(before, stateSnapshot(c));
      } finally {
        c.cleanup();
      }
    },
    60_000
  );

  it.concurrent(
    "d1: legacy JSON-array anchor is migrated by an accepted order preserving prior records",
    async () => {
      const c = tempCase();
      try {
        await seedValidVolume(c);
        const anchorPath = join(c.dataDir, "anchor-records.json");
        const legacyRecords = readAnchorRecords(anchorPath);
        writeFileSync(anchorPath, JSON.stringify(legacyRecords), "utf-8");

        const r = await run("src/admin/cli.ts", ["issue-token", "second-buyer"], c.env);
        expect(r.code, r.stderr).toBe(0);

        const rawAfter = readFileSync(anchorPath, "utf-8");
        expect(rawAfter.trimStart().startsWith("[")).toBe(false);
        const recordsAfter = readAnchorRecords(anchorPath);
        expect(recordsAfter.slice(0, legacyRecords.length)).toEqual(legacyRecords);
        expect(recordsAfter.length).toBeGreaterThan(legacyRecords.length);
        const { entries } = readLedger(c.dataDir);
        const lastEntry = entries[entries.length - 1];
        expect(recordsAfter[recordsAfter.length - 1]).toMatchObject({
          seq: lastEntry.seq,
          head_hash: lastEntry.hash,
        });
      } finally {
        c.cleanup();
      }
    },
    60_000
  );

  it.concurrent(
    "d2: legacy JSON-array anchor is left byte-for-byte untouched when the ledger is tampered",
    async () => {
      const c = tempCase();
      try {
        await seedValidVolume(c);
        const anchorPath = join(c.dataDir, "anchor-records.json");
        const legacyRecords = readAnchorRecords(anchorPath);
        writeFileSync(anchorPath, JSON.stringify(legacyRecords), "utf-8");
        tamperLedgerPayload(c.dataDir);
        const anchorBefore = readFileSync(anchorPath);
        const before = stateSnapshot(c);

        const r = await run("src/admin/cli.ts", ["issue-token", "second-buyer"], c.env);
        expect(r.code).toBe(1);
        expect(r.stdout).toBe("");
        expect(readFileSync(anchorPath).equals(anchorBefore)).toBe(true);
        expectSameSnapshot(before, stateSnapshot(c));
      } finally {
        c.cleanup();
      }
    },
    60_000
  );

  it.concurrent(
    "a3: a corrupt node key refuses the first order before the volume is initialized",
    async () => {
      const c = tempCase();
      try {
        writeFileSync(join(c.keysDir, "node-rs256.private.jwk.json"), "{", "utf-8");
        const before = stateSnapshot(c);
        const r = await run("src/admin/cli.ts", ["issue-token", "pilot-buyer-001"], c.env);
        expect(r.code).toBe(1);
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain("[keystore]");
        expectSameSnapshot(before, stateSnapshot(c));
      } finally {
        c.cleanup();
      }
    },
    60_000
  );

  it.concurrent(
    "e: ledger save failure exits 1 with empty stdout",
    async () => {
      const c = tempCase();
      try {
        mkdirSync(join(c.dataDir, "audit-ledger.json.tmp"));
        const r = await run("src/admin/cli.ts", ["issue-token", "pilot-buyer-001"], c.env);
        expect(r.code).toBe(1);
        expect(r.stdout).toBe("");
      } finally {
        c.cleanup();
      }
    },
    60_000
  );

  it.concurrent.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "f: denylist save failure reports the token is still valid and writes no revocation event",
    async () => {
      const c = tempCase();
      try {
        await seedValidVolume(c);
        const denylistPath = join(c.dataDir, "denylist.json");
        writeFileSync(denylistPath, JSON.stringify({ entries: [] }), "utf-8");
        chmodSync(denylistPath, 0o400);

        const exp = Date.now() + 3_600_000;
        const r = await run("src/admin/cli.ts", ["revoke-token", "--jti", "jti-denied", String(exp)], c.env);
        expect(r.code).toBe(1);
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain(
          "[revoke] the revocation could not be saved — the token is STILL VALID after a restart. Fix the state directory and retry."
        );
        expect(readLedger(c.dataDir).entries.some((e) => e.event_class === "token_revocation")).toBe(false);
      } finally {
        c.cleanup();
      }
    },
    60_000
  );

  it.concurrent(
    "g: ledger failure after denylist saved reports the audit gap, and retrying succeeds",
    async () => {
      const c = tempCase();
      try {
        await seedValidVolume(c);
        const tmpDir = join(c.dataDir, "audit-ledger.json.tmp");
        mkdirSync(tmpDir);

        const exp = Date.now() + 3_600_000;
        const failed = await run("src/admin/cli.ts", ["revoke-token", "--jti", "jti-retry", String(exp)], c.env);
        expect(failed.code).toBe(1);
        expect(failed.stdout).toBe("");
        expect(failed.stderr).toContain(
          "[revoke] the token is revoked, but its audit record could not be saved — fix the state directory and run the command again."
        );
        const denylist = JSON.parse(readFileSync(join(c.dataDir, "denylist.json"), "utf-8")) as {
          entries: Array<{ jti: string }>;
        };
        expect(denylist.entries.some((e) => e.jti === "jti-retry")).toBe(true);
        expect(readLedger(c.dataDir).entries.some((e) => e.event_class === "token_revocation")).toBe(false);

        rmSync(tmpDir, { recursive: true, force: true });
        const retried = await run("src/admin/cli.ts", ["revoke-token", "--jti", "jti-retry", String(exp)], c.env);
        expect(retried.code, retried.stderr).toBe(0);
        expect(
          readLedger(c.dataDir).entries.some(
            (e) => e.event_class === "token_revocation" && e.request_id === "jti-retry"
          )
        ).toBe(true);
      } finally {
        c.cleanup();
      }
    },
    60_000
  );

  it.concurrent(
    "h: MCP_ANCHOR_SINK custom module receives the anchors and the default file is not created",
    async () => {
      const c = tempCase();
      try {
        const sinkModulePath = join(c.root, "custom-sink.mjs");
        const sinkTarget = join(c.root, "custom-anchors.jsonl");
        writeFileSync(
          sinkModulePath,
          [
            'import { appendFileSync, readFileSync } from "node:fs";',
            'const target = process.env.TEST_ANCHOR_TARGET;',
            'export default function createAnchorSink() {',
            '  return {',
            '    append(record) { appendFileSync(target, JSON.stringify(record) + "\\n"); },',
            '    readAll() {',
            '      try {',
            '        return readFileSync(target, "utf-8").split("\\n").filter(Boolean).map((l) => JSON.parse(l));',
            '      } catch {',
            '        return [];',
            '      }',
            '    },',
            '    isHealthy() { return true; },',
            '  };',
            '}',
            "",
          ].join("\n"),
          "utf-8"
        );
        const env = makeEnv(c.dataDir, c.keysDir, {
          MCP_ANCHOR_SINK: sinkModulePath,
          TEST_ANCHOR_TARGET: sinkTarget,
        });

        const r = await run("src/admin/cli.ts", ["issue-token", "sink-buyer"], env);
        expect(r.code, r.stderr).toBe(0);
        expect(existsSync(join(c.dataDir, "anchor-records.json"))).toBe(false);
        expect(existsSync(sinkTarget)).toBe(true);

        const records = readAnchorRecords(sinkTarget);
        const { entries } = readLedger(c.dataDir);
        const lastEntry = entries[entries.length - 1];
        expect(records[records.length - 1]).toMatchObject({
          seq: lastEntry.seq,
          head_hash: lastEntry.hash,
        });
      } finally {
        c.cleanup();
      }
    },
    60_000
  );

  it.concurrent(
    "i: DSR validates stores before EntitlementStore can migrate dsr-state.json",
    async () => {
      const c = tempCase();
      try {
        await seedValidVolume(c);
        writeFileSync(join(c.dataDir, "intents.json"), "{ not json", "utf-8");
        const dsrStatePath = join(c.dataDir, "dsr-state.json");
        writeFileSync(
          dsrStatePath,
          JSON.stringify({ suppressed: ["legacy-buyer-id"], restricted: [] }),
          "utf-8"
        );
        const before = readFileSync(dsrStatePath);

        const r = await run("src/dsr/cli.ts", ["restrict", "pilot-buyer-001"], c.env);
        expect(r.code).toBe(1);
        expect(r.stdout).toBe("");
        expect(readFileSync(dsrStatePath).equals(before)).toBe(true);
      } finally {
        c.cleanup();
      }
    },
    60_000
  );
});
