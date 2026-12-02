import { describe, it, expect, afterAll } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

// A tool registration error must stop the process at boot in both transports. Over HTTP the
// server is built per session, so without a boot-time build the node would serve /health "ok"
// and fail every initialize with a 500.

const ROOT = resolve(__dirname, "..");
const PRELOAD = join(ROOT, "tests/support/fail-tool-registration.mjs");
const PORT = 41_000 + Math.floor(Math.random() * 1_000);
const BOOT_TIMEOUT_MS = 20_000;
const dirs: string[] = [];
const running: ChildProcess[] = [];

afterAll(() => {
  for (const child of running) if (child.exitCode === null) child.kill("SIGKILL");
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function bootWithBrokenTool(args: string[]): { exited: Promise<number>; log: () => string } {
  const dataDir = mkdtempSync(join(tmpdir(), "boot-reg-data-"));
  const keysDir = mkdtempSync(join(tmpdir(), "boot-reg-keys-"));
  dirs.push(dataDir, keysDir);
  let log = "";
  const child = spawn(process.execPath, ["--import", "tsx", "--import", PRELOAD, join(ROOT, "src/server.ts"), ...args], {
    env: { ...process.env, MCP_DATA_DIR: dataDir, MCP_KEYS_DIR: keysDir, MCP_HTTP_HOST: "127.0.0.1", MCP_HTTP_PORT: String(PORT) },
    cwd: ROOT,
  });
  child.stderr?.on("data", (d) => (log += String(d)));
  running.push(child);
  const exited = new Promise<number>((done) => child.on("exit", (code) => done(code ?? -1)));
  return { exited, log: () => log };
}

async function isServingHealth(): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${PORT}/health`)).ok;
  } catch {
    return false;
  }
}

// Resolves to the exit code, or to "serving" once /health answers (the bug: boot succeeded).
async function bootOutcome(exited: Promise<number>): Promise<number | "serving" | "timeout"> {
  const serving = (async () => {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (await isServingHealth()) return "serving" as const;
      await new Promise((r) => setTimeout(r, 150));
    }
    return "timeout" as const;
  })();
  return Promise.race([exited, serving]);
}

describe("boot fails on a tool registration error", () => {
  it("--http exits non-zero instead of serving /health", async () => {
    const node = bootWithBrokenTool(["--http"]);
    expect(await bootOutcome(node.exited)).toBe(1);
    expect(node.log()).toMatch(/Fatal: get_forecast: simulated registration error/);
  }, BOOT_TIMEOUT_MS + 5_000);

  it("stdio exits non-zero", async () => {
    const node = bootWithBrokenTool([]);
    expect(await node.exited).toBe(1);
    expect(node.log()).toMatch(/Fatal: get_forecast: simulated registration error/);
  }, BOOT_TIMEOUT_MS + 5_000);
});
