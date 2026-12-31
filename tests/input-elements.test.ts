import { describe, it, expect } from "vitest";
import { BUYER, ENTITLED_FAMILY, responseText, setupFamilyServer } from "./support/family-server.js";

// src/server.ts caps tool arguments with `{ maxToolInputElements: 16 }`. The MCP SDK counts every
// object member and array element of `arguments` (nested included) and rejects over-limit input
// before schema validation or any handler runs, so no ledger entry, intent, or spent id can result.
const PERIOD = "2027-01";
// The SDK catches its McpError and returns it as a tool result (isError: true), never a protocol
// error; McpError's message includes the `MCP error <code>: ` prefix.
const LIMIT_MESSAGE = (tool: string) =>
  `MCP error -32602: Invalid arguments for tool ${tool}: arguments contain more than the maximum of 16 elements`;

// get_forecast is called through setupFamilyServer's helper, which adds token and client_request_id:
// token, client_request_id, family_id, period = 4 top-level members.
const GET_FORECAST_BASE = 4;
// create_intent adds price_ref: token, client_request_id, family_id, period, price_ref = 5.
const CREATE_INTENT_BASE = 5;

const unknownFields = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`extra_${i}`, i]));

const nestedArray = (count: number) => Array.from({ length: count }, (_, i) => i);
const nestedObject = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, i]));

describe("MCP tool input element ceiling (maxToolInputElements = 16)", () => {
  it("serves get_forecast when arguments total exactly 16 elements", async () => {
    const { call, client } = await setupFamilyServer();
    try {
      const res = await call("get_forecast", {
        family_id: ENTITLED_FAMILY,
        period: PERIOD,
        ...unknownFields(16 - GET_FORECAST_BASE),
      });
      expect(res.isError).toBeFalsy();
      const body = JSON.parse(responseText(res)) as Record<string, unknown>;
      expect(typeof body.request_id).toBe("string");
      // Zod strips unknown keys, so none of the padding reaches the response.
      expect(Object.keys(body).some((key) => key.startsWith("extra_"))).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("rejects 17 elements as a tool result before running handlers and does not spend the id", async () => {
    const { call, client, ledger, intentStore } = await setupFamilyServer();
    try {
      const ledgerBefore = ledger.size();

      const rejectedForecast = await call("get_forecast", {
        client_request_id: "reusable-forecast",
        family_id: ENTITLED_FAMILY,
        period: PERIOD,
        ...unknownFields(17 - GET_FORECAST_BASE),
      });
      expect(rejectedForecast.isError).toBe(true);
      expect(responseText(rejectedForecast)).toBe(LIMIT_MESSAGE("get_forecast"));
      expect(ledger.size()).toBe(ledgerBefore);

      const rejectedIntent = await call("create_intent", {
        client_request_id: "reusable-intent",
        family_id: ENTITLED_FAMILY,
        period: PERIOD,
        price_ref: 4.5,
        ...unknownFields(17 - CREATE_INTENT_BASE),
      });
      expect(rejectedIntent.isError).toBe(true);
      expect(responseText(rejectedIntent)).toBe(LIMIT_MESSAGE("create_intent"));
      expect(ledger.size()).toBe(ledgerBefore);
      expect(intentStore.byBuyer(BUYER)).toEqual([]);

      const acceptedForecast = await call("get_forecast", {
        client_request_id: "reusable-forecast",
        family_id: ENTITLED_FAMILY,
        period: PERIOD,
      });
      expect(acceptedForecast.isError).toBeFalsy();

      const acceptedIntent = await call("create_intent", {
        client_request_id: "reusable-intent",
        family_id: ENTITLED_FAMILY,
        period: PERIOD,
        price_ref: 4.5,
      });
      expect(acceptedIntent.isError).toBeFalsy();
      expect(intentStore.byBuyer(BUYER)).toHaveLength(1);
    } finally {
      await client.close();
    }
  });

  for (const [label, nested] of [
    ["array", nestedArray],
    ["object", nestedObject],
  ] as const) {
    it(`counts elements nested inside one unknown ${label}: 16 is served, 17 is rejected`, async () => {
      const { call, client, ledger } = await setupFamilyServer();
      try {
        // Top-level 4 + unknown key itself 1 + nested elements.
        const served = await call("get_forecast", {
          family_id: ENTITLED_FAMILY,
          period: PERIOD,
          extra: nested(16 - GET_FORECAST_BASE - 1),
        });
        expect(served.isError).toBeFalsy();

        const ledgerBefore = ledger.size();
        const rejected = await call("get_forecast", {
          client_request_id: `reusable-${label}`,
          family_id: ENTITLED_FAMILY,
          period: PERIOD,
          extra: nested(17 - GET_FORECAST_BASE - 1),
        });
        expect(rejected.isError).toBe(true);
        expect(responseText(rejected)).toBe(LIMIT_MESSAGE("get_forecast"));
        expect(ledger.size()).toBe(ledgerBefore);

        const accepted = await call("get_forecast", {
          client_request_id: `reusable-${label}`,
          family_id: ENTITLED_FAMILY,
          period: PERIOD,
        });
        expect(accepted.isError).toBeFalsy();
      } finally {
        await client.close();
      }
    });
  }

  it("lists six tools whose inputSchema properties each stay under 16", async () => {
    const { client } = await setupFamilyServer();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "check_availability",
        "create_intent",
        "discover_products",
        "get_forecast",
        "revoke_intent",
        "well_known_capabilities",
      ]);
      for (const tool of tools) {
        const schema = tool.inputSchema as { properties?: Record<string, unknown> };
        expect(Object.keys(schema.properties ?? {}).length, tool.name).toBeLessThan(16);
      }
    } finally {
      await client.close();
    }
  });
});
