import { describe, it, expect } from "vitest";
import { execFile, spawn, type ChildProcess } from "child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { createServer } from "net";
import { hashBuyerId } from "../src/policy/dsr-state.js";

// B-1 — Art. 18 restrictions are independent of the operator's entitlements config, end to end.
// Real processes against per-case temp dirs, with and without an operator config directory.

const ROOT = resolve(__dirname, "..");
const TSX = ["--import", "tsx"];
const EXAMPLE_CONFIG_DIR = join(ROOT, "config", "examples", "pilot-publisher");
const RESTRICTED = "restricted-buyer-b";
const OTHER = "pilot-buyer-001"; // granted by the bundled example config
const BOOT_DEADLINE_MS = 60_000;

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
  const root = mkdtempSync(join(tmpdir(), "dsr-restriction-"));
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

async function seedVolume(c: TempCase): Promise<void> {
  const seeded = await run("src/admin/cli.ts", ["issue-token", OTHER], c.env);
  expect(seeded.code, seeded.stderr).toBe(0);
}

const statePath = (c: TempCase) => join(c.dataDir, "dsr-state.json");

function writeState(c: TempCase, state: unknown): void {
  writeFileSync(statePath(c), JSON.stringify(state), "utf-8");
}

function readState(c: TempCase): { schema_version?: number; suppressed: string[]; restricted: string[] } {
  return JSON.parse(readFileSync(statePath(c), "utf-8")) as {
    schema_version?: number;
    suppressed: string[];
    restricted: string[];
  };
}

