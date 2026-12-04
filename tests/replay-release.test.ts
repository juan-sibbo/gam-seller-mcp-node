import { describe, it, expect } from "vitest";
import { setupFamilyServer, responseText, ENTITLED_FAMILY, NOT_ENTITLED_FAMILY } from "./support/family-server.js";
import { ForecastEngine, FORECAST_BUCKET, type ForecastBucket } from "../src/forecast/engine.js";
import { ForecastUnavailableError, type ForecastSource } from "../src/forecast/source.js";
import { RateLimiter } from "../src/rate-limiter/limiter.js";
import { createMemoryLedger } from "../src/audit/ledger.js";
import { EventClass } from "../src/audit/event.js";

// A client_request_id is spent only by a call that got past every check that changes nothing.
// A call refused before any state change gives the id back, so a buyer can retry the same logical
// call; a call that wrote state keeps it spent, so a retry can never write twice.
const ID = "retry-me-1";
const FIRM_PRICE = 4.5; // display-ros in TEST_PRICING_CONFIG
const PERIOD = "Q4-2026";

const codeOf = (res: Parameters<typeof responseText>[0]) => (JSON.parse(responseText(res)) as { code?: string }).code;

// A limiter that answers from a script, so the test decides which call is throttled.
function scriptedLimiter(answers: boolean[]): RateLimiter {
  return { check: () => answers.shift() ?? true } as unknown as RateLimiter;
}

// Fails the first read with a transient outage, then answers.
class FlakySource implements ForecastSource {
  private failed = false;
  async getAvailsBucket(): Promise<ForecastBucket> {
    if (!this.failed) {
      this.failed = true;
      throw new ForecastUnavailableError("not_ready");
    }
    return FORECAST_BUCKET.LOW;
  }
}

describe("a call refused before any state change gives its client_request_id back", () => {
  it("create_intent at a stale price can be retried with the same id at the right price", async () => {
    const { call, intentStore } = await setupFamilyServer();
    const stale = await call("create_intent", { family_id: ENTITLED_FAMILY, period: PERIOD, price_ref: FIRM_PRICE + 1, client_request_id: ID });
    expect(codeOf(stale)).toBe("INVALID_REQUEST");
    const retry = await call("create_intent", { family_id: ENTITLED_FAMILY, period: PERIOD, price_ref: FIRM_PRICE, client_request_id: ID });
    expect(retry.isError, responseText(retry)).not.toBe(true);
    expect(intentStore.size()).toBe(1);
  });

  it("a refused family does not spend the id", async () => {
    const { call } = await setupFamilyServer();
    const refused = await call("get_forecast", { family_id: NOT_ENTITLED_FAMILY, period: PERIOD, client_request_id: ID });
    expect(codeOf(refused)).toBe("NOT_FOUND");
    const retry = await call("get_forecast", { family_id: ENTITLED_FAMILY, period: PERIOD, client_request_id: ID });
    expect(retry.isError, responseText(retry)).not.toBe(true);
  });

  it("a transient forecast outage can be retried with the same id", async () => {
    const { call } = await setupFamilyServer(new ForecastEngine(new FlakySource()));
    const outage = await call("get_forecast", { family_id: ENTITLED_FAMILY, period: PERIOD, client_request_id: ID });
    expect(codeOf(outage)).toBe("UNAVAILABLE");
    const retry = await call("get_forecast", { family_id: ENTITLED_FAMILY, period: PERIOD, client_request_id: ID });
    expect(retry.isError, responseText(retry)).not.toBe(true);
  });

  it("a revoke of an unknown intent can be retried with the same id", async () => {
    const { call } = await setupFamilyServer();
    const created = JSON.parse(responseText(await call("create_intent", { family_id: ENTITLED_FAMILY, period: PERIOD, price_ref: FIRM_PRICE }))) as { intent_id: string };
    const miss = await call("revoke_intent", { intent_id: "00000000-0000-4000-8000-000000000000", client_request_id: ID });
    expect(codeOf(miss)).toBe("INVALID_REQUEST");
    const retry = await call("revoke_intent", { intent_id: created.intent_id, client_request_id: ID });
    expect(retry.isError, responseText(retry)).not.toBe(true);
  });
});

describe("a call that wrote state keeps its client_request_id spent", () => {
  it("a successful create_intent cannot be repeated with the same id", async () => {
    const { call, intentStore } = await setupFamilyServer();
    const args = { family_id: ENTITLED_FAMILY, period: PERIOD, price_ref: FIRM_PRICE, client_request_id: ID };
    expect((await call("create_intent", args)).isError).not.toBe(true);
    expect(codeOf(await call("create_intent", args))).toBe("INVALID_REQUEST");
    expect(intentStore.size()).toBe(1);
  });

  it("a create_intent that fails after storing the intent cannot be retried into a second intent", async () => {
    const ledger = createMemoryLedger();
    const append = ledger.append.bind(ledger);
    ledger.append = ((cls, payload, ctx) => {
      if (cls === EventClass.INTENT_CREATED) throw new Error("disk full");
      return append(cls, payload, ctx);
    }) as typeof ledger.append;
    const { call, intentStore } = await setupFamilyServer(undefined, { ledger });
    const args = { family_id: ENTITLED_FAMILY, period: PERIOD, price_ref: FIRM_PRICE, client_request_id: ID };
    expect((await call("create_intent", args)).isError).toBe(true);
    expect(intentStore.size()).toBe(1);
    expect(codeOf(await call("create_intent", args))).toBe("INVALID_REQUEST");
    expect(intentStore.size()).toBe(1);
  });
});

describe("the rate limit runs before the replay check", () => {
  it("a throttled call does not spend its id", async () => {
    const { call } = await setupFamilyServer(undefined, { forecastRateLimiter: scriptedLimiter([false, true]) });
    const throttled = await call("get_forecast", { family_id: ENTITLED_FAMILY, period: PERIOD, client_request_id: ID });
    expect(codeOf(throttled)).toBe("RATE_LIMITED");
    const retry = await call("get_forecast", { family_id: ENTITLED_FAMILY, period: PERIOD, client_request_id: ID });
    expect(retry.isError, responseText(retry)).not.toBe(true);
  });

  it("a replayed id costs rate quota like any other call", async () => {
    let checks = 0;
    const counting = { check: () => (checks++, true) } as unknown as RateLimiter;
    const { call } = await setupFamilyServer(undefined, { forecastRateLimiter: counting });
    const args = { family_id: ENTITLED_FAMILY, period: PERIOD, client_request_id: ID };
    await call("get_forecast", args);
    expect(codeOf(await call("get_forecast", args))).toBe("INVALID_REQUEST");
    expect(checks).toBe(2);
  });
});
