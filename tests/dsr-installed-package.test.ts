import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile, spawn, type ChildProcess } from "child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { delimiter, dirname, join, resolve } from "path";
import { createServer } from "net";
import { randomUUID } from "crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// Installed-package E05-6 tests. Limit: dependency resolution of npm install is not tested,
// because this setup symlinks dependencies from the repository.
// Real packaged bins and server; only CLI, HTTP and files are touched.

interface PackageManifest {
  name: string;
  version: string;
  files: string[];
  bin: Record<string, string>;
  dependencies?: Record<string, string>;
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

interface ExecOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
}

interface TempCase {
  root: string;
  dataDir: string;
  keysDir: string;
}

interface EntitlementRow {
  buyer_id: string;
  surfaces: string[];
  scopes: string[];
  phase: string;
}

interface SpawnedNode {
  child: ChildProcess;
  port: number;
  log: () => string;
}

interface ToolCallResult {
  isError: boolean;
  code?: string;
  text: string;
}

const ROOT = resolve(__dirname, "..");
const MANIFEST = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as PackageManifest;
const BUYER_A = "pilot-buyer-001";
const BUYER_B = "installed-buyer-b";
const UNKNOWN_BUYER = "installed-unknown-buyer";
const SETUP_TIMEOUT_MS = 120_000;
const RUN_TIMEOUT_MS = 50_000;
const BOOT_DEADLINE_MS = 60_000;
const ERASURE_MESSAGE =
  "No local pseudonym key remains for this buyer. This does not erase existing audit records or external copies.";

let TEMP_ROOT = "";
let APP_DIR = "";
let BIN_DIR = "";
let INSTALLED_PKG_DIR = "";
let EXAMPLE_DIR = "";
let ARCHIVE_ENTRIES: string[] = [];
let CASE_SEQ = 0;

function baseEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("MCP_")) delete env[name];
  }
  env.PATH = dirname(process.execPath) + delimiter + (env.PATH ?? "");
  return { ...env, ...extra };
}

function execCommand(command: string, args: string[], options: ExecOptions): Promise<Run> {
  return new Promise((done) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeout ?? RUN_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        done({ code, stdout: String(stdout), stderr: String(stderr) });
      }
    );
  });
}

async function mustRun(command: string, args: string[], options: ExecOptions): Promise<Run> {
  const r = await execCommand(command, args, options);
  if (r.code !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with code ${r.code}\n${r.stderr}${r.stdout}`);
  }
  return r;
}

function newCase(): TempCase {
  const root = join(TEMP_ROOT, `case-${++CASE_SEQ}-${randomUUID()}`);
  const dataDir = join(root, "data");
  const keysDir = join(root, "keys");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(keysDir, { recursive: true });
  return { root, dataDir, keysDir };
}

function caseEnv(c: TempCase, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return baseEnv({
    MCP_DATA_DIR: c.dataDir,
    MCP_KEYS_DIR: c.keysDir,
    MCP_HTTP_HOST: "127.0.0.1",
    ...extra,
  });
}

function runBin(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<Run> {
  return execCommand(join(BIN_DIR, command), args, {
    cwd: APP_DIR,
    env,
    timeout: RUN_TIMEOUT_MS,
  });
}

async function issueToken(env: NodeJS.ProcessEnv, buyerId: string): Promise<string> {
  const r = await runBin("gam-seller-admin", ["issue-token", buyerId], env);
  expect(r.code, r.stderr).toBe(0);
  return r.stdout.trim();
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

function createBConfig(c: TempCase): string {
  const dir = join(c.root, "b-config");
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(EXAMPLE_DIR)) {
    if (name.endsWith(".json")) copyFileSync(join(EXAMPLE_DIR, name), join(dir, name));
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

async function startNode(env: NodeJS.ProcessEnv): Promise<SpawnedNode> {
  const port = await allocateFreePort();
  let log = "";
  const child = spawn(join(BIN_DIR, "gam-seller-mcp-node"), ["--http"], {
    env: { ...env, MCP_HTTP_PORT: String(port) },
    cwd: APP_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let spawnError: Error | undefined;
  child.once("error", (err) => {
    spawnError = err;
  });
  child.stderr?.on("data", (d) => (log += String(d)));
  child.stdout?.on("data", (d) => (log += String(d)));
  const deadline = Date.now() + BOOT_DEADLINE_MS;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw new Error(`node failed to start: ${spawnError.message}\n${log}`);
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`node exited before becoming healthy:\n${log}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return { child, port, log: () => log };
    } catch {
      // not listening yet
    }
    await sleep(100);
  }
  child.kill("SIGKILL");
  await waitExit(child).catch(() => undefined);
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

