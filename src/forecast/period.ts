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

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const QUARTER_FIRST_RE = /^Q([1-4])-(\d{4})$/i;
const YEAR_FIRST_RE = /^(\d{4})-Q([1-4])$/i;

// Every string parsePeriod accepts, and nothing else: the buyer-facing input format for a period.
export const PERIOD_RE = new RegExp([MONTH_RE, QUARTER_FIRST_RE, YEAR_FIRST_RE].map((re) => re.source).join("|"), "i");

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

