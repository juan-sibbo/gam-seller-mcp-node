import { describe, it, expect, vi } from "vitest";
import { execFile, spawn, type ChildProcess } from "child_process";
import {
  copyFileSync,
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
import { createHash, randomUUID } from "crypto";
import { decodeJwt, importJWK, type JWK } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { hashBuyerId } from "../src/policy/dsr-state.js";
import { TokenIssuer } from "../src/identity/issuer.js";
import { BUYER_AUD } from "../src/identity/types.js";

// E05-3 — an erased buyer's identity (raw id and pseudonym key) must not come back.
// Real processes against per-case temp dirs. Only CLI, HTTP and files are touched.

vi.setConfig({ maxConcurrency: 4 });

const ROOT = resolve(__dirname, "..");
const TSX = ["--import", "tsx"];
const EXAMPLE_CONFIG_DIR = join(ROOT, "config", "examples", "pilot-publisher");
const BOOT_DEADLINE_MS = 60_000;
const BUYER_A = "pilot-buyer-001"; // granted by the bundled example config
const BUYER_B = "erased-matrix-b";
const NEVER_SEEN = "never-seen-buyer";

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

function makeEnv(dataDir: string, keysDir: string, configDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("MCP_")) delete env[name];
  }
  return {
    ...env,
    MCP_DATA_DIR: dataDir,
    MCP_KEYS_DIR: keysDir,
    MCP_CONFIG_DIR: configDir,
    MCP_HTTP_HOST: "127.0.0.1",
  };
}

interface TempCase {
  root: string;
  dataDir: string;
  keysDir: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

// Empty MCP_CONFIG_DIR: the CLI falls back to the bundled example, as in an npm install.
function tempCase(): TempCase {
  const root = mkdtempSync(join(tmpdir(), "dsr-erased-"));
  const dataDir = join(root, "data");
  const keysDir = join(root, "keys");
  const configDir = join(root, "config");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(keysDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  return {
    root,
    dataDir,
    keysDir,
    env: makeEnv(dataDir, keysDir, configDir),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function createBConfig(c: TempCase): string {
  const dir = join(c.root, "b-config");
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(EXAMPLE_CONFIG_DIR)) {
    if (name.endsWith(".json")) copyFileSync(join(EXAMPLE_CONFIG_DIR, name), join(dir, name));
  }
  setBGranted(dir, true);
  const catalogPath = join(dir, "catalog.json");
  const catalog = JSON.parse(readFileSync(catalogPath, "utf-8")) as {
    buyer_access: Record<string, string[]>;
  };
  catalog.buyer_access[BUYER_B] = [...(catalog.buyer_access[BUYER_A] ?? [])];
  writeFileSync(catalogPath, JSON.stringify(catalog, null, 2), "utf-8");
  return dir;
}

interface EntitlementRow {
  buyer_id: string;
  surfaces: string[];
  scopes: string[];
  phase: string;
}

function setBGranted(dir: string, granted: boolean): void {
  const path = join(dir, "entitlements.json");
  const raw = JSON.parse(readFileSync(path, "utf-8")) as { entitlements: EntitlementRow[] };
  raw.entitlements = raw.entitlements.filter((e) => e.buyer_id !== BUYER_B);
  if (granted) {
    const a = raw.entitlements.find((e) => e.buyer_id === BUYER_A);
    if (!a) throw new Error("example config has no buyer A entitlement");
    raw.entitlements.push({
      buyer_id: BUYER_B,
      surfaces: [...a.surfaces],
      scopes: [...a.scopes],
      phase: a.phase,
    });
  }
  writeFileSync(path, JSON.stringify(raw, null, 2), "utf-8");
}

const statePath = (c: TempCase) => join(c.dataDir, "dsr-state.json");
const ledgerPath = (c: TempCase) => join(c.dataDir, "audit-ledger.json");
const anchorPath = (c: TempCase) => join(c.dataDir, "anchor-records.json");
const keysPath = (c: TempCase) => join(c.dataDir, "pseudonym-keys.json");
const denylistPath = (c: TempCase) => join(c.dataDir, "denylist.json");

interface LedgerEntry {
  seq: number;
  event_class: string;
  buyer_id?: string;
  request_id?: string;
  payload: Record<string, unknown>;
  hash: string;
}

function readLedger(c: TempCase): LedgerEntry[] {
  if (!existsSync(ledgerPath(c))) return [];
  const parsed = JSON.parse(readFileSync(ledgerPath(c), "utf-8")) as { entries: LedgerEntry[] };
  return parsed.entries;
}

function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile() && readFileSync(full, "utf-8").includes(needle)) hits.push(rel);
    }
  };
  walk(dir, "");
  return hits;
}

