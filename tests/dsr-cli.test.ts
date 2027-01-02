import { describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";
import { EXIT_NOT_APPLIED, runDsrCli, type DsrToolkitLike } from "../src/dsr/cli.js";
import { DsrToolkit, type DsrExport, type DsrSuppressResult } from "../src/dsr/toolkit.js";
import { EntitlementStore, TEST_ENTITLEMENTS_DEMO_CONFIG } from "../src/policy/entitlements.js";
import { createMemoryLedger } from "../src/audit/ledger.js";
import { PseudonymService } from "../src/audit/pseudonym.js";
import { hashBuyerId } from "../src/policy/dsr-state.js";

// D6 (DRIFT-REPORT): the DSR toolkit must be operable by a publisher who installed the node
// via npm/Docker — i.e. shipped as a bin. These tests cover the command dispatch (via an
// injected fake toolkit, so no file-backed store is touched) and the packaging contract that
// makes the CLI actually reach an installed user.

const repoRoot = join(fileURLToPath(import.meta.url), "..", "..");
const BUYER = "test-buyer-001";
const UNKNOWN = "unknown-buyer";
const PERSISTENCE_ERROR =
  "[dsr] ERROR \u2014 the change could not be fully saved; fix the state directory and run the command again\n";
const erasureSaved = (id: string) =>
  `[dsr] erasure saved for ${id}. No local pseudonym key remains for this buyer. This does not erase existing audit records or external copies.\n`;

function fakeExport(buyerId: string): DsrExport {
  return {
    buyer_id: buyerId,
    status: { in_config: true, restricted: false, erased: false },
    pseudonym: "pseudo-x",
    generated_at: "2026-08-18T00:00:00.000Z",
    entitlement: null,
    entitlement_suspended: false,
    hot_ledger_entries: [],
    archived_entries: [],
    active_intents: [],
    note: "test fixture",
  };
}

function fakeSuppress(buyerId: string): DsrSuppressResult {
  return {
    buyer_id: buyerId,
    key_shredded: true,
    entitlement_removed: true,
    already_erased: false,
    restriction_removed: false,
    anonymized_hot_entries: 2,
    anonymized_archived_entries: 1,
    intents_purged: 0,
  };
}

// A toolkit stub whose calls are recorded, so a test can assert both the return code and that
// the CLI dispatched to the right method with the right buyer_id.
function stubToolkit(overrides: Partial<DsrToolkitLike> = {}) {
  return {
    exportBuyer: vi.fn((id: string) => fakeExport(id)),
    restrictBuyer: vi.fn(() => true),
    unrestrictBuyer: vi.fn(() => false),
    suppressBuyer: vi.fn((id: string) => fakeSuppress(id)),
    buyerStatus: vi.fn(() => ({ in_config: true, restricted: false, erased: false })),
    ...overrides,
  } satisfies DsrToolkitLike;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, sink: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

function realToolkitLike(
  toolkit: DsrToolkit,
  isPersistenceHealthy?: () => boolean
): DsrToolkitLike {
  return {
    exportBuyer: (id) => toolkit.exportBuyer(id),
    restrictBuyer: (id) => toolkit.restrictBuyer(id),
    unrestrictBuyer: (id) => toolkit.unrestrictBuyer(id),
    suppressBuyer: (id) => toolkit.suppressBuyer(id),
    buyerStatus: (id) => toolkit.buyerStatus(id),
    ...(isPersistenceHealthy ? { isPersistenceHealthy } : {}),
  };
}

function memoryToolkit(store = new EntitlementStore(TEST_ENTITLEMENTS_DEMO_CONFIG)) {
  const toolkit = new DsrToolkit({ store, ledger: createMemoryLedger() });
  return { store, toolkit, like: realToolkitLike(toolkit) };
}

describe("runDsrCli — command dispatch", () => {
  it("export prints the toolkit's export JSON to stdout and returns 0", async () => {
    const toolkit = stubToolkit();
    const { out, err, sink } = capture();

    const code = await runDsrCli(["export", "buyer-1"], { makeToolkit: () => toolkit, ...sink });

    expect(code).toBe(0);
    expect(toolkit.exportBuyer).toHaveBeenCalledWith("buyer-1");
    expect(JSON.parse(out.join(""))).toMatchObject({ buyer_id: "buyer-1", pseudonym: "pseudo-x" });
    expect(err.join("")).toBe("");
  });

  it("suppress prints the erasure result and reports the erasure on stderr", async () => {
    const toolkit = stubToolkit();
    const { out, err, sink } = capture();

    const code = await runDsrCli(["suppress", "buyer-1"], { makeToolkit: () => toolkit, ...sink });

    expect(code).toBe(0);
    expect(toolkit.suppressBuyer).toHaveBeenCalledWith("buyer-1");
    expect(JSON.parse(out.join(""))).toMatchObject({ key_shredded: true, entitlement_removed: true });
    expect(err.join("")).toBe(erasureSaved("buyer-1"));
  });

  it("restrict reports the applied suspension on stderr and returns 0", async () => {
    const toolkit = stubToolkit({ restrictBuyer: vi.fn(() => true) });
    const { err, sink } = capture();

    const code = await runDsrCli(["restrict", "buyer-1"], { makeToolkit: () => toolkit, ...sink });

    expect(code).toBe(0);
    expect(err.join("")).toBe(
      "[dsr] restricted buyer-1 \u2014 entitlement suspended (Art. 18), persisted to overlay\n"
    );
  });

  it("unrestrict reports a NO-OP when the buyer was not restricted", async () => {
    const toolkit = stubToolkit({
      unrestrictBuyer: vi.fn(() => false),
      buyerStatus: vi.fn(() => ({ in_config: true, restricted: false, erased: false })),
    });
    const { err, sink } = capture();

    const code = await runDsrCli(["unrestrict", "buyer-1"], { makeToolkit: () => toolkit, ...sink });

    expect(code).toBe(0);
    expect(err.join("")).toBe("[dsr] NO-OP \u2014 buyer-1 was not under restriction\n");
  });

  it("awaits an async makeToolkit", async () => {
    const toolkit = stubToolkit();
    const { out, sink } = capture();

    const code = await runDsrCli(["export", "buyer-1"], {
      makeToolkit: async () => toolkit,
      ...sink,
    });

    expect(code).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ buyer_id: "buyer-1" });
  });
});

