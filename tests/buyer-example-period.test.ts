import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { join } from "path";
import { rollingPeriods, todayIn } from "../src/forecast/gam-source.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

interface PeriodModule {
  defaultPeriod(now?: Date): string;
}

async function defaultPeriodAt(now: Date): Promise<string> {
  const mod = (await import("../examples/buyer-client-ts/period.js")) as PeriodModule;
  return mod.defaultPeriod(now);
}

describe("defaultPeriod — UTC quarter from now + 14 h", () => {
  const cases: Array<[string, string]> = [
    ["2026-12-28T16:00:00.000Z", "Q4-2026"],
    ["2026-12-31T09:59:59.999Z", "Q4-2026"],
    ["2026-12-31T10:00:00.000Z", "Q1-2027"],
    ["2027-01-01T05:00:00.000Z", "Q1-2027"],
    ["2027-03-31T10:00:00.000Z", "Q2-2027"],
  ];

  for (const [instant, expected] of cases) {
    it(`${instant} -> ${expected}`, async () => {
      expect(await defaultPeriodAt(new Date(instant))).toBe(expected);
    });
  }
});

describe("defaultPeriod — always inside the default rolling window", () => {
  const ZONES = [
    "Pacific/Kiritimati",
    "Europe/Madrid",
    "UTC",
    "America/New_York",
    "Pacific/Pago_Pago",
  ];
  const START = Date.parse("2026-12-31T08:00:00.000Z");
  const END = Date.parse("2027-01-01T14:00:00.000Z");
  const HOUR_MS = 3_600_000;

  it("is offered in every zone at every hour around the new year", async () => {
    for (let ms = START; ms <= END; ms += HOUR_MS) {
      const instant = new Date(ms);
      const period = await defaultPeriodAt(instant);
      for (const zone of ZONES) {
        const offered = rollingPeriods(todayIn(zone, instant));
        expect(
          offered,
          `${zone} at ${instant.toISOString()} offers ${offered.join(", ")}; defaultPeriod is ${period}`
        ).toContain(period);
      }
    }
  });
});

describe("buyer examples — no literal quarter", () => {
  const files = [
    "examples/buyer-client-ts/agent.ts",
    "examples/buyer-client-ts/demo.ts",
    "demo/run-demo.ts",
  ];

  for (const file of files) {
    it(`${file} does not hard-code a quarter`, () => {
      const source = readFileSync(join(repoRoot, file), "utf-8");
      expect(source).not.toMatch(/Q[1-4]-20\d\d/);
    });
  }
});
