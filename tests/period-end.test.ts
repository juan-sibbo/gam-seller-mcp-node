import { describe, it, expect } from "vitest";
import {
  compareDates,
  parsePeriod,
  periodEndExclusiveMs,
  periodStartMs,
  todayIn,
  type DateParts,
  type PeriodRange,
} from "../src/forecast/period.js";

function rangeOf(period: string): PeriodRange {
  const range = parsePeriod(period);
  if (range === null) throw new Error(`invalid test period: ${period}`);
  return range;
}

function nextDay(date: DateParts): DateParts {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

// Values computed with Node 22.23.4 for E04-1.
const END_TABLE: Array<{ zone: string; period: string; result: string }> = [
  { zone: "Europe/Madrid", period: "2026-12", result: "2026-12-31T23:00:00.000Z" },
  { zone: "Europe/Madrid", period: "Q4-2026", result: "2026-12-31T23:00:00.000Z" },
  { zone: "Europe/Madrid", period: "2026-q4", result: "2026-12-31T23:00:00.000Z" },
  { zone: "Europe/Madrid", period: "2026-10", result: "2026-10-31T23:00:00.000Z" },
  { zone: "Europe/Madrid", period: "2026-03", result: "2026-03-31T22:00:00.000Z" },
  { zone: "Europe/Madrid", period: "Q1-2026", result: "2026-03-31T22:00:00.000Z" },
  { zone: "UTC", period: "2026-12", result: "2027-01-01T00:00:00.000Z" },
  { zone: "America/New_York", period: "2026-12", result: "2027-01-01T05:00:00.000Z" },
  { zone: "Asia/Kolkata", period: "2026-12", result: "2026-12-31T18:30:00.000Z" },
  { zone: "Pacific/Kiritimati", period: "2026-12", result: "2026-12-31T10:00:00.000Z" },
  { zone: "Pacific/Pago_Pago", period: "2026-12", result: "2027-01-01T11:00:00.000Z" },
  { zone: "America/Asuncion", period: "2023-09", result: "2023-10-01T04:00:00.000Z" },
  { zone: "America/Havana", period: "2026-10", result: "2026-11-01T04:00:00.000Z" },
];

describe.each(END_TABLE)("periodEndExclusiveMs($zone, $period)", ({ zone, period, result }) => {
  it("is the first instant of the day after the period ends", () => {
    const range = rangeOf(period);
    const end = Date.parse(result);
    expect(periodEndExclusiveMs(range, zone)).toBe(end);
    expect(todayIn(zone, new Date(end - 1))).toEqual(range.end);
    expect(todayIn(zone, new Date(end))).toEqual(nextDay(range.end));
  });
});

const START_TABLE: Array<{ zone: string; period: string; result: string }> = [
  { zone: "Europe/Madrid", period: "2027-01", result: "2026-12-31T23:00:00.000Z" },
  { zone: "Europe/Madrid", period: "Q1-2027", result: "2026-12-31T23:00:00.000Z" },
  { zone: "Europe/Madrid", period: "2026-04", result: "2026-03-31T22:00:00.000Z" },
  { zone: "America/New_York", period: "2027-01", result: "2027-01-01T05:00:00.000Z" },
  { zone: "America/Asuncion", period: "2023-10", result: "2023-10-01T04:00:00.000Z" },
  { zone: "America/Havana", period: "2026-11", result: "2026-11-01T04:00:00.000Z" },
];

describe.each(START_TABLE)("periodStartMs($zone, $period)", ({ zone, period, result }) => {
  it("is the first instant of the period's first local day", () => {
    const range = rangeOf(period);
    const start = Date.parse(result);
    expect(periodStartMs(range, zone)).toBe(start);
    expect(compareDates(todayIn(zone, new Date(start - 1)), range.start)).toBeLessThan(0);
    expect(todayIn(zone, new Date(start))).toEqual(range.start);
  });
});

describe("adjacent periods in one time zone", () => {
  it("every month of 2026 in Europe/Madrid ends where the next month begins", () => {
    for (let month = 1; month <= 12; month++) {
      const current = rangeOf(`2026-${String(month).padStart(2, "0")}`);
      const next = month === 12 ? rangeOf("2027-01") : rangeOf(`2026-${String(month + 1).padStart(2, "0")}`);
      expect(periodEndExclusiveMs(current, "Europe/Madrid"), `2026-${month}`).toBe(
        periodStartMs(next, "Europe/Madrid")
      );
    }
  });
});

describe("an invalid time zone", () => {
  const range = rangeOf("2026-12");
  const now = new Date("2026-12-15T12:00:00.000Z");

  it("todayIn throws Intl's RangeError", () => {
    expect(() => todayIn("Not/AZone", now)).toThrow(RangeError);
  });

  it("periodStartMs throws Intl's RangeError", () => {
    expect(() => periodStartMs(range, "Not/AZone")).toThrow(RangeError);
  });

  it("periodEndExclusiveMs throws Intl's RangeError", () => {
    expect(() => periodEndExclusiveMs(range, "Not/AZone")).toThrow(RangeError);
  });
});
