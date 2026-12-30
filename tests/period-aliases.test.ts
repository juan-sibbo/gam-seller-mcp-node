import { describe, it, expect } from "vitest";
import { SeededForecastSource } from "../src/forecast/seeded-source.js";
import { ForecastEngine, SyntheticForecastSource, FORECAST_BUCKET } from "../src/forecast/engine.js";
import { canonicalPeriod } from "../src/forecast/period.js";

const QUARTER_ALIASES = ["Q4-2026", "q4-2026", "2026-Q4", "2026-q4"];

describe("one period, one answer", () => {
  it("canonicalizes every accepted spelling to YYYY-MM or Qn-YYYY", () => {
    for (const alias of QUARTER_ALIASES) expect(canonicalPeriod(alias)).toBe("Q4-2026");
    expect(canonicalPeriod("2026-10")).toBe("2026-10");
    expect(canonicalPeriod("2026-13")).toBeNull();
  });

  it("a seeded quarter answers the same for every spelling of it", async () => {
    const engine = new ForecastEngine(
      SeededForecastSource.fromConfig({ buckets: [{ family_id: "display-ros", period: "Q4-2026", bucket: "low" }] })
    );
    for (const alias of QUARTER_ALIASES) {
      expect((await engine.forecast("display-ros", alias)).bucket, alias).toBe(FORECAST_BUCKET.LOW);
    }
  });

  it("a seed written in another spelling is reachable through the canonical one", async () => {
    const engine = new ForecastEngine(
      SeededForecastSource.fromConfig({ buckets: [{ family_id: "display-ros", period: "2026-q4", bucket: "low" }] })
    );
    expect((await engine.forecast("display-ros", "Q4-2026")).bucket).toBe(FORECAST_BUCKET.LOW);
  });

  it("the synthetic source answers the same for every spelling", async () => {
    const engine = new ForecastEngine(new SyntheticForecastSource());
    const buckets = await Promise.all(QUARTER_ALIASES.map(async (p) => (await engine.forecast("display-ros", p)).bucket));
    expect(new Set(buckets).size).toBe(1);
  });
});

describe("periods are bounded to the years 2000-2099", () => {
  it("refuses a year outside the range in every spelling", () => {
    for (const p of ["Q1-0999", "0999-Q1", "1999-12", "Q4-1999", "2100-01", "Q1-2100", "2100-Q1"]) {
      expect(canonicalPeriod(p), p).toBeNull();
    }
  });

  it("accepts both ends of the range", () => {
    expect(canonicalPeriod("2000-01")).toBe("2000-01");
    expect(canonicalPeriod("2099-q4")).toBe("Q4-2099");
  });

  it("canonicalPeriod is idempotent", () => {
    for (const p of [...QUARTER_ALIASES, "2026-10", "2000-Q1", "q2-2099"]) {
      const once = canonicalPeriod(p);
      expect(once, p).not.toBeNull();
      expect(canonicalPeriod(once!), p).toBe(once);
    }
  });
});

describe("forecast.json refuses two seeds for the same family and period", () => {
  it("in two spellings of one quarter", () => {
    expect(() =>
      SeededForecastSource.fromConfig({
        buckets: [
          { family_id: "display-ros", period: "Q4-2026", bucket: "low" },
          { family_id: "display-ros", period: "2026-q4", bucket: "high" },
        ],
      })
    ).toThrow(/buckets\[1\].*duplicate/i);
  });

  it("in the same spelling", () => {
    expect(() =>
      SeededForecastSource.fromConfig({
        buckets: [
          { family_id: "display-ros", period: "2026-10", bucket: "low" },
          { family_id: "display-ros", period: "2026-10", bucket: "high" },
        ],
      })
    ).toThrow(/buckets\[1\].*duplicate/i);
  });
});
