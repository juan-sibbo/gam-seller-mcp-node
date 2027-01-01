import { describe, it, expect } from "vitest";
import { spawn, type ChildProcess } from "child_process";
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
import { createServer } from "net";
import { randomUUID } from "crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AuditLedger } from "../src/audit/ledger.js";
import { PseudonymService } from "../src/audit/pseudonym.js";
import { HeadHashAnchor } from "../src/audit/anchor.js";
import { EventClass } from "../src/audit/event.js";

// E03-5 — server state lifecycle: durable boot/open order, boot/shutdown anchors, owner lease
// enforcement at shutdown and on writes, fail-closed rejections before anything is written, and
// interrupted genesis recovery. Real processes with temporary MCP_DATA_DIR / MCP_KEYS_DIR per case.

const ROOT = resolve(__dirname, "..");
const BOOT_DEADLINE_MS = 60_000;
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

let activeNodes = 0;
const waiters: Array<() => void> = [];

async function acquireNodeSlot(): Promise<void> {
  if (activeNodes < 3) {
    activeNodes++;
    return;
  }
  await new Promise<void>((wake) => waiters.push(wake));
}

function releaseNodeSlot(): void {
  const next = waiters.shift();
  if (next) next();
  else activeNodes--;
}

let nextPort = 46_000 + Math.floor(Math.random() * 2_000);
function allocatePort(): number {
  const port = nextPort;
  nextPort = nextPort >= 49_999 ? 46_000 : nextPort + 1;
  return port;
}

async function allocateFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const port = allocatePort();
    const free = await new Promise<boolean>((done) => {
      const probe = createServer();
      probe.once("error", () => done(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
    });
    if (free) return port;
  }
  throw new Error("could not find a free test port");
}

interface SpawnedNode {
  port: number;
  child: ChildProcess;
  exited: Promise<number>;
  log: () => string;
  kill: (signal?: NodeJS.Signals) => void;
}

interface TestCase {
  dataDir: string;
  keysDir: string;
  configDir: string;
  env: NodeJS.ProcessEnv;
  start: () => Promise<SpawnedNode>;
  cleanup: () => Promise<void>;
}

function makeCase(): TestCase {
  const root = mkdtempSync(join(tmpdir(), "server-lifecycle-"));
  const dataDir = join(root, "data");
  const keysDir = join(root, "keys");
  const configDir = join(root, "config");
  mkdirSync(dataDir);
  mkdirSync(keysDir);
  mkdirSync(configDir);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("MCP_")) delete env[name];
  }
  env.MCP_DATA_DIR = dataDir;
  env.MCP_KEYS_DIR = keysDir;
  env.MCP_CONFIG_DIR = configDir;
  env.MCP_HTTP_HOST = "127.0.0.1";

  const children: SpawnedNode[] = [];
  const start = async (): Promise<SpawnedNode> => {
    await acquireNodeSlot();
    const port = await allocateFreePort();
    let log = "";
    const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/server.ts"), "--http"], {
      env: { ...env, MCP_HTTP_PORT: String(port) },
      cwd: ROOT,
    });
    child.stderr?.on("data", (d) => (log += String(d)));
    child.stdout?.on("data", (d) => (log += String(d)));
    const exited = new Promise<number>((done) => {
      child.once("exit", (code) => {
        releaseNodeSlot();
        done(code ?? -1);
      });
    });
    const node: SpawnedNode = {
      port,
      child,
      exited,
      log: () => log,
      kill: (signal = "SIGTERM") => {
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      },
    };
    children.push(node);
    return node;
  };
  const cleanup = async (): Promise<void> => {
    for (const node of children) {
      if (node.child.exitCode === null && node.child.signalCode === null) {
        node.child.kill("SIGKILL");
        await node.exited.catch(() => undefined);
      }
    }
    rmSync(root, { recursive: true, force: true });
  };
  return { dataDir, keysDir, configDir, env, start, cleanup };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitHealthy(node: SpawnedNode): Promise<void> {
  const deadline = Date.now() + BOOT_DEADLINE_MS;
  while (Date.now() < deadline) {
    if (node.child.exitCode !== null || node.child.signalCode !== null) {
      throw new Error(`node exited before becoming healthy:\n${node.log()}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${node.port}/health`);
      if (res.ok) return;
    } catch {
      /* not listening yet */
    }
    await sleep(100);
  }
  throw new Error(`node did not become healthy within ${BOOT_DEADLINE_MS} ms:\n${node.log()}`);
}

