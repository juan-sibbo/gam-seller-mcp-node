#!/usr/bin/env node
// Downloads the $ref closure of the official AdCP adagents.json schema into
// tests/fixtures/adcp-schemas/<version>/, so tests validate against the real contract offline.
// Usage: node scripts/fetch-adcp-schemas.mjs [version]
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = process.argv[2] ?? "3.2.12";
const ID_BASE = `https://adcontextprotocol.org/schemas/${VERSION}/`;
const RAW_BASE = `https://raw.githubusercontent.com/adcontextprotocol/adcp/main/dist/schemas/${VERSION}/`;
const ROOT = "adagents.json";
const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "tests", "fixtures", "adcp-schemas", VERSION);

function collectRefs(node, acc = []) {
  if (Array.isArray(node)) {
    node.forEach((item) => collectRefs(item, acc));
  } else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string") acc.push(value);
      else collectRefs(value, acc);
    }
  }
  return acc;
}

// Maps a $ref (absolute schema URL or path relative to the referring file) to a path under the
// version root. Local fragments ("#/definitions/...") resolve inside the same file.
function toRelativePath(ref, fromPath) {
  const withoutFragment = ref.split("#")[0];
  if (withoutFragment === "") return null;
  const absolute = new URL(withoutFragment, ID_BASE + fromPath).href;
  if (!absolute.startsWith(ID_BASE)) {
    throw new Error(`$ref outside ${ID_BASE}: ${ref} (in ${fromPath})`);
  }
  return absolute.slice(ID_BASE.length);
}

async function fetchSchema(relPath) {
  const res = await fetch(RAW_BASE + relPath);
  if (!res.ok) throw new Error(`GET ${RAW_BASE + relPath} -> ${res.status}`);
  const text = await res.text();
  return { text, json: JSON.parse(text) };
}

async function main() {
  const seen = new Set([ROOT]);
  const queue = [ROOT];
  while (queue.length > 0) {
    const relPath = queue.shift();
    const { text, json } = await fetchSchema(relPath);
    const target = join(OUT_DIR, relPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
    for (const ref of collectRefs(json)) {
      const next = toRelativePath(ref, relPath);
      if (next && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  process.stdout.write(`Fetched ${seen.size} schemas for AdCP ${VERSION} into ${OUT_DIR}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