describe("runDsrCli — restrict/unrestrict table (real toolkit, real store)", () => {
  it("C4 restrict applied → code 0, literal message", async () => {
    const { like } = memoryToolkit();
    const { out, err, sink } = capture();

    const code = await runDsrCli(["restrict", BUYER], { makeToolkit: () => like, ...sink });

    expect(code).toBe(0);
    expect(out.join("")).toBe("");
    expect(err.join("")).toBe(
      `[dsr] restricted ${BUYER} \u2014 entitlement suspended (Art. 18), persisted to overlay\n`
    );
  });

  it("C4 restrict already restricted → code 0, literal NO-OP", async () => {
    const { like } = memoryToolkit();
    const setup = capture();
    await runDsrCli(["restrict", BUYER], { makeToolkit: () => like, ...setup.sink });
    const { out, err, sink } = capture();

    const code = await runDsrCli(["restrict", BUYER], { makeToolkit: () => like, ...sink });

    expect(code).toBe(0);
    expect(out.join("")).toBe("");
    expect(err.join("")).toBe(
      `[dsr] NO-OP \u2014 ${BUYER} is already restricted (Art. 18); access stays denied\n`
    );
  });

  it("C4 restrict suppressed → code 0, literal NO-OP erased", async () => {
    const { like } = memoryToolkit();
    const setup = capture();
    await runDsrCli(["suppress", BUYER], { makeToolkit: () => like, ...setup.sink });
    const { out, err, sink } = capture();

    const code = await runDsrCli(["restrict", BUYER], { makeToolkit: () => like, ...sink });

    expect(code).toBe(0);
    expect(out.join("")).toBe("");
    expect(err.join("")).toBe(
      `[dsr] NO-OP \u2014 ${BUYER} is already erased (Art. 17); access stays denied\n`
    );
  });

  it("C4 restrict unknown → code 4, literal NOT RESTRICTED", async () => {
    const { like } = memoryToolkit();
    const { out, err, sink } = capture();

    const code = await runDsrCli(["restrict", UNKNOWN], { makeToolkit: () => like, ...sink });

    expect(code).toBe(EXIT_NOT_APPLIED);
    expect(code).toBe(4);
    expect(out.join("")).toBe("");
    expect(err.join("")).toBe(
      `[dsr] NOT RESTRICTED \u2014 ${UNKNOWN} is not in entitlements.json, so nothing was saved. Check the buyer_id and MCP_CONFIG_DIR.\n`
    );
  });

  it("C4 unrestrict applied → code 0, literal message", async () => {
    const { like } = memoryToolkit();
    const setup = capture();
    await runDsrCli(["restrict", BUYER], { makeToolkit: () => like, ...setup.sink });
    const { out, err, sink } = capture();

    const code = await runDsrCli(["unrestrict", BUYER], { makeToolkit: () => like, ...sink });

    expect(code).toBe(0);
    expect(out.join("")).toBe("");
    expect(err.join("")).toBe(
      `[dsr] unrestricted ${BUYER} \u2014 restriction lifted (Art. 18); access depends on entitlements.json\n`
    );
  });

  it("C4 unrestrict in config, not restricted → code 0, literal NO-OP", async () => {
    const { like } = memoryToolkit();
    const { out, err, sink } = capture();

    const code = await runDsrCli(["unrestrict", BUYER], { makeToolkit: () => like, ...sink });

    expect(code).toBe(0);
    expect(out.join("")).toBe("");
    expect(err.join("")).toBe(`[dsr] NO-OP \u2014 ${BUYER} was not under restriction\n`);
  });

  it("C4 unrestrict suppressed → code 4, literal NOT LIFTED erased", async () => {
    const { like } = memoryToolkit();
    const setup = capture();
    await runDsrCli(["suppress", BUYER], { makeToolkit: () => like, ...setup.sink });
    const { out, err, sink } = capture();

    const code = await runDsrCli(["unrestrict", BUYER], { makeToolkit: () => like, ...sink });

    expect(code).toBe(EXIT_NOT_APPLIED);
    expect(out.join("")).toBe("");
    expect(err.join("")).toBe(
      `[dsr] NOT LIFTED \u2014 ${BUYER} was erased (Art. 17) and cannot be reinstated\n`
    );
  });

  it("C4 unrestrict unknown → code 4, literal NOT LIFTED unknown", async () => {
    const { like } = memoryToolkit();
    const { out, err, sink } = capture();

    const code = await runDsrCli(["unrestrict", UNKNOWN], { makeToolkit: () => like, ...sink });

    expect(code).toBe(EXIT_NOT_APPLIED);
    expect(out.join("")).toBe("");
    expect(err.join("")).toBe(
      `[dsr] NOT LIFTED \u2014 ${UNKNOWN} is not restricted and is not in entitlements.json. Check the buyer_id and MCP_CONFIG_DIR.\n`
    );
  });
});

