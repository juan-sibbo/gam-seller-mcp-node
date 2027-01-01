import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Denylist } from "../src/identity/denylist.js";
import { loadOrCreateKeyPair } from "../src/identity/keystore.js";
import { PseudonymService } from "../src/audit/pseudonym.js";
import { RetentionService } from "../src/audit/retention.js";
import { AuditLedger } from "../src/audit/ledger.js";
import { IntentStore } from "../src/intent/store.js";
import { loadDsrState, saveDsrState } from "../src/policy/dsr-state.js";
import { EntitlementStore } from "../src/policy/entitlements.js";
import { createMemoryAnchor } from "../src/audit/anchor.js";
import { EventClass } from "../src/audit/event.js";
import { setStateGuard } from "../src/state-guard.js";

const FAIL_CLOSED = "refusing to start (fail-closed)";
const RETENTION_CFG = { hot_days: 90, archive_months: 12 };

const ARCHIVED_EVENT = {
  seq: 0,
  event_class: "token_issuance",
  payload: {},
  timestamp: "2026-01-01T00:00:00.000Z",
  prev_hash: "",
  hash: "event-hash",
};

const dirs: string[] = [];

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  setStateGuard(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function rejection(load: () => unknown): Promise<string> {
  try {
    await load();
  } catch (err) {
    if (!(err instanceof Error)) throw new Error("expected an Error rejection");
    return err.message;
  }
  throw new Error("expected rejection but the call succeeded");
}

async function expectRejectUnchanged(
  path: string,
  load: () => unknown,
  pattern: RegExp
): Promise<string> {
  const before = readFileSync(path);
  const message = await rejection(load);
  expect(message).toMatch(pattern);
  expect(readFileSync(path).equals(before)).toBe(true);
  return message;
}

async function expectStoreReject(
  path: string,
  load: () => unknown,
  prefix: string
): Promise<string> {
  const message = await expectRejectUnchanged(path, load, /fail-closed/i);
  expect(message).toContain(prefix);
  expect(message).toContain(path);
  expect(message).toContain(FAIL_CLOSED);
  return message;
}

function expectInvalidJson(message: string): void {
  expect(message).toContain("invalid JSON");
  expect(message).not.toContain("Unexpected end of JSON input");
}

async function expectReadError(path: string, prefix: string, load: () => unknown): Promise<void> {
  const message = await rejection(load);
  expect(message).toContain(prefix);
  expect(message).toContain(path);
  expect(message).toContain("EISDIR");
  expect(message).toContain(FAIL_CLOSED);
}

describe("strict state load — denylist", () => {
  const PREFIX = "[denylist]";

  it("missing file is an empty denylist and creates nothing", () => {
    const path = join(tmp("strict-denylist-"), "denylist.json");
    const denylist = new Denylist(path);
    expect(denylist.size()).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it("directory path fails closed with path, code and prefix", async () => {
    const path = join(tmp("strict-denylist-"), "dir");
    mkdirSync(path);
    await expectReadError(path, PREFIX, () => new Denylist(path));
  });

  it("empty file (0 bytes) is corrupt and unchanged", async () => {
    const path = join(tmp("strict-denylist-"), "denylist.json");
    writeFileSync(path, "", "utf-8");
    const message = await expectStoreReject(path, () => new Denylist(path), PREFIX);
    expectInvalidJson(message);
  });

  it("invalid JSON fails closed without leaking content", async () => {
    const path = join(tmp("strict-denylist-"), "denylist.json");
    writeFileSync(path, '{"entries":[{"jti":"SYNTHETIC_LEAK_MARKER"', "utf-8");
    const message = await expectStoreReject(path, () => new Denylist(path), PREFIX);
    expectInvalidJson(message);
    expect(message).not.toContain("SYNTHETIC_LEAK_MARKER");
  });

  const invalidStructures: Array<[string, unknown]> = [
    ["top-level array", []],
    ["missing entries", {}],
    ["entries not array", { entries: "nope" }],
    ["null element", { entries: [null] }],
    ["empty jti", { entries: [{ jti: "", expiresAt: Date.now() + 60_000 }] }],
    ["non-string jti", { entries: [{ jti: 123, expiresAt: Date.now() + 60_000 }] }],
    ["null expiresAt", { entries: [{ jti: "j", expiresAt: null }] }],
    ["string expiresAt", { entries: [{ jti: "j", expiresAt: "soon" }] }],
    [
      "invalid expired entry is still validated",
      { entries: [{ jti: "", expiresAt: Date.now() - 60_000 }] },
    ],
  ];

  for (const [name, body] of invalidStructures) {
    it(`invalid structure fails closed and unchanged: ${name}`, async () => {
      const path = join(tmp("strict-denylist-"), "denylist.json");
      writeFileSync(path, JSON.stringify(body), "utf-8");
      await expectStoreReject(path, () => new Denylist(path), PREFIX);
    });
  }

  it("structure error does not leak the jti value", async () => {
    const path = join(tmp("strict-denylist-"), "denylist.json");
    writeFileSync(
      path,
      JSON.stringify({ entries: [{ jti: "SYNTHETIC_LEAK_MARKER", expiresAt: "not-a-number" }] }),
      "utf-8"
    );
    const message = await expectStoreReject(path, () => new Denylist(path), PREFIX);
    expect(message).not.toContain("SYNTHETIC_LEAK_MARKER");
  });

  it("loads valid entries and drops naturally expired ones, without writing", () => {
    const dir = tmp("strict-denylist-");
    const path = join(dir, "denylist.json");
    const now = Date.now();
    writeFileSync(
      path,
      JSON.stringify({
        entries: [
          { jti: "live-jti", expiresAt: now + 60_000 },
          { jti: "expired-jti", expiresAt: now - 60_000 },
        ],
      }),
      "utf-8"
    );
    const before = readFileSync(path);
    const denylist = new Denylist(path);
    expect(denylist.size()).toBe(1);
    expect(denylist.has("live-jti")).toBe(true);
    expect(denylist.has("expired-jti")).toBe(false);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("guard: add throws and leaves the file unchanged", () => {
    const dir = tmp("guard-denylist-");
    const path = join(dir, "denylist.json");
    const denylist = new Denylist(path);
    denylist.add("jti-1", Date.now() + 60_000);
    const before = readFileSync(path);
    setStateGuard(() => {
      throw new Error("lost");
    });
    expect(() => denylist.add("jti-2", Date.now() + 60_000)).toThrow("lost");
    expect(readFileSync(path).equals(before)).toBe(true);
  });
});

describe("strict state load — intents", () => {
  const PREFIX = "[intent]";

  function baseIntent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      intent_id: "intent-1",
      buyer_id: "buyer-1",
      family_id: "fam-1",
      period: "2026-Q4",
      firm_price: 2.5,
      currency: "EUR",
      status: "active",
      created_at: "2026-01-01T00:00:00.000Z",
      expires_at: "2026-01-01T00:15:00.000Z",
      ...overrides,
    };
  }

  it("missing file is an empty store and creates nothing", () => {
    const path = join(tmp("strict-intent-"), "intents.json");
    const store = new IntentStore(undefined, path);
    expect(store.size()).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it("directory path fails closed with path, code and prefix", async () => {
    const path = join(tmp("strict-intent-"), "dir");
    mkdirSync(path);
    await expectReadError(path, PREFIX, () => new IntentStore(undefined, path));
  });

  it("empty file (0 bytes) is corrupt and unchanged", async () => {
    const path = join(tmp("strict-intent-"), "intents.json");
    writeFileSync(path, "", "utf-8");
    const message = await expectStoreReject(
      path,
      () => new IntentStore(undefined, path),
      PREFIX
    );
    expectInvalidJson(message);
  });

  it("invalid JSON fails closed without leaking content", async () => {
    const path = join(tmp("strict-intent-"), "intents.json");
    writeFileSync(path, '{"intents":[{"buyer_id":"SYNTHETIC_LEAK_MARKER"', "utf-8");
    const message = await expectStoreReject(
      path,
      () => new IntentStore(undefined, path),
      PREFIX
    );
    expectInvalidJson(message);
    expect(message).not.toContain("SYNTHETIC_LEAK_MARKER");
  });

  const invalidStructures: Array<[string, unknown]> = [
    ["top-level array", []],
    ["missing intents", {}],
    ["intents not array", { intents: null }],
    ["null element", { intents: [null] }],
    ["empty intent_id", { intents: [baseIntent({ intent_id: "" })] }],
    ["empty buyer_id", { intents: [baseIntent({ buyer_id: "" })] }],
    ["empty family_id", { intents: [baseIntent({ family_id: "" })] }],
    ["empty period", { intents: [baseIntent({ period: "" })] }],
    ["empty currency", { intents: [baseIntent({ currency: "" })] }],
    ["negative firm_price", { intents: [baseIntent({ firm_price: -0.01 })] }],
    ["string firm_price", { intents: [baseIntent({ firm_price: "2.5" })] }],
    ["invalid status", { intents: [baseIntent({ status: "pending" })] }],
    ["unparseable created_at", { intents: [baseIntent({ created_at: "not-a-date" })] }],
    ["unparseable expires_at", { intents: [baseIntent({ expires_at: "not-a-date" })] }],
    ["number expires_at", { intents: [baseIntent({ expires_at: 123 })] }],
    [
      "duplicate intent_id",
      { intents: [baseIntent(), baseIntent({ buyer_id: "buyer-2" })] },
    ],
  ];

  for (const [name, body] of invalidStructures) {
    it(`invalid structure fails closed and unchanged: ${name}`, async () => {
      const path = join(tmp("strict-intent-"), "intents.json");
      writeFileSync(path, JSON.stringify(body), "utf-8");
      await expectStoreReject(path, () => new IntentStore(undefined, path), PREFIX);
    });
  }

  it("structure error never leaks the clear buyer_id", async () => {
    const path = join(tmp("strict-intent-"), "intents.json");
    writeFileSync(
      path,
      JSON.stringify({
        intents: [baseIntent({ buyer_id: "SYNTHETIC_BUYER_MARKER", firm_price: -1 })],
      }),
      "utf-8"
    );
    const message = await expectStoreReject(
      path,
      () => new IntentStore(undefined, path),
      PREFIX
    );
    expect(message).not.toContain("SYNTHETIC_BUYER_MARKER");
  });

  it("loads an already-expired active intent AS-IS so the boot sweep expiring it", () => {
    const dir = tmp("strict-intent-");
    const path = join(dir, "intents.json");
    writeFileSync(
      path,
      JSON.stringify({
        intents: [
          baseIntent({
            created_at: "2019-12-31T23:59:00.000Z",
            expires_at: "2020-01-01T00:00:00.000Z",
          }),
        ],
      }),
      "utf-8"
    );
    const store = new IntentStore(undefined, path);
    expect(store.size()).toBe(1);
    const expired = store.sweepExpired(new Date());
    expect(expired.map((i) => i.intent_id)).toEqual(["intent-1"]);
    expect(expired[0].status).toBe("expired");
  });

  it("guard: create throws and leaves the file unchanged", () => {
    const dir = tmp("guard-intent-");
    const path = join(dir, "intents.json");
    const store = new IntentStore(undefined, path);
    store.create({
      buyer_id: "buyer-1",
      family_id: "fam-1",
      period: "2026-Q4",
      firm_price: 2.5,
      currency: "EUR",
      price_valid_until: "2099-01-01T00:00:00.000Z",
    });
    const before = readFileSync(path);
    setStateGuard(() => {
      throw new Error("lost");
    });
    expect(() =>
      store.create({
        buyer_id: "buyer-2",
        family_id: "fam-1",
        period: "2026-Q4",
        firm_price: 2.5,
        currency: "EUR",
        price_valid_until: "2099-01-01T00:00:00.000Z",
      })
    ).toThrow("lost");
    expect(readFileSync(path).equals(before)).toBe(true);
  });
});

describe("strict state load — pseudonyms", () => {
  const PREFIX = "[pseudonym]";
  const HEX_KEY = "ab".repeat(32);

  it("missing file is an empty key store and creates nothing", () => {
    const path = join(tmp("strict-pseudonym-"), "keys.json");
    const service = new PseudonymService(path);
    expect(service.keyCount()).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it("directory path fails closed with path, code and prefix", async () => {
    const path = join(tmp("strict-pseudonym-"), "dir");
    mkdirSync(path);
    await expectReadError(path, PREFIX, () => new PseudonymService(path));
  });

  it("empty file (0 bytes) is corrupt and unchanged", async () => {
    const path = join(tmp("strict-pseudonym-"), "keys.json");
    writeFileSync(path, "", "utf-8");
    const message = await expectStoreReject(path, () => new PseudonymService(path), PREFIX);
    expectInvalidJson(message);
  });

  it("invalid JSON fails closed without leaking content", async () => {
    const path = join(tmp("strict-pseudonym-"), "keys.json");
    writeFileSync(path, '{"keys":{"buyer-a":"SYNTHETIC_LEAK_MARKER"', "utf-8");
    const message = await expectStoreReject(path, () => new PseudonymService(path), PREFIX);
    expectInvalidJson(message);
    expect(message).not.toContain("SYNTHETIC_LEAK_MARKER");
  });

  const invalidStructures: Array<[string, unknown]> = [
    ["top-level array", []],
    ["missing keys", {}],
    ["keys null", { keys: null }],
    ["keys array", { keys: [] }],
    ["value null", { keys: { "buyer-a": null } }],
    ["value number", { keys: { "buyer-a": 123 } }],
    ["legacy empty key", { keys: { "buyer-a": "" } }],
    ["legacy odd hex key", { keys: { "buyer-a": "abc" } }],
    ["legacy non-hex key", { keys: { "buyer-a": "zz" } }],
    ["unsupported version", { version: 3, keys: {} }],
    ["record missing key", { version: 2, keys: { "buyer-a": { created_at: 1 } } }],
    [
      "record invalid key hex",
      { version: 2, keys: { "buyer-a": { key: "xyz", created_at: 1, last_used_at: 2 } } },
    ],
    [
      "record created_at not finite number",
      { version: 2, keys: { "buyer-a": { key: HEX_KEY, created_at: "now" } } },
    ],
    [
      "record last_used_at null",
      { version: 2, keys: { "buyer-a": { key: HEX_KEY, last_used_at: null } } },
    ],
  ];

  for (const [name, body] of invalidStructures) {
    it(`invalid structure fails closed and unchanged: ${name}`, async () => {
      const path = join(tmp("strict-pseudonym-"), "keys.json");
      writeFileSync(path, JSON.stringify(body), "utf-8");
      const message = await expectStoreReject(path, () => new PseudonymService(path), PREFIX);
      expect(message).toContain("invalid structure");
    });
  }

  it("structure error never leaks file content", async () => {
    const path = join(tmp("strict-pseudonym-"), "keys.json");
    writeFileSync(
      path,
      JSON.stringify({ keys: { "buyer-a": "SYNTHETIC_LEAK_MARKER" } }),
      "utf-8"
    );
    const message = await expectStoreReject(path, () => new PseudonymService(path), PREFIX);
    expect(message).toContain("invalid structure");
    expect(message).not.toContain("SYNTHETIC_LEAK_MARKER");
  });

  it("legacy flat hex schema still loads with a fresh inactivity clock and without writing", () => {
    const dir = tmp("strict-pseudonym-");
    const path = join(dir, "keys.json");
    writeFileSync(path, JSON.stringify({ keys: { "buyer-a": HEX_KEY } }), "utf-8");
    const before = readFileSync(path);
    const service = new PseudonymService(path);
    expect(service.hasKey("buyer-a")).toBe(true);
    const p1 = service.pseudonymize("buyer-a");
    expect(readFileSync(path).equals(before)).toBe(true);
    const reloaded = new PseudonymService(path);
    expect(reloaded.pseudonymize("buyer-a")).toBe(p1);
    expect(reloaded.shredInactive(Date.now() - 365 * 24 * 60 * 60 * 1000)).toBe(0);
  });

  it("v2 records allow absent timestamps and accept finite ones", () => {
    const dir = tmp("strict-pseudonym-");
    const path = join(dir, "keys.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        keys: {
          "buyer-a": { key: HEX_KEY },
          "buyer-b": { key: HEX_KEY, created_at: 1, last_used_at: 2 },
        },
      }),
      "utf-8"
    );
    const service = new PseudonymService(path);
    expect(service.hasKey("buyer-a")).toBe(true);
    expect(service.hasKey("buyer-b")).toBe(true);
  });

  it("guard: key creation throws and leaves the file unchanged", () => {
    const dir = tmp("guard-pseudonym-");
    const path = join(dir, "keys.json");
    const service = new PseudonymService(path);
    service.pseudonymize("buyer-a");
    const before = readFileSync(path);
    setStateGuard(() => {
      throw new Error("lost");
    });
    expect(() => service.pseudonymize("buyer-b")).toThrow("lost");
    expect(readFileSync(path).equals(before)).toBe(true);
  });
});

describe("strict state load — retention", () => {
  const PREFIX = "[retention]";

  function baseSegment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      from_seq: 0,
      to_seq: 1,
      head_hash: "head-hash",
      closed_at: "2026-01-01T00:00:00.000Z",
      entry_count: 2,
      entries: [],
      ...overrides,
    };
  }

  it("missing file is an empty archive and creates nothing", () => {
    const path = join(tmp("strict-retention-"), "archive.json");
    const retention = new RetentionService(RETENTION_CFG, createMemoryAnchor(), path);
    expect(retention.segmentCount()).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it("directory path fails closed with path, code and prefix", async () => {
    const path = join(tmp("strict-retention-"), "dir");
    mkdirSync(path);
    await expectReadError(
      path,
      PREFIX,
      () => new RetentionService(RETENTION_CFG, createMemoryAnchor(), path)
    );
  });

  it("empty file (0 bytes) is corrupt and unchanged", async () => {
    const path = join(tmp("strict-retention-"), "archive.json");
    writeFileSync(path, "", "utf-8");
    const message = await expectStoreReject(
      path,
      () => new RetentionService(RETENTION_CFG, createMemoryAnchor(), path),
      PREFIX
    );
    expectInvalidJson(message);
  });

  it("invalid JSON fails closed without leaking content", async () => {
    const path = join(tmp("strict-retention-"), "archive.json");
    writeFileSync(path, '[{"head_hash":"SYNTHETIC_LEAK_MARKER"', "utf-8");
    const message = await expectStoreReject(
      path,
      () => new RetentionService(RETENTION_CFG, createMemoryAnchor(), path),
      PREFIX
    );
    expectInvalidJson(message);
    expect(message).not.toContain("SYNTHETIC_LEAK_MARKER");
  });

  const invalidStructures: Array<[string, unknown]> = [
    ["top-level object", {}],
    ["null element", [null]],
    ["string element", ["segment"]],
    ["negative from_seq", [baseSegment({ from_seq: -1 })]],
    ["non-integer from_seq", [baseSegment({ from_seq: 0.5 })]],
    ["non-number from_seq", [baseSegment({ from_seq: "0" })]],
    ["negative to_seq", [baseSegment({ to_seq: -1 })]],
    ["from_seq greater than to_seq", [baseSegment({ from_seq: 2, to_seq: 1 })]],
    ["empty head_hash", [baseSegment({ head_hash: "" })]],
    ["non-string head_hash", [baseSegment({ head_hash: 123 })]],
    ["unparseable closed_at", [baseSegment({ closed_at: "not-a-date" })]],
    ["number closed_at", [baseSegment({ closed_at: 123 })]],
    ["negative entry_count", [baseSegment({ entry_count: -1 })]],
    ["non-integer entry_count", [baseSegment({ entry_count: 1.5 })]],
    ["entries object", [baseSegment({ entries: {} })]],
    ["entries missing", [baseSegment({ entries: undefined })]],
    ["entries null element", [baseSegment({ entries: [null] })]],
    ["entries string element", [baseSegment({ entries: ["event"] })]],
    ["entries without event fields", [baseSegment({ entries: [{}] })]],
    ["entries with null payload", [baseSegment({ entries: [{ ...ARCHIVED_EVENT, payload: null }] })]],
  ];

  for (const [name, body] of invalidStructures) {
    it(`invalid structure fails closed and unchanged: ${name}`, async () => {
      const path = join(tmp("strict-retention-"), "archive.json");
      const serialized = body === undefined ? "[]" : JSON.stringify(body);
      // JSON.stringify drops an explicit undefined property; the missing-entries case is written directly.
      writeFileSync(
        path,
        name === "entries missing"
          ? JSON.stringify([
              {
                from_seq: 0,
                to_seq: 1,
                head_hash: "head-hash",
                closed_at: "2026-01-01T00:00:00.000Z",
                entry_count: 2,
              },
            ])
          : serialized,
        "utf-8"
      );
      await expectStoreReject(
        path,
        () => new RetentionService(RETENTION_CFG, createMemoryAnchor(), path),
        PREFIX
      );
    });
  }

  it("structure error does not leak field values", async () => {
    const path = join(tmp("strict-retention-"), "archive.json");
    writeFileSync(
      path,
      JSON.stringify([baseSegment({ closed_at: "SYNTHETIC_LEAK_MARKER" })]),
      "utf-8"
    );
    const message = await expectStoreReject(
      path,
      () => new RetentionService(RETENTION_CFG, createMemoryAnchor(), path),
      PREFIX
    );
    expect(message).not.toContain("SYNTHETIC_LEAK_MARKER");
  });

  it("loads valid segments (entries array or null) without writing", () => {
    const dir = tmp("strict-retention-");
    const path = join(dir, "archive.json");
    const segments = [
      baseSegment({ entries: [ARCHIVED_EVENT, { ...ARCHIVED_EVENT, seq: 1 }] }),
      baseSegment({ from_seq: 2, to_seq: 4, head_hash: "h2", entry_count: 3, entries: null }),
    ];
    writeFileSync(path, JSON.stringify(segments), "utf-8");
    const before = readFileSync(path);
    const retention = new RetentionService(RETENTION_CFG, createMemoryAnchor(), path);
    expect(retention.segmentCount()).toBe(2);
    expect(retention.allSegments()[0].entries).toHaveLength(2);
    expect(retention.allSegments()[1].entries).toBeNull();
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("guard: purge throws and leaves the file unchanged", () => {
    const dir = tmp("guard-retention-");
    const path = join(dir, "archive.json");
    writeFileSync(
      path,
      JSON.stringify([baseSegment({ closed_at: "2020-01-01T00:00:00.000Z", entries: [ARCHIVED_EVENT] })]),
      "utf-8"
    );
    const retention = new RetentionService(RETENTION_CFG, createMemoryAnchor(), path);
    const before = readFileSync(path);
    setStateGuard(() => {
      throw new Error("lost");
    });
    expect(() => retention.purge(Date.parse("2030-01-01T00:00:00.000Z"))).toThrow("lost");
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("guard: rotate throws, leaves the archive unchanged and writes no tmp file", () => {
    const dir = tmp("guard-retention-rotate-");
    const path = join(dir, "archive.json");
    writeFileSync(path, JSON.stringify([]), "utf-8");
    const retention = new RetentionService(RETENTION_CFG, createMemoryAnchor(), path);
    const ledger = new AuditLedger(null);
    ledger.append(EventClass.BUYER_AUTHENTICATION, { outcome: "allow" });
    const before = readFileSync(path);
    setStateGuard(() => {
      throw new Error("lost");
    });
    expect(() =>
      retention.rotate(ledger, Date.now() + 200 * 24 * 60 * 60 * 1000)
    ).toThrow("lost");
    expect(readFileSync(path).equals(before)).toBe(true);
  });
});

describe("strict state load — ledger", () => {
  const PREFIX = "[audit] FATAL: ledger at";

  function baseEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      seq: 0,
      event_class: "buyer_authentication",
      timestamp: "2026-01-01T00:00:00.000Z",
      hash: "hash-0",
      prev_hash: "",
      payload: {},
      ...overrides,
    };
  }

  it("missing file is an empty ledger and creates nothing", () => {
    const path = join(tmp("strict-ledger-"), "audit-ledger.json");
    const ledger = new AuditLedger(path);
    expect(ledger.size()).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it("directory path fails closed with path, code and prefix", async () => {
    const path = join(tmp("strict-ledger-"), "dir");
    mkdirSync(path);
    await expectReadError(path, PREFIX, () => new AuditLedger(path));
  });

  it("empty file (0 bytes) is corrupt and unchanged", async () => {
    const path = join(tmp("strict-ledger-"), "audit-ledger.json");
    writeFileSync(path, "", "utf-8");
    const message = await expectStoreReject(path, () => new AuditLedger(path), PREFIX);
    expectInvalidJson(message);
  });

  it("invalid JSON fails closed without leaking content", async () => {
    const path = join(tmp("strict-ledger-"), "audit-ledger.json");
    writeFileSync(path, '[{"hash":"SYNTHETIC_LEAK_MARKER"', "utf-8");
    const message = await expectStoreReject(path, () => new AuditLedger(path), PREFIX);
    expectInvalidJson(message);
    expect(message).not.toContain("SYNTHETIC_LEAK_MARKER");
  });

  const invalidStructures: Array<[string, unknown]> = [
    ["top-level null", null],
    ["top-level string", "ledger"],
    ["unrecognized object", { schema_version: 2, entries: [] }],
    ["object without schema_version", { entries: [] }],
    ["v0 null element", [null]],
    ["v0 string element", ["entry"]],
    ["v0 missing seq", [baseEntry({ seq: undefined })]],
    ["v0 negative seq", [baseEntry({ seq: -1 })]],
    ["v0 non-integer seq", [baseEntry({ seq: 1.5 })]],
    ["v0 string seq", [baseEntry({ seq: "0" })]],
    ["v0 empty event_class", [baseEntry({ event_class: "" })]],
    ["v0 missing event_class", [baseEntry({ event_class: undefined })]],
    ["v0 empty timestamp", [baseEntry({ timestamp: "" })]],
    ["v0 empty hash", [baseEntry({ hash: "" })]],
    ["v0 non-string prev_hash", [baseEntry({ prev_hash: 1 })]],
    ["v0 payload null", [baseEntry({ payload: null })]],
    ["v0 payload array", [baseEntry({ payload: [] })]],
    ["v0 number buyer_id", [baseEntry({ buyer_id: 1 })]],
    ["v0 null buyer_id", [baseEntry({ buyer_id: null })]],
    ["v0 number request_id", [baseEntry({ request_id: 1 })]],
    ["v1 negative base_seq", { schema_version: 1, base_seq: -1, carry_prev_hash: "", entries: [] }],
    ["v1 non-integer base_seq", { schema_version: 1, base_seq: 1.5, carry_prev_hash: "", entries: [] }],
    ["v1 string base_seq", { schema_version: 1, base_seq: "0", carry_prev_hash: "", entries: [] }],
    ["v1 non-string carry_prev_hash", { schema_version: 1, base_seq: 0, carry_prev_hash: 1, entries: [] }],
    ["v1 entries object", { schema_version: 1, base_seq: 0, carry_prev_hash: "", entries: {} }],
    ["v1 null element", { schema_version: 1, base_seq: 0, carry_prev_hash: "", entries: [null] }],
    [
      "v1 invalid entry payload",
      {
        schema_version: 1,
        base_seq: 0,
        carry_prev_hash: "",
        entries: [baseEntry({ payload: null })],
      },
    ],
  ];

  for (const [name, body] of invalidStructures) {
    it(`invalid structure fails closed and unchanged: ${name}`, async () => {
      const path = join(tmp("strict-ledger-"), "audit-ledger.json");
      writeFileSync(path, JSON.stringify(body), "utf-8");
      await expectStoreReject(path, () => new AuditLedger(path), PREFIX);
    });
  }

  it("structure error does not leak payload values", async () => {
    const path = join(tmp("strict-ledger-"), "audit-ledger.json");
    writeFileSync(
      path,
      JSON.stringify([baseEntry({ payload: { note: "SYNTHETIC_LEAK_MARKER" }, seq: -1 })]),
      "utf-8"
    );
    const message = await expectStoreReject(path, () => new AuditLedger(path), PREFIX);
    expect(message).not.toContain("SYNTHETIC_LEAK_MARKER");
  });

  it("loads v0 bare-array format without validating hash chain or seq continuity", () => {
    const dir = tmp("strict-ledger-");
    const path = join(dir, "audit-ledger.json");
    writeFileSync(
      path,
      JSON.stringify([
        baseEntry({ seq: 0, hash: "not-really-a-hash", prev_hash: "" }),
        baseEntry({ seq: 7, hash: "also-arbitrary", prev_hash: "wrong", buyer_id: "psn_x", request_id: "r1" }),
      ]),
      "utf-8"
    );
    const before = readFileSync(path);
    const ledger = new AuditLedger(path);
    expect(ledger.size()).toBe(2);
    expect(ledger.allEntries()[1].seq).toBe(7);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("loads v1 object format and preserves base_seq", () => {
    const dir = tmp("strict-ledger-");
    const path = join(dir, "audit-ledger.json");
    writeFileSync(
      path,
      JSON.stringify({
        schema_version: 1,
        base_seq: 5,
        carry_prev_hash: "carried-hash",
        entries: [baseEntry({ seq: 5, prev_hash: "carried-hash" })],
      }),
      "utf-8"
    );
    const before = readFileSync(path);
    const ledger = new AuditLedger(path);
    expect(ledger.size()).toBe(1);
    expect(ledger.headSeq()).toBe(5);
    expect(ledger.allEntries()[0].seq).toBe(5);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("guard: append throws and leaves the file unchanged with no tmp file", () => {
    const dir = tmp("guard-ledger-");
    const path = join(dir, "audit-ledger.json");
    const ledger = new AuditLedger(path);
    ledger.append(EventClass.BUYER_AUTHENTICATION, { outcome: "allow" });
    const before = readFileSync(path);
    setStateGuard(() => {
      throw new Error("lost");
    });
    expect(() => ledger.append(EventClass.SCOPE_RESOLUTION, { outcome: "ALLOW" })).toThrow("lost");
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(existsSync(`${path}.tmp`)).toBe(false);
  });
});

describe("strict state load — keystore", () => {
  const PREFIX = "[keystore]";

  it("missing file creates a new key pair", async () => {
    const dir = tmp("strict-keystore-");
    const path = join(dir, "node.jwk.json");
    const pair = await loadOrCreateKeyPair(path);
    expect(pair.publicJwk.kty).toBe("RSA");
    expect(existsSync(path)).toBe(true);
  });

  it("directory path fails closed with path, code and prefix", async () => {
    const path = join(tmp("strict-keystore-"), "dir");
    mkdirSync(path);
    await expectReadError(path, PREFIX, () => loadOrCreateKeyPair(path));
  });

  it("empty file (0 bytes) is corrupt and unchanged", async () => {
    const path = join(tmp("strict-keystore-"), "node.jwk.json");
    writeFileSync(path, "", "utf-8");
    const message = await expectStoreReject(path, () => loadOrCreateKeyPair(path), PREFIX);
    expectInvalidJson(message);
  });

  it("invalid JSON fails closed without leaking content", async () => {
    const path = join(tmp("strict-keystore-"), "node.jwk.json");
    writeFileSync(path, '{"kty":"RSA","d":"SYNTHETIC_LEAK_MARKER"', "utf-8");
    const message = await expectStoreReject(path, () => loadOrCreateKeyPair(path), PREFIX);
    expectInvalidJson(message);
    expect(message).not.toContain("SYNTHETIC_LEAK_MARKER");
  });

  const invalidStructures: Array<[string, unknown]> = [
    ["top-level array", []],
    ["top-level null", null],
    ["top-level string", "jwk"],
    ["wrong kty", { kty: "EC", d: "x", n: "y", e: "AQAB" }],
    ["missing e", { kty: "RSA", d: "x", n: "y" }],
    ["non-string d", { kty: "RSA", d: 1, n: "y", e: "AQAB" }],
    ["empty d", { kty: "RSA", d: "", n: "y", e: "AQAB" }],
    ["invalid JWK rejected by importJWK", { kty: "RSA", d: "!!!", n: "???", e: "AQAB" }],
    [
      "importJWK rejection does not leak marker",
      {
        kty: "RSA",
        d: "SYNTHETIC_LEAK_MARKER!",
        n: "SYNTHETIC_LEAK_MARKER!",
        e: "AQAB",
      },
    ],
  ];

  for (const [name, body] of invalidStructures) {
    it(`invalid structure fails closed and unchanged: ${name}`, async () => {
      const path = join(tmp("strict-keystore-"), "node.jwk.json");
      writeFileSync(path, JSON.stringify(body), "utf-8");
      const message = await expectStoreReject(path, () => loadOrCreateKeyPair(path), PREFIX);
      expect(message).toContain("invalid structure");
      expect(message).not.toContain("SYNTHETIC_LEAK_MARKER");
    });
  }

  it("guard: key creation throws before creating directory or file", async () => {
    const dir = tmp("guard-keystore-");
    const keysDir = join(dir, "keys");
    const path = join(keysDir, "node.jwk.json");
    setStateGuard(() => {
      throw new Error("lost");
    });
    await expect(loadOrCreateKeyPair(path)).rejects.toThrow("lost");
    expect(existsSync(keysDir)).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  it("guard is not invoked when loading an existing valid key pair", async () => {
    const dir = tmp("guard-keystore-load-");
    const path = join(dir, "node.jwk.json");
    const first = await loadOrCreateKeyPair(path);
    const before = readFileSync(path);
    setStateGuard(() => {
      throw new Error("lost");
    });
    const second = await loadOrCreateKeyPair(path);
    expect(second.publicJwk.n).toBe(first.publicJwk.n);
    expect(readFileSync(path).equals(before)).toBe(true);
  });
});

describe("strict state load — DSR overlay", () => {
  it.each([0, 2, 1.5])("refuses schema_version %s instead of hashing its entries again", (version) => {
    const path = join(tmp("strict-dsr-"), "dsr-state.json");
    writeFileSync(path, JSON.stringify({ schema_version: version, suppressed: ["h"], restricted: [] }));
    const before = readFileSync(path);
    expect(() => new EntitlementStore({ entitlements: [] }, path)).toThrow(/schema_version/);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("invalid JSON fails closed without quoting the content", async () => {
    const path = join(tmp("strict-dsr-"), "dsr-state.json");
    writeFileSync(path, "SYNTHETIC_LEAK_MARKER");
    const message = await rejection(() => loadDsrState(path));
    expect(message).toContain("invalid JSON");
    expect(message).not.toContain("SYNTH");
  });
});

describe("strict state load — DSR state guard", () => {
  it("guard: saveDsrState throws and leaves the file unchanged", () => {
    const dir = tmp("guard-dsr-");
    const path = join(dir, "dsr-state.json");
    saveDsrState(path, { suppressed: ["a"], restricted: [] });
    const before = readFileSync(path);
    setStateGuard(() => {
      throw new Error("lost");
    });
    expect(() => saveDsrState(path, { suppressed: ["b"], restricted: [] })).toThrow("lost");
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("guard does not affect reading DSR state", () => {
    const dir = tmp("guard-dsr-load-");
    const path = join(dir, "dsr-state.json");
    saveDsrState(path, { suppressed: ["a"], restricted: ["b"] });
    setStateGuard(() => {
      throw new Error("lost");
    });
    expect(loadDsrState(path)).toEqual({ suppressed: ["a"], restricted: ["b"] });
  });
});