function stateText(c: TempCase): string {
  return readFileSync(statePath(c), "utf-8");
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

async function waitHealthy(child: ChildProcess, port: number, log: () => string): Promise<void> {
  const deadline = Date.now() + BOOT_DEADLINE_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`node exited before becoming healthy:\n${log()}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {
      /* not listening yet */
    }
    await sleep(100);
  }
  throw new Error(`node did not become healthy within ${BOOT_DEADLINE_MS} ms:\n${log()}`);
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

// The bundled example plus a grant for RESTRICTED: the buyer comes back to the config.
function operatorConfigGrantingB(c: TempCase): string {
  const dir = join(c.root, "operator-config");
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(EXAMPLE_CONFIG_DIR)) {
    if (name.endsWith(".json")) copyFileSync(join(EXAMPLE_CONFIG_DIR, name), join(dir, name));
  }
  const path = join(dir, "entitlements.json");
  const raw = JSON.parse(readFileSync(path, "utf-8")) as { entitlements: Array<Record<string, unknown>> };
  raw.entitlements.push({
    buyer_id: RESTRICTED,
    surfaces: ["discovery", "well_known"],
    scopes: ["gam.readonly"],
    phase: "phase-1-readonly",
  });
  writeFileSync(path, JSON.stringify(raw, null, 2), "utf-8");
  return dir;
}

describe("Art. 18 restrictions survive regardless of the operator config (real processes)", () => {
  it.concurrent(
    "p1: suppress / restrict / unrestrict of another buyer keeps buyer-b restricted without operator config",
    async () => {
      const c = tempCase();
      try {
        await seedVolume(c);
        writeState(c, { schema_version: 1, suppressed: [], restricted: [RESTRICTED] });

        const suppressed = await run("src/dsr/cli.ts", ["suppress", OTHER], c.env);
        expect(suppressed.code, suppressed.stderr).toBe(0);
        expect(readState(c).restricted).toContain(RESTRICTED);

        writeState(c, { schema_version: 1, suppressed: [], restricted: [RESTRICTED] });
        const restricted = await run("src/dsr/cli.ts", ["restrict", OTHER], c.env);
        expect(restricted.code, restricted.stderr).toBe(0);
        expect(readState(c).restricted).toContain(RESTRICTED);
        const unrestricted = await run("src/dsr/cli.ts", ["unrestrict", OTHER], c.env);
        expect(unrestricted.code, unrestricted.stderr).toBe(0);
        expect(readState(c).restricted).toContain(RESTRICTED);
      } finally {
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "p2: legacy overlay migration by export keeps buyer-b and hashes old-erased",
    async () => {
      const c = tempCase();
      try {
        await seedVolume(c);
        writeState(c, { suppressed: ["old-erased"], restricted: [RESTRICTED] });

        const r = await run("src/dsr/cli.ts", ["export", OTHER], c.env);
        expect(r.code, r.stderr).toBe(0);
        const state = readState(c);
        expect(state.schema_version).toBe(1);
        expect(state.restricted).toContain(RESTRICTED);
        expect(state.suppressed).toContain(hashBuyerId("old-erased"));
        expect(stateText(c)).not.toContain("old-erased");
      } finally {
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "p3: legacy overlay migration at node startup, then SIGTERM, keeps buyer-b on disk",
    async () => {
      const c = tempCase();
      let child: ChildProcess | undefined;
      try {
        await seedVolume(c);
        writeState(c, { suppressed: ["old-erased"], restricted: [RESTRICTED] });
        const port = await allocateFreePort();
        let log = "";
        child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/server.ts"), "--http"], {
          env: { ...c.env, MCP_HTTP_PORT: String(port) },
          cwd: ROOT,
        });
        child.stderr?.on("data", (d) => (log += String(d)));
        child.stdout?.on("data", (d) => (log += String(d)));
        await waitHealthy(child, port, () => log);
        child.kill("SIGTERM");
        expect(await waitExit(child), log).toBe(0);
        const state = readState(c);
        expect(state.schema_version).toBe(1);
        expect(state.restricted).toContain(RESTRICTED);
        expect(stateText(c)).not.toContain("old-erased");
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await waitExit(child).catch(() => undefined);
        }
        c.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "p4: unrestrict and suppress of an unconfigured buyer lift/remove the restriction (hash on suppress)",
    async () => {
      const unrestrictCase = tempCase();
      try {
        await seedVolume(unrestrictCase);
        writeState(unrestrictCase, { schema_version: 1, suppressed: [], restricted: [RESTRICTED] });
        const r = await run("src/dsr/cli.ts", ["unrestrict", RESTRICTED], unrestrictCase.env);
        expect(r.code, r.stderr).toBe(0);
        expect(r.stderr).toContain("restriction lifted");
        expect(r.stderr).not.toContain("reinstated");
        expect(stateText(unrestrictCase)).not.toContain(RESTRICTED);
        expect(readState(unrestrictCase).restricted).not.toContain(RESTRICTED);
      } finally {
        unrestrictCase.cleanup();
      }

      const suppressCase = tempCase();
      try {
        await seedVolume(suppressCase);
        writeState(suppressCase, { schema_version: 1, suppressed: [], restricted: [RESTRICTED] });
        const r = await run("src/dsr/cli.ts", ["suppress", RESTRICTED], suppressCase.env);
        expect(r.code, r.stderr).toBe(0);
        expect(stateText(suppressCase)).not.toContain(RESTRICTED);
        const state = readState(suppressCase);
        expect(state.restricted).not.toContain(RESTRICTED);
        expect(state.suppressed).toContain(hashBuyerId(RESTRICTED));
      } finally {
        suppressCase.cleanup();
      }
    },
    120_000
  );

  it.concurrent(
    "p5: after suppressing another buyer, export of buyer-b with an operator config granting it is null+suspended",
    async () => {
      const c = tempCase();
      try {
        await seedVolume(c);
        writeState(c, { schema_version: 1, suppressed: [], restricted: [RESTRICTED] });
        const suppressed = await run("src/dsr/cli.ts", ["suppress", OTHER], c.env);
        expect(suppressed.code, suppressed.stderr).toBe(0);

        const env = makeEnv(c.dataDir, c.keysDir, operatorConfigGrantingB(c));
        const exported = await run("src/dsr/cli.ts", ["export", RESTRICTED], env);
        expect(exported.code, exported.stderr).toBe(0);
        const parsed = JSON.parse(exported.stdout) as {
          entitlement: unknown;
          entitlement_suspended: boolean;
        };
        expect(parsed.entitlement).toBeNull();
        expect(parsed.entitlement_suspended).toBe(true);
      } finally {
        c.cleanup();
      }
    },
    120_000
  );
});