async function callDiscover(port: number, token: string): Promise<ToolCallResult> {
  const client = new Client({ name: "dsr-installed-package-test", version: "0" });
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
      // not a JSON envelope
    }
    return { isError: res.isError === true, code, text };
  } finally {
    await client.close().catch(() => undefined);
  }
}

describe("installed package (npm tarball, dist and .bin)", () => {
  beforeAll(async () => {
    TEMP_ROOT = mkdtempSync(join(tmpdir(), "dsr-pkg-"));
    try {
      const pkgDir = join(TEMP_ROOT, "pkg");
      APP_DIR = join(TEMP_ROOT, "app");
      INSTALLED_PKG_DIR = join(APP_DIR, "node_modules", MANIFEST.name);
      BIN_DIR = join(APP_DIR, "node_modules", ".bin");
      mkdirSync(pkgDir, { recursive: true });

      await mustRun(
        process.execPath,
        [
          join(ROOT, "node_modules", "typescript", "bin", "tsc"),
          "-p",
          "tsconfig.json",
          "--outDir",
          join(pkgDir, "dist"),
          "--declaration",
          "false",
          "--sourceMap",
          "false",
        ],
        { cwd: ROOT, env: baseEnv(), timeout: SETUP_TIMEOUT_MS }
      );

      copyFileSync(join(ROOT, "package.json"), join(pkgDir, "package.json"));
      for (const entry of MANIFEST.files) {
        if (entry === "dist" || entry === "dist/") continue;
        const src = join(ROOT, entry);
        if (!existsSync(src)) continue;
        cpSync(src, join(pkgDir, entry), { recursive: true });
      }

      const packEnv = baseEnv({
        npm_config_cache: join(TEMP_ROOT, "npm-cache"),
        npm_config_update_notifier: "false",
      });
      await mustRun(
        join(dirname(process.execPath), "npm"),
        ["pack", "--ignore-scripts", "--offline", "--silent"],
        { cwd: pkgDir, env: packEnv, timeout: SETUP_TIMEOUT_MS }
      );

      const tgzName = readdirSync(pkgDir).find((name) => name.endsWith(".tgz"));
      if (!tgzName) throw new Error("npm pack produced no .tgz file");
      const tgzPath = join(pkgDir, tgzName);

      const listing = await mustRun("tar", ["-tzf", tgzPath], {
        cwd: pkgDir,
        env: baseEnv(),
        timeout: SETUP_TIMEOUT_MS,
      });
      ARCHIVE_ENTRIES = listing.stdout.split(/\r?\n/).filter((line) => line.length > 0);

      mkdirSync(INSTALLED_PKG_DIR, { recursive: true });
      await mustRun(
        "tar",
        ["-xzf", tgzPath, "--strip-components=1", "-C", INSTALLED_PKG_DIR],
        { cwd: pkgDir, env: baseEnv(), timeout: SETUP_TIMEOUT_MS }
      );

      const appNodeModules = join(APP_DIR, "node_modules");
      for (const dep of Object.keys(MANIFEST.dependencies ?? {})) {
        const target = join(ROOT, "node_modules", dep);
        if (!existsSync(target)) throw new Error(`repository dependency missing: ${dep}`);
        const link = join(appNodeModules, dep);
        mkdirSync(dirname(link), { recursive: true });
        symlinkSync(target, link, "dir");
      }

      mkdirSync(BIN_DIR, { recursive: true });
      for (const [name, relTarget] of Object.entries(MANIFEST.bin)) {
        const target = join(INSTALLED_PKG_DIR, relTarget);
        if (!existsSync(target)) throw new Error(`bin target missing: ${relTarget}`);
        chmodSync(target, 0o755);
        symlinkSync(join("..", MANIFEST.name, relTarget), join(BIN_DIR, name), "file");
      }

      EXAMPLE_DIR = join(INSTALLED_PKG_DIR, "config", "examples", "pilot-publisher");
    } catch (error) {
      rmSync(TEMP_ROOT, { recursive: true, force: true });
      TEMP_ROOT = "";
      throw error;
    }
  }, SETUP_TIMEOUT_MS);

  afterAll(() => {
    if (TEMP_ROOT) rmSync(TEMP_ROOT, { recursive: true, force: true });
  });

  it("I1 tarball contains runtime dist and example config, no repo-only trees, and three .bin links", () => {
    const required = [
      "dist/server.js",
      "dist/dsr/cli.js",
      "dist/admin/cli.js",
      "config/examples/pilot-publisher/entitlements.json",
    ];
    for (const rel of required) {
      expect(ARCHIVE_ENTRIES, rel).toContain(`package/${rel}`);
    }

    for (const forbidden of ["src", "tests", "data", "keys"]) {
      const hits = ARCHIVE_ENTRIES.filter(
        (entry) => entry === `package/${forbidden}` || entry.startsWith(`package/${forbidden}/`)
      );
      expect(hits, `forbidden ${forbidden}/ in tarball`).toEqual([]);
    }

    const directConfigFiles = ARCHIVE_ENTRIES.filter(
      (entry) => !entry.endsWith("/") && /^package\/config\/[^/]+$/.test(entry)
    );
    expect(directConfigFiles, "files directly under config/").toEqual([]);

    for (const bin of ["gam-seller-mcp-node", "gam-seller-dsr", "gam-seller-admin"]) {
      const link = join(BIN_DIR, bin);
      expect(existsSync(link), bin).toBe(true);
      expect(lstatSync(link).isSymbolicLink(), `${bin} is a symlink`).toBe(true);
    }
  }, 30_000);

  it("I2 gam-seller-dsr restrict without MCP_CONFIG_DIR is not applied and warns", async () => {
    const c = newCase();
    const r = await runBin("gam-seller-dsr", ["restrict", BUYER_B], caseEnv(c));
    expect(r.code, r.stderr).toBe(4);
    expect(r.stderr).toContain("WARNING");
    expect(r.stderr).toContain("entitlements.json");
    expect(r.stderr).toContain("MCP_CONFIG_DIR");
    expect(r.stderr).toContain("NOT RESTRICTED");
    expect(existsSync(join(c.dataDir, "dsr-state.json"))).toBe(false);
  }, 60_000);

  it("I3 require-operator-config stops restrict without state or ledger files", async () => {
    const c = newCase();
    const r = await runBin(
      "gam-seller-dsr",
      ["restrict", BUYER_B],
      caseEnv(c, { MCP_REQUIRE_OPERATOR_CONFIG: "1" })
    );
    expect(r.code, r.stderr).toBe(1);
    expect(r.stderr).toContain("MCP_REQUIRE_OPERATOR_CONFIG");
    expect(r.stdout).toBe("");
    expect(existsSync(join(c.dataDir, "dsr-state.json"))).toBe(false);
    expect(existsSync(join(c.dataDir, "audit-ledger.json"))).toBe(false);
  }, 60_000);

  it("I4 export without MCP_CONFIG_DIR keeps stdout pure JSON and warns only on stderr", async () => {
    const c = newCase();
    const r = await runBin("gam-seller-dsr", ["export", BUYER_B], caseEnv(c));
    expect(r.code, r.stderr).toBe(0);
    const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(parsed["pseudonym"]).toBeNull();
    expect(parsed["status"]).toEqual({ in_config: false, restricted: false, erased: false });
    expect(r.stderr).toContain("WARNING");
    expect(r.stdout).not.toContain("WARNING");
  }, 60_000);

  it("I5 configured grant: issue, restrict without warning, export reports restricted status", async () => {
    const c = newCase();
    const configDir = createBConfig(c);
    const env = caseEnv(c, { MCP_CONFIG_DIR: configDir, MCP_REQUIRE_OPERATOR_CONFIG: "1" });
    await issueToken(env, BUYER_B);

    const restricted = await runBin("gam-seller-dsr", ["restrict", BUYER_B], env);
    expect(restricted.code, restricted.stderr).toBe(0);
    expect(restricted.stderr).not.toContain("WARNING");

    const exported = await runBin("gam-seller-dsr", ["export", BUYER_B], env);
    expect(exported.code, exported.stderr).toBe(0);
    const parsed = JSON.parse(exported.stdout) as Record<string, unknown>;
    expect(parsed["status"]).toEqual({ in_config: true, restricted: true, erased: false });
  }, 60_000);

  it("I6 packaged node enforces restrict across config changes and serves after unrestrict", async () => {
    const c = newCase();
    const configDir = createBConfig(c);
    const env = caseEnv(c, { MCP_CONFIG_DIR: configDir, MCP_REQUIRE_OPERATOR_CONFIG: "1" });
    let node: SpawnedNode | undefined;
    try {
      const token = await issueToken(env, BUYER_B);
      const restricted = await runBin("gam-seller-dsr", ["restrict", BUYER_B], env);
      expect(restricted.code, restricted.stderr).toBe(0);

      setBGranted(configDir, false);
      node = await startNode(env);
      const first = await callDiscover(node.port, token);
      expect(first.isError).toBe(true);
      expect(first.code, first.text).toBe("AUTH_FAILED");
      let code = await stopNode(node);
      node = undefined;
      expect(code).toBe(0);

      setBGranted(configDir, true);
      node = await startNode(env);
      const second = await callDiscover(node.port, token);
      expect(second.isError).toBe(true);
      expect(second.code, second.text).toBe("AUTH_FAILED");
      code = await stopNode(node);
      node = undefined;
      expect(code).toBe(0);

      const unrestricted = await runBin("gam-seller-dsr", ["unrestrict", BUYER_B], env);
      expect(unrestricted.code, unrestricted.stderr).toBe(0);
      node = await startNode(env);
      const served = await callDiscover(node.port, token);
      expect(served.isError, served.text).toBe(false);
      code = await stopNode(node);
      node = undefined;
      expect(code).toBe(0);
    } finally {
      await killNode(node);
    }
  }, 120_000);

  it("I7 gam-seller-admin dsr restrict unknown buyer exits 4 with operator config", async () => {
    const c = newCase();
    const configDir = createBConfig(c);
    const r = await runBin(
      "gam-seller-admin",
      ["dsr", "restrict", UNKNOWN_BUYER],
      caseEnv(c, { MCP_CONFIG_DIR: configDir })
    );
    expect(r.code, r.stderr).toBe(4);
  }, 60_000);

  it("I8 admin suppress reports the local-key erasure and leaves no raw buyer id in data", async () => {
    const c = newCase();
    const configDir = createBConfig(c);
    const env = caseEnv(c, { MCP_CONFIG_DIR: configDir });
    await issueToken(env, BUYER_B);

    const r = await runBin("gam-seller-admin", ["dsr", "suppress", BUYER_B], env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain(ERASURE_MESSAGE);
    expect(r.stdout).not.toContain("irreversibly");
    expect(r.stderr).not.toContain("irreversibly");
    expect(filesContaining(c.dataDir, BUYER_B)).toEqual([]);
  }, 60_000);
});
