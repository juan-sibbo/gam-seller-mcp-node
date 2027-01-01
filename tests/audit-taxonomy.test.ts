import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "fs";
import { join, relative } from "path";
import { fileURLToPath } from "url";
import { EventClass, RESERVED_EVENT_CLASSES } from "../src/audit/event.js";

// Audit taxonomy partition (issue #84). The ratified package defines 16 event classes. Each one is
// either emitted by a ledger append in src/ or listed in RESERVED_EVENT_CLASSES with a reason.
// A class that is neither is a silent hole in the audit trail. A class that is both means the
// reserved list misdescribes the trail.

const srcDir = join(fileURLToPath(import.meta.url), "../../src");

function collectTsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return collectTsFiles(full);
    return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
  });
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .map((line) => line.replace(/\s\/\/.*$/, ""))
    .join("\n");
}

type ClassKey = keyof typeof EventClass;

// Emission sites are `.append(EventClass.X`, the argument possibly on the next line.
function emissionSites(): ReadonlyMap<EventClass, readonly string[]> {
  const sites = new Map<EventClass, readonly string[]>();
  for (const file of collectTsFiles(srcDir)) {
    const source = stripComments(readFileSync(file, "utf-8"));
    for (const match of source.matchAll(/\.append\(\s*EventClass\.([A-Z_]+)/g)) {
      const key = match[1] as ClassKey;
      const where = relative(srcDir, file);
      expect(EventClass[key], `${where} appends unknown EventClass.${key}`).toBeDefined();
      sites.set(EventClass[key], [...(sites.get(EventClass[key]) ?? []), where]);
    }
  }
  return sites;
}

const allClasses = Object.values(EventClass);
const reserved = new Set<string>(Object.keys(RESERVED_EVENT_CLASSES));

describe("audit event taxonomy", () => {
  const emitted = emissionSites();

  it("defines the 16 ratified classes", () => {
    expect(allClasses).toHaveLength(16);
  });

  it("every class is emitted or reserved", () => {
    const orphans = allClasses.filter((c) => !emitted.has(c) && !reserved.has(c));
    expect(orphans, "classes neither appended in src/ nor listed in RESERVED_EVENT_CLASSES").toEqual([]);
  });

  it("no reserved class is emitted", () => {
    const both = allClasses
      .filter((c) => emitted.has(c) && reserved.has(c))
      .map((c) => `${c} (${emitted.get(c)?.join(", ")})`);
    expect(both, "remove these from RESERVED_EVENT_CLASSES in the change that emits them").toEqual([]);
  });

  it("every reserved entry gives a reason", () => {
    const blank = Object.entries(RESERVED_EVENT_CLASSES).filter(([, reason]) => reason.trim() === "");
    expect(blank).toEqual([]);
  });
});
