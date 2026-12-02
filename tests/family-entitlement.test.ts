import { describe, it, expect } from "vitest";
import { z } from "zod";
import { assertFamilyScopeDeclared } from "../src/server.js";
import { AllowedSurface } from "../src/policy/types.js";
import { ForecastEngine } from "../src/forecast/engine.js";
import { ForecastUnavailableError, type ForecastSource } from "../src/forecast/source.js";
import { EventClass } from "../src/audit/event.js";
import {
  BUYER,
  ENTITLED_FAMILY,
  NOT_ENTITLED_FAMILY,
  responseText as text,
  setupFamilyServer as setup,
} from "./support/family-server.js";

// Per-buyer family entitlements (catalog buyer_access) must hold on EVERY tool that takes a
// family_id, not only on discover_products.
const NONEXISTENT_FAMILY = "no-such-family";

// Mirrors GamForecastSource: a family outside its configuration is unknown_family.
const gamLikeSource: ForecastSource = {
  live: true,
  async getAvailsBucket(family_id) {
    if (family_id === NONEXISTENT_FAMILY) throw new ForecastUnavailableError("unknown_family");
    return "low";
  },
  async getAvailability(family_id) {
    if (family_id === NONEXISTENT_FAMILY) throw new ForecastUnavailableError("unknown_family");
    return { units: 5_000, viewableUnits: null, asOf: null };
  },
};

const FAMILY_TOOLS = [
  { tool: "get_forecast", args: { period: "2026-10" } },
  { tool: "check_availability", args: { period: "2026-10", impressions: 1_000 } },
  { tool: "create_intent", args: { period: "2026-10", price_ref: 45 } },
] as const;

describe("family entitlement on every family-taking tool", () => {
  for (const { tool, args } of FAMILY_TOOLS) {
    it(`${tool} refuses a family the buyer is not entitled to`, async () => {
      const { call } = await setup();
      const res = await call(tool, { ...args, family_id: NOT_ENTITLED_FAMILY });
      expect(res.isError).toBe(true);
    });

    it(`${tool} still serves a family the buyer is entitled to`, async () => {
      const { call } = await setup();
      const price_ref = tool === "create_intent" ? 4.5 : undefined;
      const res = await call(tool, { ...args, family_id: ENTITLED_FAMILY, ...(price_ref ? { price_ref } : {}) });
      expect(res.isError).toBeFalsy();
    });
  }

  it("create_intent stores no intent for a family the buyer is not entitled to", async () => {
    const { call, intentStore } = await setup();
    await call("create_intent", { family_id: NOT_ENTITLED_FAMILY, period: "2026-10", price_ref: 45 });
    expect(intentStore.byBuyer(BUYER).filter((i) => i.family_id === NOT_ENTITLED_FAMILY)).toEqual([]);
  });

  for (const [sourceLabel, engine] of [
    ["synthetic", () => new ForecastEngine()],
    ["gam-like", () => new ForecastEngine(gamLikeSource)],
  ] as const) {
    for (const { tool, args } of FAMILY_TOOLS) {
      it(`${tool} (${sourceLabel} source) answers a non-entitled family exactly as a nonexistent one`, async () => {
        const { call } = await setup(engine());
        const withoutRequestId = async (family_id: string) => {
          const res = await call(tool, { ...args, family_id });
          const { request_id, ...envelope } = JSON.parse(text(res)) as Record<string, unknown>;
          expect(request_id).toBeTruthy();
          return { isError: res.isError, envelope };
        };
        expect(await withoutRequestId(NOT_ENTITLED_FAMILY)).toEqual(await withoutRequestId(NONEXISTENT_FAMILY));
      });
    }
  }

  const familyDenies = async (family_id: string) => {
    const { call, ledger } = await setup();
    const res = await call("get_forecast", { family_id, period: "2026-10" });
    const { request_id } = JSON.parse(text(res)) as { request_id: string };
    return ledger
      .allEntries()
      .filter((e) => e.event_class === EventClass.SCOPE_RESOLUTION && e.request_id === request_id && e.payload.outcome === "DENY")
      .map((e) => e.payload);
  };

  it("audits a refused catalog family as family_not_entitled, naming the family", async () => {
    expect(await familyDenies(NOT_ENTITLED_FAMILY)).toEqual([
      { outcome: "DENY", surface: AllowedSurface.FORECAST, reason: "family_not_entitled", family_id: NOT_ENTITLED_FAMILY },
    ]);
  });

  it("audits a family outside the catalog as family_unknown, without recording the buyer's id", async () => {
    expect(await familyDenies("x".repeat(200_000))).toEqual([{ outcome: "DENY", surface: AllowedSurface.FORECAST, reason: "family_unknown" }]);
  });
});

describe("family-scope registration check", () => {
  it("refuses a tool that takes family_id without a family scope", () => {
    expect(() => assertFamilyScopeDeclared("leaky_tool", { family_id: z.string() }, false)).toThrow(/family scope/);
  });

  it("refuses a family scope on a tool that takes no family_id", () => {
    expect(() => assertFamilyScopeDeclared("odd_tool", { period: z.string() }, true)).toThrow(/family scope/);
  });

  for (const key of ["product_family", "family", "families", "Family_ID"]) {
    it(`refuses a family-like input named ${key}, scoped or not`, () => {
      expect(() => assertFamilyScopeDeclared("renamed", { [key]: z.string() }, false)).toThrow(/family_id/);
      expect(() => assertFamilyScopeDeclared("renamed", { family_id: z.string(), [key]: z.string() }, true)).toThrow(/family_id/);
    });
  }

  it("accepts the two consistent shapes", () => {
    expect(() => assertFamilyScopeDeclared("scoped", { family_id: z.string() }, true)).not.toThrow();
    expect(() => assertFamilyScopeDeclared("unscoped", { period: z.string() }, false)).not.toThrow();
  });
});
