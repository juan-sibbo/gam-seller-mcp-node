import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { EXIT_NOT_CONFIGURED, EXIT_OK, EXIT_SELF_POINTER, EXIT_USAGE, runAdagentsCli } from "../src/adcp/cli.js";
import { ADCP_CONFIG_FILE } from "../src/adcp/config.js";
import { adagentsValidator, TEST_ADCP_CONFIG } from "./helpers/adcp-schema.js";

const tempDirs: string[] = [];

function configDir(withConfig: boolean, overrides: Partial<typeof TEST_ADCP_CONFIG> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "adcp-cli-"));
  tempDirs.push(dir);
  if (withConfig) writeFileSync(join(dir, ADCP_CONFIG_FILE), JSON.stringify({ ...TEST_ADCP_CONFIG, ...overrides }));
  return dir;
}

function run(argv: string[], dir: string): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const code = runAdagentsCli(argv, { out: (l) => out.push(l), err: (l) => err.push(l), configDir: dir });
  return { code, out: out.join(""), err: err.join("") };
}

afterEach(() => {
  tempDirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

describe("gam-seller-adagents pointer", () => {
  it("prints a schema-valid pointer to the node's adagents.json", () => {
    const { code, out } = run(["pointer"], configDir(true));
    expect(code).toBe(EXIT_OK);
    const pointer = JSON.parse(out);
    expect(pointer.authoritative_location).toBe("https://seller.example.com/.well-known/adagents.json");
    expect(adagentsValidator()(pointer).valid).toBe(true);
  });

  it("refuses a self-pointer when the node host is the publisher domain", () => {
    const { code, out, err } = run(["pointer"], configDir(true, { agent_url: "https://example.com/mcp" }));
    expect(code).toBe(EXIT_SELF_POINTER);
    expect(code).not.toBe(EXIT_USAGE);
    expect(code).not.toBe(EXIT_NOT_CONFIGURED);
    expect(out).toBe("");
    expect(err).toMatch(/no pointer is needed/);
    expect(err).toMatch(/serve the node's document at its root/);
  });

  it("explains that discovery is off when adcp.json is absent", () => {
    const { code, out, err } = run(["pointer"], configDir(false));
    expect(code).toBe(EXIT_NOT_CONFIGURED);
    expect(out).toBe("");
    expect(err).toMatch(/no adcp\.json/);
  });

  it("prints usage for an unknown command", () => {
    const { code, err } = run(["authorize"], configDir(true));
    expect(code).toBe(EXIT_USAGE);
    expect(err).toContain("Usage: gam-seller-adagents pointer");
  });

  it("ships as an executable bin in dist/", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf-8")) as { bin: Record<string, string> };
    expect(pkg.bin["gam-seller-adagents"]).toBe("dist/adcp/cli.js");
    expect(readFileSync(join(__dirname, "../src/adcp/cli.ts"), "utf-8").startsWith("#!/usr/bin/env node\n")).toBe(true);
  });
});