async function waitExit(node: SpawnedNode, timeoutMs = BOOT_DEADLINE_MS): Promise<number> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      node.exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`node did not exit within ${timeoutMs} ms:\n${node.log()}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitToken(node: SpawnedNode): Promise<string> {
  const deadline = Date.now() + BOOT_DEADLINE_MS;
  const jwt = /(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/;
  while (Date.now() < deadline) {
    const match = node.log().match(jwt);
    if (match) return match[1];
    if (node.child.exitCode !== null || node.child.signalCode !== null) {
      throw new Error(`node exited before printing the demo token:\n${node.log()}`);
    }
    await sleep(100);
  }
  throw new Error(`node did not print the demo token within ${BOOT_DEADLINE_MS} ms:\n${node.log()}`);
}

async function buyerTraffic(node: SpawnedNode, token: string): Promise<void> {
  const client = new Client({ name: "lifecycle-buyer", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${node.port}/mcp`)));
  try {
    const res = await client.callTool({
      name: "discover_products",
      arguments: { token, client_request_id: randomUUID() },
    });
    if (res.isError) throw new Error(`discover_products failed: ${JSON.stringify(res.content)}`);
  } finally {
    await client.close().catch(() => undefined);
  }
}

const ledgerPath = (c: TestCase) => join(c.dataDir, "audit-ledger.json");
const anchorPath = (c: TestCase) => join(c.dataDir, "anchor-records.json");
const leasePath = (c: TestCase) => join(c.dataDir, ".owner.lease");

interface LedgerEntry {
  seq: number;
  event_class: string;
  payload: Record<string, unknown>;
  hash: string;
}

interface AnchorRecord {
  seq: number;
  head_hash: string;
  timestamp: string;
}

function readLedgerEntries(c: TestCase): LedgerEntry[] {
  const parsed = JSON.parse(readFileSync(ledgerPath(c), "utf-8")) as { entries: LedgerEntry[] };
  return parsed.entries;
}

function readAnchors(c: TestCase): AnchorRecord[] {
  if (!existsSync(anchorPath(c))) return [];
  const raw = readFileSync(anchorPath(c), "utf-8");
  if (raw.trim() === "") return [];
  if (raw.trimStart().startsWith("[")) return JSON.parse(raw) as AnchorRecord[];
  return raw
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as AnchorRecord);
}

function seedAnchoredLedger(c: TestCase): { headHash: string; seq: number } {
  const ledger = new AuditLedger(ledgerPath(c), new PseudonymService(null));
  ledger.append(EventClass.TOKEN_ISSUANCE, { aud: "seller-mcp-node", exp: 1_893_456_000 }, { request_id: "fixture-jti" });
  const anchor = new HeadHashAnchor(anchorPath(c));
  anchor.anchor(ledger.headHash(), ledger.headSeq());
  return { headHash: ledger.headHash(), seq: ledger.headSeq() };
}

function snapshotDir(dir: string): string[] {
  const rows: string[] = [];
  const walk = (current: string, prefix: string) => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (rel === ".owner.lease") continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        rows.push(`D ${rel}`);
        walk(full, rel);
      } else if (entry.isFile()) {
        rows.push(`F ${rel} ${readFileSync(full).toString("base64")}`);
      } else {
        rows.push(`O ${rel}`);
      }
    }
  };
  walk(dir, "");
  return rows;
}

function replaceLease(c: TestCase): string {
  const raw = JSON.stringify({
    holder_id: randomUUID(),
    kind: "server",
    pid: process.pid + 100_000,
    host: "other-owner-host",
    acquired_at: new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
  });
  writeFileSync(leasePath(c), raw, "utf-8");
  return raw;
}

async function expectRejectedWithoutWrites(c: TestCase, label: string): Promise<void> {
  const dataBefore = snapshotDir(c.dataDir);
  const keysBefore = snapshotDir(c.keysDir);
  const node = await c.start();
  const code = await waitExit(node);
  expect(code, `${label}: exit code\n${node.log()}`).toBe(1);
  expect(node.log(), `${label}: must not start serving`).not.toMatch(/GAM Seller MCP Node started/);
  expect(snapshotDir(c.dataDir), `${label}: data dir must be unchanged`).toEqual(dataBefore);
  expect(snapshotDir(c.keysDir), `${label}: keys dir must be unchanged`).toEqual(keysBefore);
}

