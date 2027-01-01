// The buyer does not know the network's time zone. Shifting by the largest UTC offset (+14 h)
// keeps the chosen quarter open in every zone and inside the default rolling window.
const MAX_AHEAD_UTC_OFFSET_HOURS = 14;
const MS_PER_HOUR = 3_600_000;

export function defaultPeriod(now: Date = new Date()): string {
  const shifted = new Date(now.getTime() + MAX_AHEAD_UTC_OFFSET_HOURS * MS_PER_HOUR);
  const quarter = Math.floor(shifted.getUTCMonth() / 3) + 1;
  return `Q${quarter}-${shifted.getUTCFullYear()}`;
}
