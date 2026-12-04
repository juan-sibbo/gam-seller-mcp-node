import { describe, it, expect } from "vitest";
import { setupFamilyServer, responseText, ENTITLED_FAMILY } from "./support/family-server.js";
import { EventClass } from "../src/audit/event.js";

// The node keeps one spelling of a period: whatever alias the buyer sends, the ledger, the intent
// store and the responses carry the canonical form.
const ALIAS = "2026-q4";
const CANONICAL = "Q4-2026";

const payloadsOf = (ledger: { allEntries(): readonly { event_class: string; payload: unknown }[] }, cls: string) =>
  ledger.allEntries().filter((e) => e.event_class === cls).map((e) => e.payload as Record<string, unknown>);

describe("a period alias is stored in its canonical form", () => {
  it("create_intent stores and audits the canonical period", async () => {
    const { call, ledger, intentStore } = await setupFamilyServer();
    const res = await call("create_intent", { family_id: ENTITLED_FAMILY, period: ALIAS, price_ref: 4.5 });
    const { intent_id } = JSON.parse(responseText(res)) as { intent_id: string };
    expect(intentStore.activeAt().find((i) => i.intent_id === intent_id)?.period).toBe(CANONICAL);
    expect(payloadsOf(ledger, EventClass.INTENT_CREATED).map((p) => p.period)).toEqual([CANONICAL]);
  });

  it("get_forecast and check_availability audit the canonical period", async () => {
    const { call, ledger } = await setupFamilyServer();
    await call("get_forecast", { family_id: ENTITLED_FAMILY, period: ALIAS });
    await call("check_availability", { family_id: ENTITLED_FAMILY, period: ALIAS, impressions: 1000 });
    expect(payloadsOf(ledger, EventClass.FORECAST_REQUEST).map((p) => p.period)).toEqual([CANONICAL, CANONICAL]);
  });
});

describe("the advertised input schema accepts exactly what the node accepts", () => {
  it("every accepted spelling matches the JSON Schema pattern, which carries no regex flags", async () => {
    const { client } = await setupFamilyServer();
    const { tools } = await client.listTools();
    for (const name of ["get_forecast", "check_availability", "create_intent"]) {
      const schema = tools.find((t) => t.name === name)!.inputSchema as { properties: { period: { pattern: string } } };
      const pattern = new RegExp(schema.properties.period.pattern);
      for (const p of ["2026-10", "Q4-2026", "q4-2026", "2026-Q4", "2026-q4"]) expect(pattern.test(p), `${name} ${p}`).toBe(true);
      for (const p of ["1999-12", "Q1-2100", "2026-13"]) expect(pattern.test(p), `${name} ${p}`).toBe(false);
    }
  });
});

describe("intent ids are matched without regard to case", () => {
  it("revoke_intent accepts an upper-case intent_id", async () => {
    const { call } = await setupFamilyServer();
    const { intent_id } = JSON.parse(responseText(await call("create_intent", { family_id: ENTITLED_FAMILY, period: CANONICAL, price_ref: 4.5 }))) as { intent_id: string };
    const res = await call("revoke_intent", { intent_id: intent_id.toUpperCase() });
    expect(res.isError, responseText(res)).not.toBe(true);
    expect((JSON.parse(responseText(res)) as { intent_id: string }).intent_id).toBe(intent_id);
  });
});
