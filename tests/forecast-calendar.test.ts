import { describe, it, expect } from "vitest";
import { GamForecastSource, type GamFamilyTargeting } from "../src/forecast/gam-source.js";
import { ForecastEngine } from "../src/forecast/engine.js";
import type { FetchLike } from "../src/gam/auth.js";
import { GamSoapClient } from "../src/gam/soap.js";
import type { AvailabilityEstimate, ForecastSource, ListedAvailability } from "../src/forecast/source.js";
import { EventClass } from "../src/audit/event.js";
import { setupFamilyServer, responseText } from "./support/family-server.js";

// Calendar boundary matrix over a fake GAM (ForecastService + NetworkService), injected clock.
// No real network: the fake network answers only the two SOAP services the source uses.

const NS = "https://www.google.com/apis/ads/publisher/v202608";
const FAULT_XML =
  `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault>` +
  `<faultcode>soap:Server</faultcode><faultstring>[PermissionError.PERMISSION_DENIED @ ]</faultstring>` +
  `</soap:Fault></soap:Body></soap:Envelope>`;

const networkXml = (timeZone: string) =>
  `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>` +
  `<getCurrentNetworkResponse xmlns="${NS}"><rval><networkCode>12345678</networkCode>` +
  `<timeZone>${timeZone}</timeZone><currencyCode>EUR</currencyCode>` +
  `<effectiveRootAdUnitId>555</effectiveRootAdUnitId></rval></getCurrentNetworkResponse></soap:Body></soap:Envelope>`;

const forecastXml = (available: number) =>
  `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>` +
  `<getAvailabilityForecastResponse xmlns="${NS}"><rval><unitType>IMPRESSIONS</unitType>` +
  `<availableUnits>${available}</availableUnits><matchedUnits>${available}</matchedUnits>` +
  `<reservedUnits>1000</reservedUnits></rval></getAvailabilityForecastResponse></soap:Body></soap:Envelope>`;

interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
}

interface FakeGoogleOptions {
  timeZone?: string; // network time zone; Europe/Madrid unless overridden
  onForecast?: (n: number) => void; // ran on the n-th ForecastService response
  failNetwork?: () => boolean; // true makes NetworkService answer a SOAP fault
}

// Units depend on the month of endDateTime: 12→9M, 1→1M, 2→4M, 3→6M, otherwise 5M.
function endMonth(body: string): number {
  const match = body.match(/<endDateTime>[\s\S]*?<month>(\d+)<\/month>/);
  return match ? Number(match[1]) : NaN;
}

function unitsForMonth(month: number): number {
  if (month === 12) return 9_000_000;
  if (month === 1) return 1_000_000;
  if (month === 2) return 4_000_000;
  if (month === 3) return 6_000_000;
  return 5_000_000;
}

function fakeGoogle(options: FakeGoogleOptions = {}) {
  const timeZone = options.timeZone ?? "Europe/Madrid";
  const calls: Call[] = [];
  let forecasts = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    const reply = (status: number, text: string) => ({ ok: status < 400, status, text: async () => text });
    if (url.endsWith("/NetworkService")) {
      if (options.failNetwork?.()) return reply(500, FAULT_XML);
      return reply(200, networkXml(timeZone));
    }
    if (url.endsWith("/ForecastService")) {
      forecasts++;
      options.onForecast?.(forecasts);
      return reply(200, forecastXml(unitsForMonth(endMonth(init.body))));
    }
    return reply(404, "");
  };
  return { calls, fetchImpl };
}

const staticTokens = { getAccessToken: async () => "tok-static" };
const DISPLAY: GamFamilyTargeting = { sizes: [{ width: 300, height: 250 }], environment: "BROWSER" };

// C = 23:50 Dec 31 in Madrid; L = 00:00 Jan 1 in Madrid (2026-12/ Q4-2026 end).
const C = Date.UTC(2026, 11, 31, 22, 50, 0);
const L = Date.UTC(2026, 11, 31, 23, 0, 0);

