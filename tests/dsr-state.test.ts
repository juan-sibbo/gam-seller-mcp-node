import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { erasedBuyerCheck, hashBuyerId, loadDsrState, saveDsrState, validateDsrState } from "../src/policy/dsr-state.js";
import { EntitlementStore, type BuyerDsrStatus, type EntitlementsConfig } from "../src/policy/entitlements.js";
import { setStateGuard } from "../src/state-guard.js";
import { AllowedSurface } from "../src/policy/types.js";

// A0 — persistent DSR overlay: DSR overrides (restrict/reinstate/erase) survive a restart,
// stay separate from the operator's entitlements config, and fail closed on corruption.

const CONFIG: EntitlementsConfig = {
  entitlements: [
    { buyer_id: "buyer-a", surfaces: [AllowedSurface.DISCOVERY], scopes: ["gam.readonly"], phase: "phase-1-readonly" },
    { buyer_id: "buyer-b", surfaces: [AllowedSurface.DISCOVERY], scopes: ["gam.readonly"], phase: "phase-1-readonly" },
  ],
};

describe("dsr-state module", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dsr-state-"));
    path = join(dir, "dsr-state.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns an empty overlay when the file is missing (first run)", () => {
    expect(loadDsrState(path)).toEqual({ suppressed: [], restricted: [] });
  });

  it("fails closed on a corrupt overlay file (does not silently drop overrides)", () => {
    writeFileSync(path, "{ this is not json", "utf-8");
    expect(() => loadDsrState(path)).toThrow(/fail-closed/i);
  });

  it("rejects an overlay whose fields are not string arrays", () => {
    expect(() => validateDsrState({ suppressed: "buyer-a", restricted: [] })).toThrow(/suppressed/);
    expect(() => validateDsrState({ suppressed: [], restricted: [1, 2] })).toThrow(/restricted/);
  });

  it("round-trips save -> load", () => {
    const state = { suppressed: ["buyer-a"], restricted: ["buyer-b"] };
    saveDsrState(path, state);
    expect(loadDsrState(path)).toEqual(state);
  });

  it("fails closed on a non-ENOENT read error (does not conflate unreadable with absent)", () => {
    // Reading the directory itself yields EISDIR, not ENOENT — must throw, not return empty.
    expect(() => loadDsrState(dir)).toThrow(/fail-closed/i);
  });

  it("writes atomically with owner-only permissions and leaves no temp file", () => {
    saveDsrState(path, { suppressed: ["buyer-a"], restricted: [] });
    expect(existsSync(`${path}.tmp`)).toBe(false);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("EntitlementStore persistence (DSR overlay)", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dsr-store-"));
    path = join(dir, "dsr-state.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("persists an Art. 18 restriction across a reload", () => {
    const store = new EntitlementStore(CONFIG, path);
    expect(store.suspend("buyer-a")).toBe(true);

    const reloaded = new EntitlementStore(CONFIG, path);
    expect(reloaded.isSuspended("buyer-a")).toBe(true);
    expect(reloaded.get("buyer-a")).toBeUndefined(); // DENY (Default-Deny takes over)
    expect(reloaded.get("buyer-b")).toBeDefined();    // untouched
  });

  it("persists an Art. 18 reinstatement across a reload", () => {
    const store = new EntitlementStore(CONFIG, path);
    store.suspend("buyer-a");
    expect(store.reinstate("buyer-a")).toBe(true);

    const reloaded = new EntitlementStore(CONFIG, path);
    expect(reloaded.isSuspended("buyer-a")).toBe(false);
    expect(reloaded.get("buyer-a")).toBeDefined();
  });

  it("keeps an Art. 17 erasure durable even when the config still grants the buyer", () => {
    const store = new EntitlementStore(CONFIG, path);
    store.remove("buyer-a");

    // Same CONFIG still lists buyer-a, but the erasure overlay must win.
    const reloaded = new EntitlementStore(CONFIG, path);
    expect(reloaded.get("buyer-a")).toBeUndefined();
    expect(reloaded.isSuspended("buyer-a")).toBe(false);
    expect(reloaded.get("buyer-b")).toBeDefined();
  });

  it("applies erasure precedence over restriction when both are present in the overlay", () => {
    saveDsrState(path, { suppressed: ["buyer-a"], restricted: ["buyer-a"] });
    const store = new EntitlementStore(CONFIG, path);
    expect(store.get("buyer-a")).toBeUndefined();
    expect(store.isSuspended("buyer-a")).toBe(false); // erased, not merely suspended
  });

  it("fails closed on construction when the overlay is corrupt", () => {
    writeFileSync(path, "not json at all", "utf-8");
    expect(() => new EntitlementStore(CONFIG, path)).toThrow(/fail-closed/i);
  });

  it("writes no overlay file for an in-memory store (legacy behavior unchanged)", () => {
    const store = new EntitlementStore(CONFIG); // no persistPath
    store.suspend("buyer-a");
    store.remove("buyer-b");
    expect(existsSync(path)).toBe(false);
    expect(store.get("buyer-a")).toBeUndefined();
  });
});

describe("restrictions are independent of the config", () => {
  let dir: string;
  let path: string;

  const ONLY_A: EntitlementsConfig = { entitlements: [CONFIG.entitlements[0]] };

  type DiskState = { schema_version?: number; suppressed: string[]; restricted: string[] };
  const readDisk = (): DiskState => JSON.parse(readFileSync(path, "utf-8")) as DiskState;
  const diskText = (): string => readFileSync(path, "utf-8");

  const seedRestrictedB = (): void => {
    writeFileSync(
      path,
      JSON.stringify({ schema_version: 1, suppressed: [], restricted: ["buyer-b"] }),
      "utf-8"
    );
  };

  const expectBStillDeniedWithFullConfig = (): void => {
    const full = new EntitlementStore(CONFIG, path);
    expect(full.get("buyer-b")).toBeUndefined();
    expect(full.has("buyer-b")).toBe(false);
    expect(full.isSuspended("buyer-b")).toBe(true);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dsr-store-independent-"));
    path = join(dir, "dsr-state.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps buyer-b restricted across suspend, reinstate and remove of buyer-a with ONLY_A", () => {
    seedRestrictedB();
    const suspendedStore = new EntitlementStore(ONLY_A, path);
    expect(suspendedStore.suspend("buyer-a")).toBe(true);
    expect(readDisk().restricted).toContain("buyer-a");
    expect(readDisk().restricted).toContain("buyer-b");
    expectBStillDeniedWithFullConfig();

    seedRestrictedB();
    const reinstatedStore = new EntitlementStore(ONLY_A, path);
    expect(reinstatedStore.suspend("buyer-a")).toBe(true);
    expect(reinstatedStore.reinstate("buyer-a")).toBe(true);
    expect(readDisk().restricted).toContain("buyer-b");
    expect(readDisk().restricted).not.toContain("buyer-a");
    expectBStillDeniedWithFullConfig();

    seedRestrictedB();
    const removedStore = new EntitlementStore(ONLY_A, path);
    expect(removedStore.remove("buyer-a")).toBe(true);
    expect(readDisk().restricted).toContain("buyer-b");
    expect(readDisk().suppressed).toContain(hashBuyerId("buyer-a"));
    expectBStillDeniedWithFullConfig();
  });

  it("migrates a legacy overlay with ONLY_A without dropping buyer-b", () => {
    writeFileSync(
      path,
      JSON.stringify({ suppressed: ["buyer-x"], restricted: ["buyer-b"] }),
      "utf-8"
    );

    new EntitlementStore(ONLY_A, path);

    const disk = readDisk();
    expect(disk.schema_version).toBe(1);
    expect(disk.suppressed).toEqual([hashBuyerId("buyer-x")]);
    expect(disk.restricted).toEqual(["buyer-b"]);
    expect(diskText()).not.toContain("buyer-x");
    expectBStillDeniedWithFullConfig();
  });

  it("reinstate with ONLY_A lifts the restriction without granting access", () => {
    seedRestrictedB();
    const store = new EntitlementStore(ONLY_A, path);
    expect(store.reinstate("buyer-b")).toBe(true);
    expect(readDisk().restricted).not.toContain("buyer-b");
    expect(store.get("buyer-b")).toBeUndefined();
    expect(store.has("buyer-b")).toBe(false);

    const full = new EntitlementStore(CONFIG, path);
    expect(full.get("buyer-b")).toBeDefined();
  });

  it("remove with ONLY_A hashes buyer-b and keeps it denied with full config", () => {
    seedRestrictedB();
    const store = new EntitlementStore(ONLY_A, path);
    store.remove("buyer-b");
    expect(diskText()).not.toContain("buyer-b");
    expect(readDisk().suppressed).toContain(hashBuyerId("buyer-b"));

    const full = new EntitlementStore(CONFIG, path);
    expect(full.get("buyer-b")).toBeUndefined();
    expect(full.isSuspended("buyer-b")).toBe(false);
  });

  it("remove of a restricted buyer that is also granted returns true and removes it from disk", () => {
    seedRestrictedB();
    const store = new EntitlementStore(CONFIG, path);
    expect(store.remove("buyer-b")).toBe(true);
    expect(diskText()).not.toContain("buyer-b");

    const reloaded = new EntitlementStore(CONFIG, path);
    expect(reloaded.get("buyer-b")).toBeUndefined();
  });

  it("suspend of a suppressed granted buyer returns false and writes no raw id; unknown writes nothing", () => {
    writeFileSync(
      path,
      JSON.stringify({ schema_version: 1, suppressed: [hashBuyerId("buyer-a")], restricted: [] }),
      "utf-8"
    );
    const store = new EntitlementStore(CONFIG, path);
    expect(store.suspend("buyer-a")).toBe(false);
    expect(diskText()).not.toContain("buyer-a");

    const before = readFileSync(path);
    expect(store.suspend("unknown-buyer")).toBe(false);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("keeps both buyers restricted while config membership changes (restrict A, drop A, restrict B, re-add A)", () => {
    const ONLY_B: EntitlementsConfig = { entitlements: [CONFIG.entitlements[1]] };
    const first = new EntitlementStore(CONFIG, path);
    expect(first.suspend("buyer-a")).toBe(true);

    const withoutA = new EntitlementStore(ONLY_B, path);
    expect(withoutA.suspend("buyer-b")).toBe(true);

    const full = new EntitlementStore(CONFIG, path);
    expect(full.get("buyer-a")).toBeUndefined();
    expect(full.get("buyer-b")).toBeUndefined();
    expect(full.isSuspended("buyer-a")).toBe(true);
    expect(full.isSuspended("buyer-b")).toBe(true);
  });
});

// E05-1 — save failure must leave EntitlementStore memory unchanged, and status/erasure checks
// must agree across v1 and legacy overlays.
describe("save failure atomicity and DSR status", () => {
  let dir: string;
  let path: string;
  const refuseSave = (): void => {
    setStateGuard(() => {
      throw new Error("save refused");
    });
  };
  const snapshot = (store: EntitlementStore, ids: string[]): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const id of ids) {
      out[id] = { has: store.has(id), suspended: store.isSuspended(id), status: store.status(id), erased: store.isErased(id) };
    }
    return out;
  };
  const seed = (state: { schema_version?: number; suppressed: string[]; restricted: string[] }): Buffer => {
    saveDsrState(path, state);
    return readFileSync(path);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dsr-atomic-"));
    path = join(dir, "dsr-state.json");
  });

  afterEach(() => {
    setStateGuard(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it("A1: failed suspend throws, keeps buyer served, and retries after recovery", () => {
    const before = seed({ schema_version: 1, suppressed: [], restricted: [] });
    const store = new EntitlementStore(CONFIG, path);
    refuseSave();
    expect(() => store.suspend("buyer-a")).toThrow("save refused");
    expect(store.has("buyer-a")).toBe(true);
    expect(store.get("buyer-a")).toBeDefined();
    expect(store.isSuspended("buyer-a")).toBe(false);
    expect(readFileSync(path).equals(before)).toBe(true);

    setStateGuard(null);
    expect(store.suspend("buyer-a")).toBe(true);
    expect(store.isSuspended("buyer-a")).toBe(true);
    expect(store.has("buyer-a")).toBe(false);
  });

  it("A2: failed reinstate throws and keeps buyer restricted and denied", () => {
    const before = seed({ schema_version: 1, suppressed: [], restricted: ["buyer-a"] });
    const store = new EntitlementStore(CONFIG, path);
    expect(store.isSuspended("buyer-a")).toBe(true);
    expect(store.has("buyer-a")).toBe(false);
    refuseSave();
    expect(() => store.reinstate("buyer-a")).toThrow("save refused");
    expect(store.isSuspended("buyer-a")).toBe(true);
    expect(store.get("buyer-a")).toBeUndefined();
    expect(store.has("buyer-a")).toBe(false);
    expect(readFileSync(path).equals(before)).toBe(true);

    setStateGuard(null);
    expect(store.reinstate("buyer-a")).toBe(true);
    expect(store.isSuspended("buyer-a")).toBe(false);
    expect(store.get("buyer-a")).toBeDefined();
  });

  it("A3: failed remove throws, leaves prior state intact, and retries return true", () => {
    const before = seed({ schema_version: 1, suppressed: [], restricted: ["buyer-b"] });
    const store = new EntitlementStore(CONFIG, path);
    refuseSave();
    expect(() => store.remove("buyer-a")).toThrow("save refused");
    expect(store.has("buyer-a")).toBe(true);
    expect(store.status("buyer-a")).toEqual({ in_config: true, restricted: false, erased: false });
    expect(() => store.remove("buyer-b")).toThrow("save refused");
    expect(store.isSuspended("buyer-b")).toBe(true);
    expect(store.has("buyer-b")).toBe(false);
    expect(store.status("buyer-b")).toEqual({ in_config: true, restricted: true, erased: false });
    expect(readFileSync(path).equals(before)).toBe(true);

    setStateGuard(null);
    expect(store.remove("buyer-a")).toBe(true);
    expect(store.remove("buyer-b")).toBe(true);
    expect(store.status("buyer-a")).toEqual({ in_config: false, restricted: false, erased: true });
    expect(store.status("buyer-b")).toEqual({ in_config: false, restricted: false, erased: true });
  });

  it("A4: after failed writes, a reopened store matches memory and bytes stay pre-failure", () => {
    const check = (state: { schema_version?: number; suppressed: string[]; restricted: string[] }, act: (s: EntitlementStore) => void): void => {
      const before = seed(state);
      const store = new EntitlementStore(CONFIG, path);
      refuseSave();
      expect(() => act(store)).toThrow("save refused");
      setStateGuard(null);
      expect(readFileSync(path).equals(before)).toBe(true);
      const reopened = new EntitlementStore(CONFIG, path);
      const ids = ["buyer-a", "buyer-b"];
      expect(snapshot(reopened, ids)).toEqual(snapshot(store, ids));
    };
    check({ schema_version: 1, suppressed: [], restricted: [] }, (s) => s.suspend("buyer-a"));
    check({ schema_version: 1, suppressed: [], restricted: ["buyer-a"] }, (s) => s.reinstate("buyer-a"));
    check({ schema_version: 1, suppressed: [], restricted: ["buyer-b"] }, (s) => s.remove("buyer-b"));
  });

  it("A5: erasedBuyerCheck recognises only suppressed buyers in v1, legacy and empty overlays", () => {
    const v1 = erasedBuyerCheck({ schema_version: 1, suppressed: [hashBuyerId("erased-v1")], restricted: ["restricted-1"] });
    expect(v1("erased-v1")).toBe(true);
    expect(v1("restricted-1")).toBe(false);
    expect(v1("other")).toBe(false);

    const legacy = erasedBuyerCheck({ suppressed: ["erased-legacy"], restricted: [] });
    expect(legacy("erased-legacy")).toBe(true);
    expect(legacy("erased-v1")).toBe(false);
    expect(legacy(hashBuyerId("erased-legacy"))).toBe(false);

    const empty = erasedBuyerCheck({ schema_version: 1, suppressed: [], restricted: [] });
    expect(empty("erased-v1")).toBe(false);
    expect(empty("buyer-a")).toBe(false);

    const legacyEmpty = erasedBuyerCheck({ suppressed: [], restricted: [] });
    expect(legacyEmpty("buyer-a")).toBe(false);
  });

  it("A6: status yields five distinct outcomes and survives reopening", () => {
    const cfg: EntitlementsConfig = {
      entitlements: [
        { buyer_id: "granted", surfaces: [AllowedSurface.DISCOVERY], scopes: ["gam.readonly"], phase: "phase-1-readonly" },
        { buyer_id: "restricted-granted", surfaces: [AllowedSurface.DISCOVERY], scopes: ["gam.readonly"], phase: "phase-1-readonly" },
        { buyer_id: "suppressed-granted", surfaces: [AllowedSurface.DISCOVERY], scopes: ["gam.readonly"], phase: "phase-1-readonly" },
      ],
    };
    seed({
      schema_version: 1,
      suppressed: [hashBuyerId("suppressed-granted")],
      restricted: ["restricted-granted", "restricted-only"],
    });
    const store = new EntitlementStore(cfg, path);
    const expected: Record<string, BuyerDsrStatus> = {
      granted: { in_config: true, restricted: false, erased: false },
      "restricted-granted": { in_config: true, restricted: true, erased: false },
      "restricted-only": { in_config: false, restricted: true, erased: false },
      "suppressed-granted": { in_config: false, restricted: false, erased: true },
      unknown: { in_config: false, restricted: false, erased: false },
    };
    for (const [id, st] of Object.entries(expected)) expect(store.status(id)).toEqual(st);
    const distinct = new Set(Object.keys(expected).map((id) => JSON.stringify(store.status(id))));
    expect(distinct.size).toBe(5);
    expect(store.isErased("suppressed-granted")).toBe(true);
    expect(store.isErased("granted")).toBe(false);

    const reopened = new EntitlementStore(cfg, path);
    for (const [id, st] of Object.entries(expected)) expect(reopened.status(id)).toEqual(st);
  });
});