describe("runDsrCli — export/suppress notes (real toolkit)", () => {
  it("C2 export unknown prints valid JSON and the nothing-held note on stderr", async () => {
    const { like } = memoryToolkit();
    const { out, err, sink } = capture();

    const code = await runDsrCli(["export", UNKNOWN], { makeToolkit: () => like, ...sink });

    expect(code).toBe(0);
    const parsed = JSON.parse(out.join("")) as DsrExport;
    expect(parsed.status).toEqual({ in_config: false, restricted: false, erased: false });
    expect(parsed.pseudonym).toBeNull();
    expect(err.join("")).toBe(
      `[dsr] NOTE \u2014 the node holds nothing for ${UNKNOWN} with this config. Check the buyer_id and MCP_CONFIG_DIR.\n`
    );
  });

  it("C6 suppress unknown saves the footprint with a NOTE; repeating drops the NOTE", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsr-cli-unknown-"));
    try {
      const statePath = join(dir, "dsr-state.json");

      const firstStore = new EntitlementStore(TEST_ENTITLEMENTS_DEMO_CONFIG, statePath);
      const firstLike = realToolkitLike(
        new DsrToolkit({ store: firstStore, ledger: createMemoryLedger() })
      );
      const first = capture();
      const firstCode = await runDsrCli(["suppress", UNKNOWN], {
        makeToolkit: () => firstLike,
        ...first.sink,
      });

      expect(firstCode).toBe(0);
      const firstResult = JSON.parse(first.out.join("")) as DsrSuppressResult;
      expect(firstResult.already_erased).toBe(false);
      expect(first.err.join("")).toBe(
        erasureSaved(UNKNOWN) +
          `[dsr] NOTE \u2014 the node held nothing for ${UNKNOWN}. The erasure is recorded and cannot be undone; check the buyer_id.\n`
      );
      const persisted = readFileSync(statePath, "utf-8");
      expect(persisted).toContain(hashBuyerId(UNKNOWN));
      expect(persisted).not.toContain(UNKNOWN);

      const secondStore = new EntitlementStore(TEST_ENTITLEMENTS_DEMO_CONFIG, statePath);
      const secondLike = realToolkitLike(
        new DsrToolkit({ store: secondStore, ledger: createMemoryLedger() })
      );
      const second = capture();
      const secondCode = await runDsrCli(["suppress", UNKNOWN], {
        makeToolkit: () => secondLike,
        ...second.sink,
      });

      expect(secondCode).toBe(0);
      const secondResult = JSON.parse(second.out.join("")) as DsrSuppressResult;
      expect(secondResult.already_erased).toBe(true);
      expect(second.err.join("")).toBe(erasureSaved(UNKNOWN));
      expect(second.err.join("")).not.toContain("NOTE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runDsrCli — persistence health", () => {
  it.each([
    ["restrict", { in_config: true, restricted: false, erased: false }],
    ["unrestrict", { in_config: true, restricted: true, erased: false }],
  ] as const)("%s never reports success when the store did not apply it", async (command, status) => {
    const toolkit = stubToolkit({
      buyerStatus: vi.fn(() => status),
      restrictBuyer: vi.fn(() => false),
      unrestrictBuyer: vi.fn(() => false),
    });
    const { out, err, sink } = capture();

    const code = await runDsrCli([command, "buyer-1"], { makeToolkit: () => toolkit, ...sink });

    expect(code).toBe(1);
    expect(out.join("")).toBe("");
    expect(err.join("")).toBe(PERSISTENCE_ERROR);
  });

  it("restrict returns 1 with only the error when persistence is unhealthy", async () => {
    const toolkit = stubToolkit({
      restrictBuyer: vi.fn(() => true),
      isPersistenceHealthy: vi.fn(() => false),
    });
    const { out, err, sink } = capture();

    const code = await runDsrCli(["restrict", "buyer-1"], { makeToolkit: () => toolkit, ...sink });

    expect(code).toBe(1);
    expect(err.join("")).toBe(PERSISTENCE_ERROR);
    expect(out.join("")).toBe("");
    expect(err.join("")).not.toContain("entitlement suspended");
  });

  it("unrestrict returns 1 with only the error when persistence is unhealthy", async () => {
    const toolkit = stubToolkit({
      unrestrictBuyer: vi.fn(() => true),
      isPersistenceHealthy: vi.fn(() => false),
    });
    const { out, err, sink } = capture();

    const code = await runDsrCli(["unrestrict", "buyer-1"], { makeToolkit: () => toolkit, ...sink });

    expect(code).toBe(1);
    expect(err.join("")).toBe(PERSISTENCE_ERROR);
    expect(out.join("")).toBe("");
    expect(err.join("")).not.toContain("unrestricted");
  });

  it("suppress returns 1 without result JSON or success text when persistence is unhealthy", async () => {
    const toolkit = stubToolkit({ isPersistenceHealthy: vi.fn(() => false) });
    const { out, err, sink } = capture();

    const code = await runDsrCli(["suppress", "buyer-1"], { makeToolkit: () => toolkit, ...sink });

    expect(code).toBe(1);
    expect(err.join("")).toBe(PERSISTENCE_ERROR);
    expect(out.join("")).toBe("");
    expect(err.join("")).not.toContain("No local pseudonym key remains");
    expect(err.join("")).not.toContain("erasure saved");
  });

  it("export is unaffected by persistence health", async () => {
    const toolkit = stubToolkit({ isPersistenceHealthy: vi.fn(() => false) });
    const { out, sink } = capture();

    const code = await runDsrCli(["export", "buyer-1"], { makeToolkit: () => toolkit, ...sink });

    expect(code).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ buyer_id: "buyer-1" });
  });
});

describe("runDsrCli — real key-store save failure (C8)", () => {
  it("fails closed without success text, then finishes the erasure after restoring the key file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsr-key-failure-"));
    try {
      const dataDir = join(dir, "data");
      mkdirSync(dataDir, { recursive: true });
      const keysPath = join(dataDir, "pseudonym-keys.json");
      const statePath = join(dataDir, "dsr-state.json");
      const id = "key-failure-buyer";

      const pseudonyms = new PseudonymService(keysPath);
      pseudonyms.pseudonymize(id);
      expect(pseudonyms.hasKey(id)).toBe(true);
      const originalKeys = readFileSync(keysPath);

      const store = new EntitlementStore(TEST_ENTITLEMENTS_DEMO_CONFIG, statePath);
      const toolkit = new DsrToolkit({ store, ledger: createMemoryLedger(pseudonyms) });
      const failedLike = realToolkitLike(toolkit, () => pseudonyms.isPersistenceHealthy());

      rmSync(keysPath);
      mkdirSync(keysPath);
      const failed = capture();
      const failedCode = await runDsrCli(["suppress", id], {
        makeToolkit: () => failedLike,
        ...failed.sink,
      });

      expect(failedCode).toBe(1);
      expect(failed.out.join("")).toBe("");
      expect(failed.err.join("")).toBe(PERSISTENCE_ERROR);
      expect(failed.err.join("")).not.toContain("erasure saved");
      expect(failed.err.join("")).not.toContain("No local pseudonym key remains");

      rmSync(keysPath, { recursive: true, force: true });
      writeFileSync(keysPath, originalKeys);

      const restoredPseudonyms = new PseudonymService(keysPath);
      const restoredStore = new EntitlementStore(TEST_ENTITLEMENTS_DEMO_CONFIG, statePath);
      restoredPseudonyms.blockErased((buyerId) => restoredStore.isErased(buyerId));
      const restoredToolkit = new DsrToolkit({
        store: restoredStore,
        ledger: createMemoryLedger(restoredPseudonyms),
      });
      const restoredLike = realToolkitLike(restoredToolkit, () =>
        restoredPseudonyms.isPersistenceHealthy()
      );
      const restored = capture();
      const restoredCode = await runDsrCli(["suppress", id], {
        makeToolkit: () => restoredLike,
        ...restored.sink,
      });

      expect(restoredCode).toBe(0);
      const result = JSON.parse(restored.out.join("")) as DsrSuppressResult;
      expect(result.already_erased).toBe(true);
      expect(result.key_shredded).toBe(true);
      expect(readFileSync(keysPath, "utf-8")).not.toContain(id);
      expect(restored.err.join("")).toBe(erasureSaved(id));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runDsrCli — usage errors fail before touching any store", () => {
  it.each([
    ["no arguments", [] as string[]],
    ["missing buyer_id", ["export"]],
    ["unknown command", ["delete", "buyer-1"]],
  ])("%s → exit 1, prints usage, never builds the toolkit", async (_label, argv) => {
    const makeToolkit = vi.fn();
    const { err, sink } = capture();

    const code = await runDsrCli(argv, { makeToolkit, ...sink });

    expect(code).toBe(1);
    expect(err.join("")).toContain("Usage: gam-seller-dsr");
    // Deferred wiring: a usage error must not construct the file-backed stores (no disk I/O).
    expect(makeToolkit).not.toHaveBeenCalled();
  });
});

describe("packaging contract — the CLI reaches an installed publisher (D6)", () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8")) as {
    bin: Record<string, string>;
    files: string[];
  };

  it("exposes a gam-seller-dsr bin that points into the shipped dist/", () => {
    expect(pkg.bin["gam-seller-dsr"]).toBe("dist/dsr/cli.js");
  });

  it("ships dist/ so the bin is present in the published package", () => {
    expect(pkg.files).toContain("dist");
  });

  it("keeps a shebang on the CLI source so the built bin is executable", () => {
    const src = readFileSync(join(repoRoot, "src", "dsr", "cli.ts"), "utf-8");
    expect(src.startsWith("#!")).toBe(true);
  });
});
