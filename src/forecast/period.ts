// Period vocabulary shared by the forecast sources and the engine: "2026-10" (a month) and
// "Q4-2026" / "2026-Q4" (a quarter), as inclusive calendar date ranges.

export interface DateParts {
  year: number;
  month: number;
  day: number;
}

export interface PeriodRange {
  start: DateParts;
  end: DateParts; // inclusive last day
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// Years 2000-2099 only, so every year has four digits and a period stays valid whatever the
// clock says. No regex flags: PERIOD_RE is published as a JSON Schema pattern, which drops them.
const MONTH_RE = /^(20\d\d)-(0[1-9]|1[0-2])$/;
const QUARTER_FIRST_RE = /^[Qq]([1-4])-(20\d\d)$/;
const YEAR_FIRST_RE = /^(20\d\d)-[Qq]([1-4])$/;

// Every string parsePeriod accepts, and nothing else: the buyer-facing input format for a period.
export const PERIOD_RE = new RegExp([MONTH_RE, QUARTER_FIRST_RE, YEAR_FIRST_RE].map((re) => re.source).join("|"));

// "2026-10" → October 2026; "Q4-2026" (or "2026-Q4") → Oct–Dec 2026. Anything else → null.
export function parsePeriod(period: string): PeriodRange | null {
  const month = period.match(MONTH_RE);
  if (month) {
    const year = Number(month[1]);
    const m = Number(month[2]);
    return { start: { year, month: m, day: 1 }, end: { year, month: m, day: lastDayOfMonth(year, m) } };
  }
  const quarterFirst = period.match(QUARTER_FIRST_RE);
  const yearFirst = period.match(YEAR_FIRST_RE);
  if (quarterFirst || yearFirst) {
    const q = Number(quarterFirst ? quarterFirst[1] : yearFirst![2]);
    const year = Number(quarterFirst ? quarterFirst[2] : yearFirst![1]);
    const first = (q - 1) * 3 + 1;
    return {
      start: { year, month: first, day: 1 },
      end: { year, month: first + 2, day: lastDayOfMonth(year, first + 2) },
    };
  }
  return null;
}

// The one spelling of a period, so every accepted alias reaches the same data: "2026-10" for a
// month, "Q4-2026" for a quarter. null for anything parsePeriod refuses.
export function canonicalPeriod(period: string): string | null {
  const range = parsePeriod(period);
  if (range === null) return null;
  if (MONTH_RE.test(period)) return period;
  return `Q${(range.start.month + 2) / 3}-${range.start.year}`;
}

export function compareDates(a: DateParts, b: DateParts): number {
  return a.year - b.year || a.month - b.month || a.day - b.day;
}

// Calendar date "now" in the network's timezone.
export function todayIn(timeZone: string, now: Date): DateParts {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(now)
    .reduce<Record<string, string>>((acc, p) => ({ ...acc, [p.type]: p.value }), {});
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
}

function nextDay(date: DateParts): DateParts {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

// First instant whose local date reaches `date`. Anchoring on UTC midnight and binary-searching
// a fixed window covers offsets from -12 to +14 without assuming any DST shift.
function firstInstantOf(date: DateParts, timeZone: string): number {
  const t = Date.UTC(date.year, date.month - 1, date.day);
  let lo = t - 15 * 60 * 60 * 1000;
  let hi = t + 13 * 60 * 60 * 1000;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (compareDates(todayIn(timeZone, new Date(mid)), date) >= 0) hi = mid;
    else lo = mid;
  }
  return hi;
}

export function periodStartMs(range: PeriodRange, timeZone: string): number {
  return firstInstantOf(range.start, timeZone);
}

export function periodEndExclusiveMs(range: PeriodRange, timeZone: string): number {
  return firstInstantOf(nextDay(range.end), timeZone);
}