function keysHasBuyer(c: TempCase, buyerId: string): boolean {
  if (!existsSync(keysPath(c))) return false;
  const parsed = JSON.parse(readFileSync(keysPath(c), "utf-8")) as {
    keys?: Record<string, unknown>;
  };
  return Boolean(parsed.keys && Object.prototype.hasOwnProperty.call(parsed.keys, buyerId));
}

function expectBuyerNotOnDisk(c: TempCase, buyerId: string): void {
  expect(filesContaining(c.dataDir, buyerId), `${buyerId} still on disk`).toEqual([]);
  expect(keysHasBuyer(c, buyerId), `${buyerId} key still in pseudonym-keys.json`).toBe(false);
}

async function allocateFreePort(): Promise<number> {
  return new Promise<number>((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") {
        probe.close();
        fail(new Error("no port"));
        return;
      }
      const { port } = address;
      probe.close(() => done(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface SpawnedNode {
  child: ChildProcess;
  port: number;
  log: () => string;
}

async function startNode(env: NodeJS.ProcessEnv): Promise<SpawnedNode> {
  const port = await allocateFreePort();
  let log = "";
  const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/server.ts"), "--http"], {
    env: { ...env, MCP_HTTP_PORT: String(port) },
    cwd: ROOT,
  });
  child.stderr?.on("data", (d) => (log += String(d)));
  child.stdout?.on("data", (d) => (log += String(d)));
  const deadline = Date.now() + BOOT_DEADLINE_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`node exited before becoming healthy:\n${log}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return { child, port, log: () => log };
    } catch {
      /* not listening yet */
    }
    await sleep(100);
  }
  child.kill("SIGKILL");
  throw new Error(`node did not become healthy within ${BOOT_DEADLINE_MS} ms:\n${log}`);
}

async function waitExit(child: ChildProcess, timeoutMs = BOOT_DEADLINE_MS): Promise<number> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<number>((done, fail) => {
      child.once("exit", (code) => done(code ?? -1));
      if (child.exitCode !== null) {
        done(child.exitCode);
        return;
      }
      timer = setTimeout(() => fail(new Error(`node did not exit within ${timeoutMs} ms`)), timeoutMs);
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function stopNode(node: SpawnedNode): Promise<number> {
  node.child.kill("SIGTERM");
  return waitExit(node.child);
}

async function killNode(node: SpawnedNode | undefined): Promise<void> {
  if (!node) return;
  if (node.child.exitCode === null && node.child.signalCode === null) {
    node.child.kill("SIGKILL");
    await waitExit(node.child).catch(() => undefined);
  }
}

function firstText(result: unknown): string {
  const r = result as { content?: unknown };
  if (!Array.isArray(r.content)) return "";
  const first = r.content[0] as { text?: unknown } | undefined;
  return typeof first?.text === "string" ? first.text : "";
}

interface ToolCallResult {
  isError: boolean;
  code?: string;
  text: string;
}

async function callDiscover(port: number, token: string): Promise<ToolCallResult> {
  const client = new Client({ name: "dsr-erased-test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
  );
  try {
    const res = await client.callTool({
      name: "discover_products",
      arguments: { token, client_request_id: randomUUID() },
    });
    const text = firstText(res);
    let code: string | undefined;
    try {
      const parsed = JSON.parse(text) as { code?: unknown };
      if (typeof parsed.code === "string") code = parsed.code;
    } catch {
      /* not a JSON envelope */
    }
    return { isError: res.isError === true, code, text };
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function issueToken(env: NodeJS.ProcessEnv, buyerId: string): Promise<string> {
  const r = await run("src/admin/cli.ts", ["issue-token", buyerId], env);
  expect(r.code, r.stderr).toBe(0);
  return r.stdout.trim();
}

describe("erased buyer identity stays erased (real processes)", () => {
  it.concurrent(
    "V1: token issued before suppression is denied and the buyer is not on disk",
    async () => {
      const c = tempCase();
      let node: SpawnedNode | undefined;
      try {
        const token = await issueToken(c.env, BUYER_A);
        const suppressed = await run("src/dsr/cli.ts", ["suppress", BUYER_A], c.env);
        expect(suppressed.code, suppressed.stderr).toBe(0);

        node = await startNode(c.env);
        const res = await callDiscover(node.port, token);
        expect(res.isError).toBe(true);
        expect(res.code, res.text).toBe("AUTH_FAILED");
        const code = await stopNode(node);
        node = undefined;
        expect(code).toBe(0);
        expectBuyerNotOnDisk(c, BUYER_A);
      } finally {
        await killNode(node);
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "V4: revoking an erased buyer's token audits no buyer_id and keeps the buyer off disk",
    async () => {
      const c = tempCase();
      try {
        const token = await issueToken(c.env, BUYER_A);
        const suppressed = await run("src/dsr/cli.ts", ["suppress", BUYER_A], c.env);
        expect(suppressed.code, suppressed.stderr).toBe(0);

        const revoked = await run("src/admin/cli.ts", ["revoke-token", token], c.env);
        expect(revoked.code, revoked.stderr).toBe(0);

        const jti = decodeJwt(token).jti;
        expect(typeof jti).toBe("string");
        const denylist = JSON.parse(readFileSync(denylistPath(c), "utf-8")) as {
          entries: Array<{ jti: string; expiresAt: number }>;
        };
        expect(denylist.entries.some((e) => e.jti === jti)).toBe(true);

        const revocations = readLedger(c).filter((e) => e.event_class === "token_revocation");
        expect(revocations.length).toBeGreaterThan(0);
        const last = revocations[revocations.length - 1]!;
        expect(last.buyer_id).toBeUndefined();
        expect(last.payload["buyer_id"]).toBeUndefined();
        expectBuyerNotOnDisk(c, BUYER_A);
      } finally {
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "V3: issuing a token for an erased buyer fails without touching audit or key files",
    async () => {
      const c = tempCase();
      try {
        await issueToken(c.env, BUYER_A);
        const suppressed = await run("src/dsr/cli.ts", ["suppress", BUYER_A], c.env);
        expect(suppressed.code, suppressed.stderr).toBe(0);

        const ledgerBefore = readFileSync(ledgerPath(c));
        const anchorBefore = readFileSync(anchorPath(c));
        const keysBefore = readFileSync(keysPath(c));

        const r = await run("src/admin/cli.ts", ["issue-token", BUYER_A], c.env);
        expect(r.code, r.stderr).toBe(1);
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain("erased");
        expect(readFileSync(ledgerPath(c)).equals(ledgerBefore), "ledger bytes changed").toBe(true);
        expect(readFileSync(anchorPath(c)).equals(anchorBefore), "anchor bytes changed").toBe(true);
        expect(readFileSync(keysPath(c)).equals(keysBefore), "pseudonym-keys bytes changed").toBe(true);
      } finally {
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "V5: export of an erased or never-seen buyer is null/empty and leaves the key store untouched",
    async () => {
      const c = tempCase();
      try {
        await issueToken(c.env, BUYER_A);
        const suppressed = await run("src/dsr/cli.ts", ["suppress", BUYER_A], c.env);
        expect(suppressed.code, suppressed.stderr).toBe(0);
        const keysBefore = readFileSync(keysPath(c));

        for (const buyer of [BUYER_A, NEVER_SEEN]) {
          const r = await run("src/dsr/cli.ts", ["export", buyer], c.env);
          expect(r.code, r.stderr).toBe(0);
          const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
          expect(parsed["pseudonym"]).toBeNull();
          expect(parsed["hot_ledger_entries"]).toEqual([]);
          expect(parsed["archived_entries"]).toEqual([]);
          expect(
            readFileSync(keysPath(c)).equals(keysBefore),
            `pseudonym-keys bytes changed after export of ${buyer}`
          ).toBe(true);
        }
      } finally {
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "V8: a restricted buyer stays denied with and without the operator config grant",
    async () => {
      const c = tempCase();
      let node: SpawnedNode | undefined;
      try {
        const configDir = createBConfig(c);
        const env = makeEnv(c.dataDir, c.keysDir, configDir);
        const token = await issueToken(env, BUYER_B);
        const restricted = await run("src/dsr/cli.ts", ["restrict", BUYER_B], env);
        expect(restricted.code, restricted.stderr).toBe(0);

        setBGranted(configDir, false);
        node = await startNode(env);
        const first = await callDiscover(node.port, token);
        expect(first.isError).toBe(true);
        expect(first.code, first.text).toBe("AUTH_FAILED");
        const firstCode = await stopNode(node);
        node = undefined;
        expect(firstCode).toBe(0);

        setBGranted(configDir, true);
        node = await startNode(env);
        const second = await callDiscover(node.port, token);
        expect(second.isError).toBe(true);
        expect(second.code, second.text).toBe("AUTH_FAILED");
        const secondCode = await stopNode(node);
        node = undefined;
        expect(secondCode).toBe(0);
      } finally {
        await killNode(node);
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "V9: unrestricting while unconfigured denies; restoring the grant lets the buyer in",
    async () => {
      const c = tempCase();
      let node: SpawnedNode | undefined;
      try {
        const configDir = createBConfig(c);
        const env = makeEnv(c.dataDir, c.keysDir, configDir);
        const token = await issueToken(env, BUYER_B);
        const restricted = await run("src/dsr/cli.ts", ["restrict", BUYER_B], env);
        expect(restricted.code, restricted.stderr).toBe(0);

        setBGranted(configDir, false);
        const unrestricted = await run("src/dsr/cli.ts", ["unrestrict", BUYER_B], env);
        expect(unrestricted.code, unrestricted.stderr).toBe(0);

        node = await startNode(env);
        const denied = await callDiscover(node.port, token);
        expect(denied.isError).toBe(true);
        expect(denied.code, denied.text).toBe("AUTH_FAILED");
        const deniedCode = await stopNode(node);
        node = undefined;
        expect(deniedCode).toBe(0);

        setBGranted(configDir, true);
        node = await startNode(env);
        const served = await callDiscover(node.port, token);
        expect(served.isError, served.text).toBe(false);
        const servedCode = await stopNode(node);
        node = undefined;
        expect(servedCode).toBe(0);
      } finally {
        await killNode(node);
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "V2: a JWT minted after suppression with the node key is denied and leaves no identity on disk",
    async () => {
      const c = tempCase();
      let node: SpawnedNode | undefined;
      try {
        await issueToken(c.env, BUYER_A);
        const suppressed = await run("src/dsr/cli.ts", ["suppress", BUYER_A], c.env);
        expect(suppressed.code, suppressed.stderr).toBe(0);

        const jwk = JSON.parse(
          readFileSync(join(c.keysDir, "node-rs256.private.jwk.json"), "utf-8")
        ) as JWK;
        const privateKey = (await importJWK(jwk, "RS256")) as CryptoKey;
        const { token } = await new TokenIssuer(privateKey).issue(BUYER_A, BUYER_AUD);

        node = await startNode(c.env);
        const res = await callDiscover(node.port, token);
        expect(res.isError).toBe(true);
        expect(res.code, res.text).toBe("AUTH_FAILED");
        const code = await stopNode(node);
        node = undefined;
        expect(code).toBe(0);
        expectBuyerNotOnDisk(c, BUYER_A);
      } finally {
        await killNode(node);
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "V7: a hand-written suppression hash denies traffic without emitting the old pseudonym and later shreds",
    async () => {
      const c = tempCase();
      let node: SpawnedNode | undefined;
      try {
        const token = await issueToken(c.env, BUYER_A);
        const digest = createHash("sha256").update(BUYER_A, "utf8").digest("hex");
        writeFileSync(
          statePath(c),
          JSON.stringify({ schema_version: 1, suppressed: [digest], restricted: [] }),
          "utf-8"
        );

        const before = readLedger(c);
        const issuance = before.filter((e) => e.event_class === "token_issuance").pop();
        expect(issuance).toBeDefined();
        expect(typeof issuance!.buyer_id).toBe("string");
        const pseudonym = issuance!.buyer_id!;
        const baseline = before.length;

        node = await startNode(c.env);
        const res = await callDiscover(node.port, token);
        expect(res.isError).toBe(true);
        expect(res.code, res.text).toBe("AUTH_FAILED");
        const code = await stopNode(node);
        node = undefined;
        expect(code).toBe(0);

        const added = readLedger(c).slice(baseline);
        const leaked = added.filter(
          (e) => e.buyer_id === pseudonym || e.payload["buyer_id"] === pseudonym
        );
        expect(leaked, "new ledger events carry the erased pseudonym").toEqual([]);

        const suppressed = await run("src/dsr/cli.ts", ["suppress", BUYER_A], c.env);
        expect(suppressed.code, suppressed.stderr).toBe(0);
        const result = JSON.parse(suppressed.stdout) as { key_shredded?: unknown };
        expect(result.key_shredded).toBe(true);
        expectBuyerNotOnDisk(c, BUYER_A);
      } finally {
        await killNode(node);
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "V6: a legacy raw-id overlay migrates at boot, denies traffic and leaves the buyer off disk",
    async () => {
      const c = tempCase();
      let node: SpawnedNode | undefined;
      try {
        const token = await issueToken(c.env, BUYER_A);
        const suppressed = await run("src/dsr/cli.ts", ["suppress", BUYER_A], c.env);
        expect(suppressed.code, suppressed.stderr).toBe(0);
        const keysAfterShred = readFileSync(keysPath(c));

        writeFileSync(
          statePath(c),
          JSON.stringify({ suppressed: [BUYER_A], restricted: [] }),
          "utf-8"
        );
        writeFileSync(keysPath(c), keysAfterShred);

        node = await startNode(c.env);
        const res = await callDiscover(node.port, token);
        expect(res.isError).toBe(true);
        expect(res.code, res.text).toBe("AUTH_FAILED");
        const code = await stopNode(node);
        node = undefined;
        expect(code).toBe(0);

        expectBuyerNotOnDisk(c, BUYER_A);
        const state = JSON.parse(readFileSync(statePath(c), "utf-8")) as {
          schema_version?: unknown;
          suppressed: string[];
        };
        expect(state.schema_version).toBe(1);
        expect(state.suppressed).toContain(hashBuyerId(BUYER_A));
        expect(readFileSync(statePath(c), "utf-8")).not.toContain(BUYER_A);
      } finally {
        await killNode(node);
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "V10: suppressing A leaves a granted B's pseudonym stable across a served call",
    async () => {
      const c = tempCase();
      let node: SpawnedNode | undefined;
      try {
        const configDir = createBConfig(c);
        const env = makeEnv(c.dataDir, c.keysDir, configDir);
        await issueToken(env, BUYER_A);
        const tokenB = await issueToken(env, BUYER_B);
        const suppressed = await run("src/dsr/cli.ts", ["suppress", BUYER_A], env);
        expect(suppressed.code, suppressed.stderr).toBe(0);

        const jtiB = decodeJwt(tokenB).jti;
        const before = readLedger(c);
        const issuanceB = before.find(
          (e) => e.event_class === "token_issuance" && e.request_id === jtiB
        );
        expect(issuanceB).toBeDefined();
        expect(typeof issuanceB!.buyer_id).toBe("string");
        const pseudonymB = issuanceB!.buyer_id!;
        const baseline = before.length;

        node = await startNode(env);
        const res = await callDiscover(node.port, tokenB);
        expect(res.isError, res.text).toBe(false);
        const code = await stopNode(node);
        node = undefined;
        expect(code).toBe(0);

        const added = readLedger(c).slice(baseline);
        const linked = added.filter(
          (e) => e.buyer_id === pseudonymB || e.payload["buyer_id"] === pseudonymB
        );
        expect(linked.length, "served call must reuse B's token_issuance pseudonym").toBeGreaterThan(0);
      } finally {
        await killNode(node);
        c.cleanup();
      }
    },
    120_000
  );
});