describe("server state lifecycle", () => {
  it.concurrent(
    "a) fresh volume gets one initialization ANCHORING and no RESTORE, pinned by the disk anchor",
    async () => {
      const c = makeCase();
      try {
        const node = await c.start();
        await waitHealthy(node);
        node.kill("SIGTERM");
        expect(await waitExit(node)).toBe(0);
        expect(existsSync(leasePath(c))).toBe(false);

        const entries = readLedgerEntries(c);
        expect(entries.filter((e) => e.event_class === EventClass.ANCHORING)).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          seq: 0,
          event_class: EventClass.ANCHORING,
          payload: { initialization: true },
        });
        expect(entries.filter((e) => e.event_class === EventClass.RESTORE)).toHaveLength(0);
        const anchors = readAnchors(c);
        expect(anchors).toHaveLength(1);
        expect(anchors[0].seq).toBe(0);
        expect(anchors[0].head_hash).toBe(entries[0].hash);
      } finally {
        await c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "b) buyer traffic then SIGKILL: next boot verifies and serves after taking over the stale lease",
    async () => {
      const c = makeCase();
      try {
        const first = await c.start();
        await waitHealthy(first);
        const token = await waitToken(first);
        await buyerTraffic(first, token);
        first.kill("SIGKILL");
        await waitExit(first);
        expect(existsSync(leasePath(c))).toBe(true);

        const lease = JSON.parse(readFileSync(leasePath(c), "utf-8")) as Record<string, unknown>;
        lease.heartbeat_at = new Date(Date.now() - 120_000).toISOString();
        writeFileSync(leasePath(c), JSON.stringify(lease), "utf-8");

        const second = await c.start();
        await waitHealthy(second);
        expect(second.log()).toMatch(/Ledger integrity verified on startup/);
        await buyerTraffic(second, token);
        second.kill("SIGTERM");
        expect(await waitExit(second)).toBe(0);
      } finally {
        await c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "c) traffic then SIGTERM: exit 0, lease released, last anchor pins the last ledger entry, restart verifies",
    async () => {
      const c = makeCase();
      try {
        const first = await c.start();
        await waitHealthy(first);
        const token = await waitToken(first);
        await buyerTraffic(first, token);
        first.kill("SIGTERM");
        expect(await waitExit(first)).toBe(0);
        expect(existsSync(leasePath(c))).toBe(false);

        const entries = readLedgerEntries(c);
        const last = entries[entries.length - 1];
        const anchors = readAnchors(c);
        const latest = anchors[anchors.length - 1];
        expect(latest.seq).toBe(last.seq);
        expect(latest.head_hash).toBe(last.hash);

        const second = await c.start();
        await waitHealthy(second);
        expect(second.log()).toMatch(/Ledger integrity verified on startup/);
        await buyerTraffic(second, token);
        second.kill("SIGTERM");
        expect(await waitExit(second)).toBe(0);
      } finally {
        await c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "d1) replaced lease + SIGTERM: exit 1, ledger/anchor bytes untouched, other lease intact",
    async () => {
      const c = makeCase();
      try {
        const node = await c.start();
        await waitHealthy(node);
        const ledgerBefore = readFileSync(ledgerPath(c));
        const anchorBefore = readFileSync(anchorPath(c));
        const otherLease = replaceLease(c);
        node.kill("SIGTERM");
        expect(await waitExit(node)).toBe(1);
        expect(readFileSync(ledgerPath(c)).equals(ledgerBefore)).toBe(true);
        expect(readFileSync(anchorPath(c)).equals(anchorBefore)).toBe(true);
        expect(readFileSync(leasePath(c), "utf-8")).toBe(otherLease);
      } finally {
        await c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "d2) replaced lease + buyer call: process exits 1 without writing",
    async () => {
      const c = makeCase();
      try {
        const node = await c.start();
        await waitHealthy(node);
        const token = await waitToken(node);
        const client = new Client({ name: "lifecycle-buyer", version: "0" });
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${node.port}/mcp`)));
        try {
          const dataBefore = snapshotDir(c.dataDir);
          const keysBefore = snapshotDir(c.keysDir);
          const otherLease = replaceLease(c);
          const pending = client
            .callTool({ name: "discover_products", arguments: { token, client_request_id: randomUUID() } })
            .catch(() => undefined);
          expect(await waitExit(node)).toBe(1);
          // The buyer gets a dropped connection, never an answer built after the loss.
          expect(await Promise.race([pending, sleep(2_000)])).toBeUndefined();
          expect(snapshotDir(c.dataDir)).toEqual(dataBefore);
          expect(snapshotDir(c.keysDir)).toEqual(keysBefore);
          expect(readFileSync(leasePath(c), "utf-8")).toBe(otherLease);
        } finally {
          await client.close().catch(() => undefined);
        }
      } finally {
        await c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "e) fail-closed rejections exit 1 without listening and leave data/keys byte-identical",
    async () => {
      const cases: Array<{ label: string; prepare: (c: TestCase) => void }> = [
        {
          label: "tampered ledger",
          prepare: (c) => {
            seedAnchoredLedger(c);
            const raw = JSON.parse(readFileSync(ledgerPath(c), "utf-8")) as {
              entries: Array<{ payload: Record<string, unknown> }>;
            };
            raw.entries[0].payload = { aud: "forged", exp: 1 };
            writeFileSync(ledgerPath(c), JSON.stringify(raw, null, 2), "utf-8");
          },
        },
        {
          label: "torn anchor",
          prepare: (c) => {
            const first = { seq: 0, head_hash: "a".repeat(64), timestamp: new Date().toISOString() };
            writeFileSync(anchorPath(c), `${JSON.stringify(first)}\n{"seq":1,"head_hash":"tor`, "utf-8");
          },
        },
        {
          label: "ledger without anchor",
          prepare: (c) => {
            const ledger = new AuditLedger(ledgerPath(c), new PseudonymService(null));
            ledger.append(EventClass.TOKEN_ISSUANCE, { jti: "orphan" });
          },
        },
        {
          label: "anchor without ledger",
          prepare: (c) => {
            const anchor = new HeadHashAnchor(anchorPath(c));
            anchor.anchor("b".repeat(64), 0);
          },
        },
        {
          label: "corrupt intents.json with legacy dsr-state.json pending migration",
          prepare: (c) => {
            seedAnchoredLedger(c);
            writeFileSync(join(c.dataDir, "intents.json"), '{"intents":[{"intent_id":"SYNTHETIC_LEAK', "utf-8");
            writeFileSync(
              join(c.dataDir, "dsr-state.json"),
              JSON.stringify({ suppressed: ["legacy-buyer"], restricted: [] }),
              "utf-8"
            );
          },
        },
        {
          // No key file yet: the overlay must be checked before a new key pair is written.
          label: "corrupt dsr-state.json",
          prepare: (c) => {
            seedAnchoredLedger(c);
            writeFileSync(join(c.dataDir, "dsr-state.json"), '{"suppressed":[', "utf-8");
          },
        },
        {
          label: "corrupt denylist.json",
          prepare: (c) => {
            seedAnchoredLedger(c);
            writeFileSync(join(c.dataDir, "denylist.json"), '{"entries":[}', "utf-8");
          },
        },
      ];

      for (const item of cases) {
        const c = makeCase();
        try {
          item.prepare(c);
          await expectRejectedWithoutWrites(c, item.label);
        } finally {
          await c.cleanup();
        }
      }
    },
    180_000
  );

  it.concurrent.skipIf(isRoot)(
    "f1) unpublishable boot anchor (read-only anchor-records.json) exits 1 without listening",
    async () => {
      const c = makeCase();
      try {
        seedAnchoredLedger(c);
        chmodSync(anchorPath(c), 0o400);
        const node = await c.start();
        const code = await waitExit(node);
        expect(code, node.log()).toBe(1);
        expect(node.log()).toMatch(/the boot anchor could not be saved/);
        expect(node.log()).not.toMatch(/GAM Seller MCP Node started/);
      } finally {
        await c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "f2) unpublishable ledger (directory at audit-ledger.json.tmp) exits 1 without listening",
    async () => {
      const c = makeCase();
      try {
        mkdirSync(join(c.dataDir, "audit-ledger.json.tmp"));
        const dataBefore = snapshotDir(c.dataDir);
        const node = await c.start();
        const code = await waitExit(node);
        expect(code, node.log()).toBe(1);
        expect(node.log()).toMatch(/genesis_not_persisted/);
        expect(snapshotDir(c.dataDir)).toEqual(dataBefore);
        expect(node.log()).not.toMatch(/GAM Seller MCP Node started/);
      } finally {
        await c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "g) interrupted genesis is anchored and completed without duplicating the initialization event",
    async () => {
      const c = makeCase();
      try {
        const ledger = new AuditLedger(ledgerPath(c), new PseudonymService(null));
        ledger.append(EventClass.ANCHORING, { initialization: true });
        expect(existsSync(anchorPath(c))).toBe(false);

        const node = await c.start();
        await waitHealthy(node);
        node.kill("SIGTERM");
        expect(await waitExit(node)).toBe(0);

        const entries = readLedgerEntries(c);
        expect(entries.filter((e) => e.event_class === EventClass.ANCHORING)).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          seq: 0,
          event_class: EventClass.ANCHORING,
          payload: { initialization: true },
        });
        expect(entries.filter((e) => e.event_class === EventClass.RESTORE)).toHaveLength(0);
        const anchors = readAnchors(c);
        expect(anchors).toHaveLength(1);
        expect(anchors[0].seq).toBe(0);
        expect(anchors[0].head_hash).toBe(entries[0].hash);
      } finally {
        await c.cleanup();
      }
    },
    120_000
  );
});
