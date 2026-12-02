import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { relative } from "path";
import { collectTsFiles, srcDir, stripComments } from "./support/source-scan.js";

// Every buyer tool must go through guardedTool, which runs the security prologue and the
// family-scope registration check. A raw registration skips both, so the only raw ones allowed
// are guardedTool's own call and the public trust anchor.
const REGISTRATION = /\.(?:tool|registerTool)\s*\(\s*([^,\s]+)/g;

function registrations(): string[] {
  return collectTsFiles(srcDir).flatMap((file) =>
    [...stripComments(readFileSync(file, "utf-8")).matchAll(REGISTRATION)].map((m) => `${relative(srcDir, file)}: ${m[1]}`)
  );
}

describe("tool registration surface", () => {
  it("registers every tool through guardedTool except well_known_capabilities", () => {
    expect(registrations().sort()).toEqual(["server.ts: \"well_known_capabilities\"", "server.ts: name"]);
  });
});
