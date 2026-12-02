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