function makeSource(fetchImpl: FetchLike, now: () => number, periods?: string[]): GamForecastSource {
  const client = new GamSoapClient(
    { networkCode: "12345678", apiVersion: "v202608", applicationName: "test" },
    staticTokens,
    fetchImpl
  );
  return new GamForecastSource(
    client,
    {
      families: new Map([["display-ros", DISPLAY]]),
      thresholds: { mid: 1_000_000, high: 10_000_000 },
      ...(periods ? { periods } : {}),
    },
    now
  );
}

const callJson = (res: Awaited<ReturnType<Awaited<ReturnType<typeof setupFamilyServer>>["call"]>>) =>
  JSON.parse(responseText(res)) as Record<string, unknown>;

describe("forecast calendar boundary matrix", () => {
  it("M1 refresh at C serves 2026-12 and Q4-2026 just before L", async () => {
    let clock = C;
    const source = makeSource(fakeGoogle().fetchImpl, () => clock);
    await source.refresh();
    clock = L - 1;
    await expect(source.getAvailsBucket("display-ros", "2026-12")).resolves.toBe("mid");
    await expect(source.getAvailsBucket("display-ros", "Q4-2026")).resolves.toBe("mid");
  });

  it("M2 at L and L+60000 December and Q4 reject unknown_period; 2027 periods answer", async () => {
    let clock = C;
    const source = makeSource(fakeGoogle().fetchImpl, () => clock);
    await source.refresh();
    for (const at of [L, L + 60_000]) {
      clock = at;
      await expect(source.getAvailsBucket("display-ros", "2026-12")).rejects.toMatchObject({ reason: "unknown_period" });
      await expect(source.getAvailsBucket("display-ros", "Q4-2026")).rejects.toMatchObject({ reason: "unknown_period" });
      await expect(source.getAvailsBucket("display-ros", "2027-01")).resolves.toBe("mid");
      await expect(source.getAvailsBucket("display-ros", "2027-02")).resolves.toBe("mid");
      await expect(source.getAvailsBucket("display-ros", "Q1-2027")).resolves.toBe("mid");
    }
  });

  it("M3 listAvailability at L omits closed periods and lists only 2027-01, 2027-02, Q1-2027", async () => {
    let clock = C;
    const source = makeSource(fakeGoogle().fetchImpl, () => clock);
    await source.refresh();
    clock = L;
    const listed = await source.listAvailability();
    expect(listed.map((e) => e.period).sort()).toEqual(["2027-01", "2027-02", "Q1-2027"]);
  });

  it("M4 checkAvailability at L over 2027-01 is partial with Q1-2027 then 2027-02 alternatives", async () => {
    let clock = C;
    const source = makeSource(fakeGoogle().fetchImpl, () => clock);
    await source.refresh();
    clock = L;
    const result = await new ForecastEngine(source).checkAvailability("display-ros", "2027-01", 3_000_000);
    expect(result.status).toBe("partial");
    expect(result.alternatives.map((a) => `${a.family_id}/${a.period}`)).toEqual([
      "display-ros/Q1-2027",
      "display-ros/2027-02",
    ]);
  });

  it("M5 America/New_York closes 2026-12 at 05:00Z (not at 04:59:59.999Z)", async () => {
    let clock = Date.UTC(2027, 0, 1, 4, 50, 0);
    const source = makeSource(fakeGoogle({ timeZone: "America/New_York" }).fetchImpl, () => clock);
    await source.refresh();
    clock = Date.UTC(2027, 0, 1, 4, 59, 59, 999);
    await expect(source.getAvailsBucket("display-ros", "2026-12")).resolves.toBe("mid");
    clock = Date.UTC(2027, 0, 1, 5, 0, 0);
    await expect(source.getAvailsBucket("display-ros", "2026-12")).rejects.toMatchObject({ reason: "unknown_period" });
  });

  it("M6 November closes at 23:00Z while Q4-2026 stays open", async () => {
    let clock = Date.UTC(2026, 10, 30, 22, 50, 0);
    const source = makeSource(fakeGoogle().fetchImpl, () => clock);
    await source.refresh();
    clock = Date.UTC(2026, 10, 30, 23, 0, 0);
    await expect(source.getAvailsBucket("display-ros", "2026-11")).rejects.toMatchObject({ reason: "unknown_period" });
    await expect(source.getAvailsBucket("display-ros", "Q4-2026")).resolves.toBe("mid");
  });

  it("M7 October closes at 2026-10-31T23:00Z, not at 22:59:59.999Z", async () => {
    let clock = Date.UTC(2026, 9, 31, 22, 50, 0);
    const source = makeSource(fakeGoogle().fetchImpl, () => clock);
    await source.refresh();
    clock = Date.UTC(2026, 9, 31, 22, 59, 59, 999);
    await expect(source.getAvailsBucket("display-ros", "2026-10")).resolves.toBe("mid");
    clock = Date.UTC(2026, 9, 31, 23, 0, 0);
    await expect(source.getAvailsBucket("display-ros", "2026-10")).rejects.toMatchObject({ reason: "unknown_period" });
  });

  it("M8 fixed periods [2026-03] closes at 2026-03-31T22:00Z, not at 21:59:59.999Z", async () => {
    let clock = Date.UTC(2026, 2, 31, 21, 50, 0);
    const source = makeSource(fakeGoogle().fetchImpl, () => clock, ["2026-03"]);
    await source.refresh();
    clock = Date.UTC(2026, 2, 31, 21, 59, 59, 999);
    await expect(source.getAvailsBucket("display-ros", "2026-03")).resolves.toBe("mid");
    clock = Date.UTC(2026, 2, 31, 22, 0, 0);
    await expect(source.getAvailsBucket("display-ros", "2026-03")).rejects.toMatchObject({ reason: "unknown_period" });
  });

  it("M9 a refresh crossing L makes 4 calls, skips 2 and sends January IMMEDIATELY", async () => {
    let clock = L - 1000;
    const google = fakeGoogle({ onForecast: (n) => { if (n === 1) clock = L + 1; } });
    const source = makeSource(google.fetchImpl, () => clock);
    const report = await source.refresh();

    const forecasts = google.calls.filter((c) => c.url.endsWith("/ForecastService"));
    expect(forecasts).toHaveLength(4);
    expect(report).toEqual({ ok: 3, failed: 0, skipped: 2, errors: [] });
    await expect(source.getAvailsBucket("display-ros", "2026-12")).rejects.toMatchObject({ reason: "unknown_period" });
    await expect(source.getAvailsBucket("display-ros", "Q4-2026")).rejects.toMatchObject({ reason: "unknown_period" });
    const january = forecasts.find((c) => endMonth(c.body) === 1);
    expect(january).toBeDefined();
    expect(january!.body).toContain("<startDateTimeType>IMMEDIATELY</startDateTimeType>");
  });

  it("M10 failed refresh at L+1 does not throw, keeps December closed, January answers and size is 3", async () => {
    let clock = C;
    let networkDown = false;
    const google = fakeGoogle({ failNetwork: () => networkDown });
    const source = makeSource(google.fetchImpl, () => clock);
    await source.refresh();
    clock = L + 1;
    networkDown = true;
    await expect(source.refresh()).resolves.toBeDefined();
    await expect(source.getAvailsBucket("display-ros", "2026-12")).rejects.toMatchObject({ reason: "unknown_period" });
    await expect(source.getAvailsBucket("display-ros", "2027-01")).resolves.toBe("mid");
    expect(source.snapshotSize()).toBe(3);
  });

  it("M11 refresh at C then a correct one at L+1 leaves 5 entries: 2027-01..03, Q1-2027, Q2-2027", async () => {
    let clock = C;
    const source = makeSource(fakeGoogle().fetchImpl, () => clock);
    await source.refresh();
    clock = L + 1;
    await source.refresh();
    expect(source.snapshotSize()).toBe(5);
    const listed = await source.listAvailability();
    expect(listed.map((e) => e.period).sort()).toEqual(["2027-01", "2027-02", "2027-03", "Q1-2027", "Q2-2027"]);
  });

  it("M12 at C+91min December is unknown_period (not stale) while January is stale", async () => {
    let clock = C;
    const source = makeSource(fakeGoogle().fetchImpl, () => clock);
    await source.refresh();
    clock = C + 91 * 60_000;
    await expect(source.getAvailsBucket("display-ros", "2026-12")).rejects.toMatchObject({ reason: "unknown_period" });
    await expect(source.getAvailsBucket("display-ros", "2027-01")).rejects.toMatchObject({ reason: "stale" });
  });

  it("M13 MCP at L rejects closed periods with NOT_FOUND, no ledger event, and still serves 2027-01", async () => {
    let clock = C;
    const source = makeSource(fakeGoogle().fetchImpl, () => clock);
    await source.refresh();
    clock = L;
    const { call, ledger } = await setupFamilyServer(new ForecastEngine(source));
    const forecastEvents = () =>
      ledger.allEntries().filter((e) => e.event_class === EventClass.FORECAST_REQUEST).length;
    const before = forecastEvents();

    for (const period of ["2026-12", "Q4-2026", "2026-Q4"]) {
      for (const [tool, extra] of [
        ["get_forecast", {}],
        ["check_availability", { impressions: 1_000_000 }],
      ] as const) {
        const res = await call(tool, { family_id: "display-ros", period, ...extra });
        expect(res.isError).toBe(true);
        const text = responseText(res);
        expect(text).not.toContain("unknown_period");
        expect((JSON.parse(text) as { code?: string }).code).toBe("NOT_FOUND");
      }
    }
    expect(forecastEvents()).toBe(before);

    const ok = await call("get_forecast", { family_id: "display-ros", period: "2027-01" });
    expect(ok.isError).toBeFalsy();
    expect(callJson(ok)).toMatchObject({ family_id: "display-ros", period: "2027-01", bucket: "mid" });
  });

  it("M14 reads of M2, M4 and M13 make no new calls to the fake network", async () => {
    let clock = C;
    const google = fakeGoogle();
    const source = makeSource(google.fetchImpl, () => clock);
    await source.refresh();
    clock = L;
    const before = google.calls.length;

    const readM2 = async () => {
      for (const period of ["2026-12", "Q4-2026", "2027-01", "2027-02", "Q1-2027"]) {
        await source.getAvailsBucket("display-ros", period).catch(() => undefined);
      }
    };
    await readM2();
    await new ForecastEngine(source).checkAvailability("display-ros", "2027-01", 3_000_000).catch(() => undefined);
    const { call } = await setupFamilyServer(new ForecastEngine(source));
    for (const period of ["2026-12", "Q4-2026", "2026-Q4"]) {
      await call("get_forecast", { family_id: "display-ros", period });
      await call("check_availability", { family_id: "display-ros", period, impressions: 1_000_000 });
    }
    await call("get_forecast", { family_id: "display-ros", period: "2027-01" });
    clock = L + 60_000;
    await readM2();

    expect(google.calls.length).toBe(before);
  });

  it("M15 a table source reports the quarter's own rounded figure, not the sum of months", async () => {
    const rows: Array<[string, string, number, number | null]> = [
      ["display-ros", "2026-10", 2_000_000, null],
      ["display-ros", "2026-11", 3_150_000, null],
      ["display-ros", "2026-12", 1_000_000, null],
      ["display-ros", "Q4-2026", 9_000_000, null],
    ];
    const estimate = (units: number, viewableUnits: number | null): AvailabilityEstimate => ({ units, viewableUnits, asOf: null });
    const tableSource: ForecastSource = {
      live: true,
      async getAvailsBucket() {
        return "low";
      },
      async getAvailability(family_id, period) {
        const row = rows.find(([f, p]) => f === family_id && p === period);
        if (!row) throw new Error("not in table");
        return estimate(row[2], row[3]);
      },
      async listAvailability(): Promise<ListedAvailability[]> {
        return rows.map(([family_id, period, units, viewable]) => ({
          family_id,
          period,
          estimate: estimate(units, viewable),
        }));
      },
    };
    const engine = new ForecastEngine(tableSource);
    const months = await Promise.all(
      ["2026-10", "2026-11", "2026-12"].map((period) => engine.checkAvailability("display-ros", period, 1))
    );
    expect(months.map((m) => m.deliverable_up_to)).toEqual([2_000_000, 3_100_000, 1_000_000]);

    const quarter = await engine.checkAvailability("display-ros", "Q4-2026", 5_000_000);
    expect(quarter.deliverable_up_to).toBe(9_000_000);
    expect(quarter.deliverable_up_to).not.toBe(6_100_000); // rounded sum of months
    expect(quarter.deliverable_up_to).not.toBe(6_150_000); // raw sum of months
  });
});
