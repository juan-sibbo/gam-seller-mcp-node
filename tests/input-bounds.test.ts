import { describe, it, expect } from "vitest";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import { CatalogStore, TEST_CATALOG_CONFIG, loadCatalogFromFile } from "../src/catalog/store.js";
import { SeededForecastSource } from "../src/forecast/seeded-source.js";
import { ENTITLED_FAMILY, responseText, setupFamilyServer } from "./support/family-server.js";

// Every buyer-supplied string is bounded by the tool's input schema, so an oversized or malformed
// value is refused by the MCP SDK before any handler runs and never reaches the audit ledger.
const HUGE = "x".repeat(200 * 1024);

const OVERSIZED_CALLS: Array<{ label: string; tool: string; args: Record<string, unknown> }> = [
  { label: "an oversized period", tool: "get_forecast", args: { family_id: ENTITLED_FAMILY, period: HUGE } },
  { label: "an oversized family_id", tool: "get_forecast", args: { family_id: HUGE, period: "2026-10" } },
  { label: "an oversized client_request_id", tool: "discover_products", args: { client_request_id: HUGE } },
  { label: "an oversized token", tool: "discover_products", args: { token: HUGE } },
  { label: "an oversized intent_id", tool: "revoke_intent", args: { intent_id: HUGE } },
];

const MALFORMED_CALLS: Array<{ label: string; tool: string; args: Record<string, unknown> }> = [
  { label: "a period that is not YYYY-MM or Qn-YYYY", tool: "create_intent", args: { family_id: ENTITLED_FAMILY, period: "next quarter", price_ref: 4.5 } },
  { label: "a family_id outside the catalog charset", tool: "check_availability", args: { family_id: "display ros", period: "2026-10", impressions: 1 } },
  { label: "a client_request_id outside the charset", tool: "discover_products", args: { client_request_id: "id with spaces" } },
  { label: "an empty client_request_id", tool: "discover_products", args: { client_request_id: "" } },
  { label: "an intent_id that is not a UUID", tool: "revoke_intent", args: { intent_id: "does-not-exist" } },
  { label: "a token under the length cap but over it in bytes", tool: "discover_products", args: { token: "é".repeat(8000) } },
];

describe("buyer string inputs are bounded at the MCP boundary", () => {
  for (const { label, tool, args } of [...OVERSIZED_CALLS, ...MALFORMED_CALLS]) {
    it(`${tool} rejects ${label} and appends nothing to the ledger`, async () => {
      const { call, ledger, intentStore } = await setupFamilyServer();
      const before = ledger.size();
      const res = await call(tool, args);
      expect(res.isError).toBe(true);
      expect(ledger.size()).toBe(before);
      expect(intentStore.byBuyer("test-buyer-001")).toEqual([]);
      // The refusal never echoes the offending value back.
      expect(responseText(res).length).toBeLessThan(1_000);
    });
  }

  it("still serves well-formed inputs at the boundary values", async () => {
    const { call } = await setupFamilyServer();
    const res = await call("get_forecast", { family_id: ENTITLED_FAMILY, period: "Q4-2026", client_request_id: "a".repeat(128) });
    expect(res.isError).toBeFalsy();
  });

  it("a well-formed but unknown intent_id still gets the generic INVALID_REQUEST", async () => {
    const { call } = await setupFamilyServer();
    const res = await call("revoke_intent", { intent_id: randomUUID() });
    expect(res.isError).toBe(true);
    expect(JSON.parse(responseText(res)).code).toBe("INVALID_REQUEST");
  });
});

// A family the catalog accepts must always be reachable through the family_id input format.
describe("catalog family ids follow the family_id input format", () => {
  const family = (family_id: string) => ({ family_id, label: "L", consent_context: null, legal_basis_provenance: null });

  for (const bad of ["display ros", "", "-leading-dash", "a".repeat(65), "fam/../x"]) {
    it(`refuses to load a family_id of ${JSON.stringify(bad.length > 20 ? `${bad.slice(0, 8)}…` : bad)}`, () => {
      expect(() => new CatalogStore({ families: [family(bad)], buyer_access: {} })).toThrow(/family_id/);
    });
  }

  it("loads every family id shipped in the repo configs", () => {
    expect(() => new CatalogStore(TEST_CATALOG_CONFIG)).not.toThrow();
    for (const path of ["config/catalog.json", "config/examples/pilot-publisher/catalog.json"]) {
      const ids = (JSON.parse(readFileSync(path, "utf-8")) as { families: Array<{ family_id: string }> }).families.length;
      expect(loadCatalogFromFile(path).familyCount()).toBe(ids);
    }
  });
});

// A seeded forecast must be reachable through the period input format.
describe("forecast.json periods follow the period input format", () => {
  it("refuses a seed whose period is not YYYY-MM or Qn-YYYY", () => {
    expect(() =>
      SeededForecastSource.fromConfig({ buckets: [{ family_id: "display-ros", period: "Q4 2026", bucket: "high" }] })
    ).toThrow(/period/);
  });
});
