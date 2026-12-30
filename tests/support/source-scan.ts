import { readdirSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";

export const srcDir = join(fileURLToPath(import.meta.url), "../../../src");

export function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

// Drop comments so prose about the design never counts as code.
// Inline comments are only stripped after whitespace, so "https://…" inside a string survives.
export function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .map((line) => line.replace(/\s\/\/\s.*$/, ""))
    .join("\n");
}
