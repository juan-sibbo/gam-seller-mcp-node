import { describe, it, expect, vi } from "vitest";
import { execFile, spawn, type ChildProcess } from "child_process";
import {
  copyFileSync,
  cpSync,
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
import { decodeJwt } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// E05-7a — operator recovery procedures exercised with real processes.
// Only CLI, HTTP and files are touched; every case uses its own temp dirs.

vi.setConfig({ maxConcurrency: 4 });

const ROOT = resolve(__dirname, "..");
const TSX = ["--import", "tsx"];
const EXAMPLE_CONFIG_DIR = join(ROOT, "config", "examples", "pilot-publisher");
const BOOT_DEADLINE_MS = 60_000;
const BUYER_A = "pilot-buyer-001";
const BUYER_B = "recovery-buyer-b";
const BUYER_C = "recovery-buyer-c";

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
    MCP_REQUIRE_OPERATOR_CONFIG: "1",
    MCP_HTTP_HOST: "127.0.0.1",
  };
}

interface TempCase {
  root: string;
  dataDir: string;
  keysDir: string;
  configDir: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

function tempCase(): TempCase {
  const root = mkdtempSync(join(tmpdir(), "dsr-recovery-"));
  const dataDir = join(root, "data");
  const keysDir = join(root, "keys");
  const configDir = join(root, "config");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(keysDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  for (const name of readdirSync(EXAMPLE_CONFIG_DIR)) {
    if (name.endsWith(".json")) {
      copyFileSync(join(EXAMPLE_CONFIG_DIR, name), join(configDir, name));
    }
  }
  return {
    root,
    dataDir,
    keysDir,
    configDir,
    env: makeEnv(dataDir, keysDir, configDir),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

interface EntitlementRow {
  buyer_id: string;
  surfaces: string[];
  scopes: string[];
  phase: string;
}

function setBuyerGranted(dir: string, buyerId: string, granted: boolean): void {
  const entPath = join(dir, "entitlements.json");
  const raw = JSON.parse(readFileSync(entPath, "utf-8")) as { entitlements: EntitlementRow[] };
  raw.entitlements = raw.entitlements.filter((e) => e.buyer_id !== buyerId);
  if (granted) {
    const a = raw.entitlements.find((e) => e.buyer_id === BUYER_A);
    if (!a) throw new Error("example config has no buyer A entitlement");
    raw.entitlements.push({
      buyer_id: buyerId,
      surfaces: [...a.surfaces],
      scopes: [...a.scopes],
      phase: a.phase,
    });
  }
  writeFileSync(entPath, JSON.stringify(raw, null, 2), "utf-8");

  const catPath = join(dir, "catalog.json");
  const catalog = JSON.parse(readFileSync(catPath, "utf-8")) as {
    buyer_access: Record<string, string[]>;
  };
  if (granted) {
    catalog.buyer_access[buyerId] = [...(catalog.buyer_access[BUYER_A] ?? [])];
  } else {
    delete catalog.buyer_access[buyerId];
  }
  writeFileSync(catPath, JSON.stringify(catalog, null, 2), "utf-8");
}

const statePath = (c: TempCase) => join(c.dataDir, "dsr-state.json");
const keysPath = (c: TempCase) => join(c.dataDir, "pseudonym-keys.json");
const denylistPath = (c: TempCase) => join(c.dataDir, "denylist.json");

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

function copyDataKeys(c: TempCase): string {
  const dir = join(c.root, "copy");
  mkdirSync(dir, { recursive: true });
  cpSync(c.dataDir, join(dir, "data"), { recursive: true });
  cpSync(c.keysDir, join(dir, "keys"), { recursive: true });
  return dir;
}

function restoreCopy(c: TempCase, copyDir: string): void {
  rmSync(c.dataDir, { recursive: true, force: true });
  rmSync(c.keysDir, { recursive: true, force: true });
  cpSync(join(copyDir, "data"), c.dataDir, { recursive: true });
  cpSync(join(copyDir, "keys"), c.keysDir, { recursive: true });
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

interface FailedStart {
  code: number;
  listened: boolean;
  log: string;
}

async function expectStartupFailure(env: NodeJS.ProcessEnv): Promise<FailedStart> {
  const port = await allocateFreePort();
  let log = "";
  const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/server.ts"), "--http"], {
    env: { ...env, MCP_HTTP_PORT: String(port) },
    cwd: ROOT,
  });
  child.stderr?.on("data", (d) => (log += String(d)));
  child.stdout?.on("data", (d) => (log += String(d)));
  let listened = false;
  try {
    const deadline = Date.now() + BOOT_DEADLINE_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          listened = true;
          break;
        }
      } catch {
        /* not listening yet */
      }
      await sleep(100);
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await waitExit(child, 10_000).catch(() => undefined);
    }
    return { code: child.exitCode ?? -1, listened, log };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await waitExit(child).catch(() => undefined);
    }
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
  const client = new Client({ name: "dsr-recovery-test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
  );
  try {
    const res = await client.callTool({
      name: "discover_products",
      arguments: { token, client_request_id: "recovery-" + randomUUID() },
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

interface Status {
  in_config: boolean;
  restricted: boolean;
  erased: boolean;
}

interface ExportJson {
  pseudonym: string | null;
  status?: Status;
}

interface SuppressJson {
  key_shredded: boolean;
  already_erased?: boolean;
}

interface KeyRecordJson {
  key: string;
  created_at: number;
  last_used_at: number;
}

interface KeyStoreJson {
  version: number;
  keys: Record<string, KeyRecordJson>;
}

describe("operator recovery procedures (real processes)", () => {
  it.concurrent(
    "R1: a lost restriction of a buyer absent from the config is reported and recovered",
    async () => {
      const c = tempCase();
      let node: SpawnedNode | undefined;
      try {
        setBuyerGranted(c.configDir, BUYER_B, true);
        const tokenB = await issueToken(c.env, BUYER_B);
        setBuyerGranted(c.configDir, BUYER_B, false);

        const exported1 = await run("src/dsr/cli.ts", ["export", BUYER_B], c.env);
        expect(exported1.code, exported1.stderr).toBe(0);
        const parsed1 = JSON.parse(exported1.stdout) as ExportJson;
        expect(parsed1.status).toEqual({ in_config: false, restricted: false, erased: false });

        const rejected = await run("src/dsr/cli.ts", ["restrict", BUYER_B], c.env);
        expect(rejected.code, rejected.stderr).toBe(4);
        expect(rejected.stderr).toContain("NOT RESTRICTED");
        if (existsSync(statePath(c))) {
          expect(readFileSync(statePath(c), "utf-8")).not.toContain(BUYER_B);
        }

        setBuyerGranted(c.configDir, BUYER_B, true);
        const restricted = await run("src/dsr/cli.ts", ["restrict", BUYER_B], c.env);
        expect(restricted.code, restricted.stderr).toBe(0);

        setBuyerGranted(c.configDir, BUYER_B, false);
        const exported2 = await run("src/dsr/cli.ts", ["export", BUYER_B], c.env);
        expect(exported2.code, exported2.stderr).toBe(0);
        const parsed2 = JSON.parse(exported2.stdout) as ExportJson;
        expect(parsed2.status).toEqual({ in_config: false, restricted: true, erased: false });

        node = await startNode(c.env);
        const deniedNoGrant = await callDiscover(node.port, tokenB);
        expect(deniedNoGrant.isError).toBe(true);
        expect(deniedNoGrant.code, deniedNoGrant.text).toBe("AUTH_FAILED");
        expect(await stopNode(node)).toBe(0);
        node = undefined;

        setBuyerGranted(c.configDir, BUYER_B, true);
        node = await startNode(c.env);
        const deniedGranted = await callDiscover(node.port, tokenB);
        expect(deniedGranted.isError).toBe(true);
        expect(deniedGranted.code, deniedGranted.text).toBe("AUTH_FAILED");
        expect(await stopNode(node)).toBe(0);
        node = undefined;
      } finally {
        await killNode(node);
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "R2: urgent revocation with a damaged dsr-state.json refuses, then recovers from a copy",
    async () => {
      const c = tempCase();
      let node: SpawnedNode | undefined;
      try {
        setBuyerGranted(c.configDir, BUYER_B, true);
        setBuyerGranted(c.configDir, BUYER_C, true);
        const tokenA = await issueToken(c.env, BUYER_A);
        const tokenB = await issueToken(c.env, BUYER_B);
        const restrictedC = await run("src/dsr/cli.ts", ["restrict", BUYER_C], c.env);
        expect(restrictedC.code, restrictedC.stderr).toBe(0);
        const copyDir = copyDataKeys(c);
        const restrictedB = await run("src/dsr/cli.ts", ["restrict", BUYER_B], c.env);
        expect(restrictedB.code, restrictedB.stderr).toBe(0);
        writeFileSync(statePath(c), "{", "utf-8");

        const denylistBefore = existsSync(denylistPath(c)) ? readFileSync(denylistPath(c)) : null;
        const revoked = await run("src/admin/cli.ts", ["revoke-token", tokenA], c.env);
        expect(revoked.code, revoked.stderr).toBe(1);
        if (denylistBefore === null) {
          expect(existsSync(denylistPath(c))).toBe(false);
        } else {
          expect(existsSync(denylistPath(c))).toBe(true);
          expect(readFileSync(denylistPath(c)).equals(denylistBefore)).toBe(true);
        }
        for (const id of [BUYER_A, BUYER_B, BUYER_C]) {
          expect(revoked.stderr).not.toContain(id);
        }

        const issued = await run("src/admin/cli.ts", ["issue-token", BUYER_A], c.env);
        expect(issued.code, issued.stderr).toBe(1);
        expect(issued.stdout).toBe("");

        const failedBoot = await expectStartupFailure(c.env);
        expect(failedBoot.code, failedBoot.log).toBe(1);
        expect(failedBoot.listened, failedBoot.log).toBe(false);

        restoreCopy(c, copyDir);
        const exportedC = await run("src/dsr/cli.ts", ["export", BUYER_C], c.env);
        expect(exportedC.code, exportedC.stderr).toBe(0);
        const parsedC = JSON.parse(exportedC.stdout) as ExportJson;
        expect(parsedC.status?.restricted).toBe(true);
        const exportedB = await run("src/dsr/cli.ts", ["export", BUYER_B], c.env);
        expect(exportedB.code, exportedB.stderr).toBe(0);
        const parsedB = JSON.parse(exportedB.stdout) as ExportJson;
        expect(parsedB.status?.restricted).toBe(false);

        const reRestrictedB = await run("src/dsr/cli.ts", ["restrict", BUYER_B], c.env);
        expect(reRestrictedB.code, reRestrictedB.stderr).toBe(0);
        const exportedB2 = await run("src/dsr/cli.ts", ["export", BUYER_B], c.env);
        expect(exportedB2.code, exportedB2.stderr).toBe(0);
        const parsedB2 = JSON.parse(exportedB2.stdout) as ExportJson;
        expect(parsedB2.status?.restricted).toBe(true);

        const revokedOk = await run("src/admin/cli.ts", ["revoke-token", tokenA], c.env);
        expect(revokedOk.code, revokedOk.stderr).toBe(0);
        const jti = decodeJwt(tokenA).jti;
        expect(typeof jti).toBe("string");
        const denylist = JSON.parse(readFileSync(denylistPath(c), "utf-8")) as {
          entries: Array<{ jti: string; expiresAt: number }>;
        };
        expect(denylist.entries.some((e) => e.jti === jti)).toBe(true);

        node = await startNode(c.env);
        const deniedA = await callDiscover(node.port, tokenA);
        expect(deniedA.isError).toBe(true);
        expect(deniedA.code, deniedA.text).toBe("AUTH_FAILED");
        const deniedB = await callDiscover(node.port, tokenB);
        expect(deniedB.isError).toBe(true);
        expect(deniedB.code, deniedB.text).toBe("AUTH_FAILED");
        const healthRes = await fetch(`http://127.0.0.1:${node.port}/health`);
        expect(healthRes.ok).toBe(true);
        const health = (await healthRes.json()) as { persistence_healthy?: unknown };
        expect(health.persistence_healthy).toBe(true);
        expect(await stopNode(node)).toBe(0);
        node = undefined;
      } finally {
        await killNode(node);
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "R3: a key recreated by an older version after suppression is shredded on repeat",
    async () => {
      const c = tempCase();
      try {
        await issueToken(c.env, BUYER_A);
        const suppressed = await run("src/dsr/cli.ts", ["suppress", BUYER_A], c.env);
        expect(suppressed.code, suppressed.stderr).toBe(0);

        const keyStore: KeyStoreJson = existsSync(keysPath(c))
          ? (JSON.parse(readFileSync(keysPath(c), "utf-8")) as KeyStoreJson)
          : { version: 2, keys: {} };
        const now = Date.now();
        keyStore.version = 2;
        keyStore.keys[BUYER_A] = { key: "ab".repeat(32), created_at: now, last_used_at: now };
        writeFileSync(keysPath(c), JSON.stringify(keyStore, null, 2), "utf-8");

        const exported1 = await run("src/dsr/cli.ts", ["export", BUYER_A], c.env);
        expect(exported1.code, exported1.stderr).toBe(0);
        const parsed1 = JSON.parse(exported1.stdout) as ExportJson;
        expect(parsed1.status?.erased).toBe(true);
        expect(typeof parsed1.pseudonym).toBe("string");

        const suppressedAgain = await run("src/dsr/cli.ts", ["suppress", BUYER_A], c.env);
        expect(suppressedAgain.code, suppressedAgain.stderr).toBe(0);
        const result = JSON.parse(suppressedAgain.stdout) as SuppressJson;
        expect(result.already_erased).toBe(true);
        expect(result.key_shredded).toBe(true);

        const exported2 = await run("src/dsr/cli.ts", ["export", BUYER_A], c.env);
        expect(exported2.code, exported2.stderr).toBe(0);
        const parsed2 = JSON.parse(exported2.stdout) as ExportJson;
        expect(parsed2.pseudonym).toBeNull();
        expect(filesContaining(c.dataDir, BUYER_A)).toEqual([]);
      } finally {
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "R4: restoring a copy from before suppression brings the buyer back until suppressed again",
    async () => {
      const c = tempCase();
      let node: SpawnedNode | undefined;
      try {
        const token = await issueToken(c.env, BUYER_A);
        const copyDir = copyDataKeys(c);
        const suppressed = await run("src/dsr/cli.ts", ["suppress", BUYER_A], c.env);
        expect(suppressed.code, suppressed.stderr).toBe(0);
        restoreCopy(c, copyDir);

        const exported1 = await run("src/dsr/cli.ts", ["export", BUYER_A], c.env);
        expect(exported1.code, exported1.stderr).toBe(0);
        const parsed1 = JSON.parse(exported1.stdout) as ExportJson;
        expect(parsed1.status?.erased).toBe(false);
        expect(typeof parsed1.pseudonym).toBe("string");

        const suppressedAgain = await run("src/dsr/cli.ts", ["suppress", BUYER_A], c.env);
        expect(suppressedAgain.code, suppressedAgain.stderr).toBe(0);
        const exported2 = await run("src/dsr/cli.ts", ["export", BUYER_A], c.env);
        expect(exported2.code, exported2.stderr).toBe(0);
        const parsed2 = JSON.parse(exported2.stdout) as ExportJson;
        expect(parsed2.status?.erased).toBe(true);
        expect(parsed2.pseudonym).toBeNull();

        node = await startNode(c.env);
        const denied = await callDiscover(node.port, token);
        expect(denied.isError).toBe(true);
        expect(denied.code, denied.text).toBe("AUTH_FAILED");
        expect(await stopNode(node)).toBe(0);
        node = undefined;
        expect(filesContaining(c.dataDir, BUYER_A)).toEqual([]);
      } finally {
        await killNode(node);
        c.cleanup();
      }
    },
    120_000
  );
});
