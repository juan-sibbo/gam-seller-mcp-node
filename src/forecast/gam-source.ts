import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { operatorConfigDir } from "../config/resolve.js";
import { loadServiceAccountKey, ServiceAccountTokenProvider } from "../gam/auth.js";
import { DEFAULT_GAM_API_VERSION, firstTagText, GamSoapClient, xmlEscape } from "../gam/soap.js";
import { FORECAST_TTL_SECONDS, type ForecastBucket } from "./engine.js";
import {
  bucketForImpressions,
  DEFAULT_FORECAST_THRESHOLDS,
  validateThresholds,
  type ForecastThresholds,
} from "./seeded-source.js";
import { ForecastUnavailableError, type AvailabilityEstimate, type ForecastSource, type ListedAvailability } from "./source.js";
import {
  canonicalPeriod,
  compareDates,
  parsePeriod,
  periodEndExclusiveMs,
  periodStartMs,
  todayIn,
  type DateParts,
  type PeriodRange,
} from "./period.js";

export { parsePeriod, todayIn, type DateParts, type PeriodRange };

export { ForecastUnavailableError };

// GamForecastSource — live availability from GAM's ForecastService (DP-AB-01 §5.2, issue #4).
//
// SNAPSHOT MODEL: the source asks GAM for every configured (family, period) pair at boot and then
// every FORECAST_TTL_SECONDS, and answers buyers from that snapshot. A buyer request never causes
// an outbound call (tests/egress-surface.test.ts), buyers cannot generate load on the publisher's
// GAM, and the call volume is fixed by operator config (families × periods per cycle).
// Entries close at the first local instant of the day after the period ends, in the network's
// time zone; a closed period is withheld from buyers and dropped on refresh.
//
// Each forecast is a PROSPECTIVE line item — built in memory, sent to getAvailabilityForecast,
// never saved. Nothing in GAM is created, modified or reserved. Only `availableUnits` is kept. It
// is a forecast CONDITIONED on that prospective line item (type, priority, dates, sizes, ad units),
// so a family's targeting should mirror how the product is really sold. Buyers see it as a
// Low/Mid/High bucket (get_forecast) or as commercial availability rounded by the publisher's
// disclosure policy (check_availability). Other GAM figures (matched/possible/reserved units, which
// reflect other buyers' bookings) are never used, and the ledger records no volumes.
//
// Config (config/gam.json — OPT-IN; absent → seeded/synthetic source, unchanged behavior):
//   {
//     "network_code": "12345678",
//     "service_account_key_path": "/secure/key.json",     // or env GAM_SA_KEY_PATH (wins)
//     "api_version": "v202608",                           // optional
//     "thresholds": { "mid": 1000000, "high": 10000000 },  // optional; same semantics as forecast.json
//     "periods": ["2026-10", "Q4-2026"],                  // optional; default: rolling window
//     "families": {
//       "display-ros":    { "sizes": ["300x250", "728x90"], "priority": 8 },        // whole network
//       "video-pre-roll": { "sizes": ["640x480"], "environment": "VIDEO_PLAYER",
//                           "ad_unit_ids": ["21700000000"] }
//     },
//     "disclosure": { "significant_figures": 2, "haircut": 1, "min_quantity": 0 }   // optional
//   }

export const GAM_CONFIG_FILE = "gam.json";
export const GAM_SA_KEY_ENV = "GAM_SA_KEY_PATH";
export const GAM_APPLICATION_NAME = "gam-seller-mcp-node";
export const GAM_REFRESH_INTERVAL_MS = FORECAST_TTL_SECONDS * 1000;
// A snapshot entry older than this is withheld instead of served (GAM unreachable for 3 cycles).
export const GAM_MAX_STALENESS_MS = 3 * GAM_REFRESH_INTERVAL_MS;
// Goal of the prospective line item. availableUnits does not depend on it; GAM echoes it back as
// reservedUnits, which is why reservedUnits is ignored.
const PROSPECTIVE_GOAL_UNITS = 1000;
const ROLLING_MONTHS = 3;
// GAM rejects video line items without a max creative duration; 30 s covers standard pre-roll.
const VIDEO_MAX_DURATION_MS = 30_000;

const ENVIRONMENTS = new Set(["BROWSER", "VIDEO_PLAYER"]);

export interface GamFamilyTargeting {
  sizes: Array<{ width: number; height: number }>;
  environment: "BROWSER" | "VIDEO_PLAYER";
  priority?: number; // STANDARD line item priority, 6–10; absent → GAM's default
  adUnitIds?: string[]; // absent → the network's effective root ad unit, descendants included
}

export interface GamForecastSourceConfig {
  families: ReadonlyMap<string, GamFamilyTargeting>;
  thresholds: ForecastThresholds;
  periods?: string[]; // absent → rolling window recomputed each cycle
}


// Current month + the next ROLLING_MONTHS-1, plus the current and next quarter.
export function rollingPeriods(today: DateParts): string[] {
  const months = Array.from({ length: ROLLING_MONTHS }, (_, i) => {
    const index = today.month - 1 + i;
    const year = today.year + Math.floor(index / 12);
    return `${year}-${String((index % 12) + 1).padStart(2, "0")}`;
  });
  const q = Math.floor((today.month - 1) / 3) + 1;
  const quarters = [`Q${q}-${today.year}`, q === 4 ? `Q1-${today.year + 1}` : `Q${q + 1}-${today.year}`];
  return [...months, ...quarters];
}

function dateTimeXml(tag: string, d: DateParts, endOfDay: boolean, timeZone: string): string {
  const [h, m, s] = endOfDay ? [23, 59, 59] : [0, 0, 0];
  return (
    `<${tag}><date><year>${d.year}</year><month>${d.month}</month><day>${d.day}</day></date>` +
    `<hour>${h}</hour><minute>${m}</minute><second>${s}</second>` +
    `<timeZoneId>${xmlEscape(timeZone)}</timeZoneId></${tag}>`
  );
}

// Prospective line item for getAvailabilityForecast. Element order = XSD sequence of LineItem.
export function prospectiveLineItemXml(args: {
  range: PeriodRange;
  startsImmediately: boolean;
  targeting: GamFamilyTargeting;
  adUnitIds: string[];
  timeZone: string;
  currencyCode: string;
}): string {
  const { range, startsImmediately, targeting, adUnitIds, timeZone, currencyCode } = args;
  const start = startsImmediately
    ? `<startDateTimeType>IMMEDIATELY</startDateTimeType>`
    : dateTimeXml("startDateTime", range.start, false, timeZone);
  const placeholders = targeting.sizes
    .map(
      (s) =>
        `<creativePlaceholders><size><width>${s.width}</width><height>${s.height}</height>` +
        `<isAspectRatio>false</isAspectRatio></size></creativePlaceholders>`
    )
    .join("");
  const adUnits = adUnitIds
    .map((id) => `<targetedAdUnits><adUnitId>${xmlEscape(id)}</adUnitId><includeDescendants>true</includeDescendants></targetedAdUnits>`)
    .join("");
  return (
    `<lineItem><lineItem>` +
    start +
    dateTimeXml("endDateTime", range.end, true, timeZone) +
    `<lineItemType>STANDARD</lineItemType>` +
    (targeting.priority !== undefined ? `<priority>${targeting.priority}</priority>` : "") +
    `<costPerUnit><currencyCode>${xmlEscape(currencyCode)}</currencyCode><microAmount>1000000</microAmount></costPerUnit>` +
    `<costType>CPM</costType>` +
    placeholders +
    `<environmentType>${targeting.environment}</environmentType>` +
    (targeting.environment === "VIDEO_PLAYER" ? `<videoMaxDuration>${VIDEO_MAX_DURATION_MS}</videoMaxDuration>` : "") +
    `<primaryGoal><goalType>LIFETIME</goalType><unitType>IMPRESSIONS</unitType><units>${PROSPECTIVE_GOAL_UNITS}</units></primaryGoal>` +
    `<targeting><inventoryTargeting>${adUnits}</inventoryTargeting>` +
    // GAM requires an explicit request platform on video line items (NotNullError otherwise).
    (targeting.environment === "VIDEO_PLAYER"
      ? `<requestPlatformTargeting><targetedRequestPlatforms>VIDEO_PLAYER</targetedRequestPlatforms></requestPlatformTargeting>`
      : "") +
    `</targeting>` +
    `</lineItem></lineItem>` +
    `<forecastOptions><includeTargetingCriteriaBreakdown>false</includeTargetingCriteriaBreakdown>` +
    `<includeContendingLineItems>false</includeContendingLineItems></forecastOptions>`
  );
}

interface NetworkInfo {
  timeZone: string;
  currencyCode: string;
  rootAdUnitId: string;
}

interface SnapshotEntry {
  bucket: ForecastBucket;
  available: number; // availableUnits as GAM returned it; rounded by the disclosure policy before reaching a buyer
  viewable: number | null; // availableUnits of the VIEWABLE_IMPRESSIONS alternative forecast, when GAM returns it
  fetchedAt: number;
  startMs: number; // node-side start of the coverage window
  endExclusiveMs: number; // first instant the period is closed in the network's time zone
}

export interface RefreshReport {
  ok: number;
  failed: number;
  skipped: number;
  errors: string[]; // operator log only
}

// Operator-log description. Node's fetch hides the network cause ("fetch failed") in err.cause.
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: { code?: unknown } }).cause;
  return typeof cause?.code === "string" ? `${err.message} (${cause.code})` : err.message;
}

// Viewable availability from the forecast's alternativeUnitTypeForecasts block, if present.
export function viewableAvailable(xml: string): number | null {
  for (const block of xml.match(/<(?:[\w-]+:)?alternativeUnitTypeForecasts>[\s\S]*?<\/(?:[\w-]+:)?alternativeUnitTypeForecasts>/g) ?? []) {
    if (firstTagText(block, "unitType") !== "VIEWABLE_IMPRESSIONS") continue;
    const units = Number(firstTagText(block, "availableUnits"));
    return Number.isFinite(units) ? units : null;
  }
  return null;
}

function seedKey(family_id: string, period: string): string {
  return JSON.stringify([family_id, canonicalPeriod(period) ?? period]);
}

export class GamForecastSource implements ForecastSource {
  // Declares the data as a live ad-server read: ForecastEngine reports synthetic:false for it.
  readonly live = true;
  private readonly snapshot = new Map<string, SnapshotEntry>();
  private network: NetworkInfo | null = null;

  constructor(
    private readonly client: GamSoapClient,
    private readonly config: GamForecastSourceConfig,
    private readonly now: () => number = Date.now
  ) {}

  async getAvailsBucket(family_id: string, period: string): Promise<ForecastBucket> {
    return this.freshEntry(family_id, period).bucket;
  }

  async getAvailability(family_id: string, period: string): Promise<AvailabilityEstimate> {
    const entry = this.freshEntry(family_id, period);
    return { units: entry.available, viewableUnits: entry.viewable, asOf: entry.fetchedAt };
  }

  // Node-side coverage of one entry: startMs can differ from asOf (when GAM replied) and is not
  // exposed to buyers; the commercial contract will define these fields later.
  coverage(family_id: string, period: string): { startMs: number; endExclusiveMs: number } {
    const entry = this.freshEntry(family_id, period);
    return { startMs: entry.startMs, endExclusiveMs: entry.endExclusiveMs };
  }

  async listAvailability(): Promise<ListedAvailability[]> {
    const fresh: ListedAvailability[] = [];
    for (const [key, entry] of this.snapshot) {
      if (this.isClosed(entry.endExclusiveMs)) continue;
      if (this.now() - entry.fetchedAt > GAM_MAX_STALENESS_MS) continue;
      const [family_id, period] = JSON.parse(key) as [string, string];
      fresh.push({ family_id, period, estimate: { units: entry.available, viewableUnits: entry.viewable, asOf: entry.fetchedAt } });
    }
    return fresh;
  }

  // Formats and channel per family, derived from the forecast targeting — lets discover_products
  // describe a family without the publisher repeating it in catalog.json.
  mediaKitHints(): Map<string, { formats: string[]; channel: "display" | "video" }> {
    return new Map(
      [...this.config.families].map(([family_id, t]) => [
        family_id,
        {
          formats: t.sizes.map((s) => `${s.width}x${s.height}`),
          channel: t.environment === "VIDEO_PLAYER" ? ("video" as const) : ("display" as const),
        },
      ])
    );
  }

  private freshEntry(family_id: string, period: string): SnapshotEntry {
    if (!this.config.families.has(family_id)) throw new ForecastUnavailableError("unknown_family");
    const entry = this.snapshot.get(seedKey(family_id, period));
    if (entry === undefined) {
      throw new ForecastUnavailableError(this.network === null ? "not_ready" : "unknown_period");
    }
    if (this.isClosed(entry.endExclusiveMs)) throw new ForecastUnavailableError("unknown_period");
    if (this.now() - entry.fetchedAt > GAM_MAX_STALENESS_MS) throw new ForecastUnavailableError("stale");
    return entry;
  }

  private isClosed(endExclusiveMs: number): boolean {
    return this.now() >= endExclusiveMs;
  }

  snapshotSize(): number {
    return this.snapshot.size;
  }

  // One refresh cycle. Never throws: a failed pair keeps its previous entry (served until it goes
  // stale), and the report tells the operator what happened.
  async refresh(): Promise<RefreshReport> {
    const report: RefreshReport = { ok: 0, failed: 0, skipped: 0, errors: [] };
    for (const [key, entry] of this.snapshot) {
      if (this.isClosed(entry.endExclusiveMs)) this.snapshot.delete(key);
    }
    try {
      this.network = await this.fetchNetwork();
    } catch (err) {
      report.failed = this.config.families.size;
      report.errors.push(describeError(err));
      return report;
    }
    const { timeZone, currencyCode, rootAdUnitId } = this.network;
    const today = todayIn(timeZone, new Date(this.now()));
    const rawPeriods = this.config.periods ?? rollingPeriods(today);
    const seen = new Set<string>();
    const periods: Array<{ period: string; range: PeriodRange | null; endExclusiveMs: number | null }> = [];
    for (const period of rawPeriods) {
      const canonical = canonicalPeriod(period) ?? period;
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      const range = parsePeriod(period);
      periods.push({ period, range, endExclusiveMs: range === null ? null : periodEndExclusiveMs(range, timeZone) });
    }
    if (
      this.config.periods !== undefined &&
      periods.length > 0 &&
      periods.every((p) => p.endExclusiveMs !== null && this.isClosed(p.endExclusiveMs))
    ) {
      report.errors.push(`[gam] every period in gam.json "periods" is over; buyers get NOT_FOUND until it is updated.`);
    }

    for (const [family_id, targeting] of this.config.families) {
      for (const { period, range, endExclusiveMs } of periods) {
        if (range === null || endExclusiveMs === null) {
          report.skipped++; // unparseable — nothing to forecast
          continue;
        }
        const sentAt = this.now();
        if (this.isClosed(endExclusiveMs)) {
          report.skipped++; // already over — do not call GAM
          continue;
        }
        const pairToday = todayIn(timeZone, new Date(sentAt));
        const startsImmediately = compareDates(range.start, pairToday) <= 0;
        const body = prospectiveLineItemXml({
          range,
          startsImmediately,
          targeting,
          adUnitIds: targeting.adUnitIds ?? [rootAdUnitId],
          timeZone,
          currencyCode,
        });
        try {
          const xml = await this.client.call("ForecastService", "getAvailabilityForecast", body);
          if (this.isClosed(endExclusiveMs)) {
            report.skipped++; // closed while GAM was answering — do not store it
            continue;
          }
          const available = Number(firstTagText(xml, "availableUnits"));
          if (!Number.isFinite(available)) throw new Error(`[gam] forecast response without availableUnits`);
          this.snapshot.set(seedKey(family_id, period), {
            bucket: bucketForImpressions(available, this.config.thresholds),
            available,
            viewable: viewableAvailable(xml),
            fetchedAt: this.now(),
            startMs: startsImmediately ? sentAt : periodStartMs(range, timeZone),
            endExclusiveMs,
          });
          report.ok++;
        } catch (err) {
          report.failed++;
          report.errors.push(`${family_id}/${period}: ${describeError(err)}`);
        }
      }
    }
    return report;
  }

  private async fetchNetwork(): Promise<NetworkInfo> {
    const xml = await this.client.call("NetworkService", "getCurrentNetwork", "");
    const timeZone = firstTagText(xml, "timeZone");
    const currencyCode = firstTagText(xml, "currencyCode");
    const rootAdUnitId = firstTagText(xml, "effectiveRootAdUnitId");
    if (!timeZone || !currencyCode || !rootAdUnitId) {
      throw new Error(`[gam] getCurrentNetwork response is missing timeZone/currencyCode/effectiveRootAdUnitId`);
    }
    try {
      todayIn(timeZone, new Date(this.now()));
    } catch (err) {
      if (err instanceof RangeError) throw new Error("[gam] getCurrentNetwork returned an unknown time zone.");
      throw err;
    }
    return { timeZone, currencyCode, rootAdUnitId };
  }
}

// ── config/gam.json ──────────────────────────────────────────────────────────

interface RawGamConfig {
  network_code?: unknown;
  service_account_key_path?: unknown;
  api_version?: unknown;
  thresholds?: ForecastThresholds;
  periods?: unknown;
  families?: unknown;
}

function parseSize(value: unknown, where: string): { width: number; height: number } {
  const match = typeof value === "string" ? value.match(/^(\d+)x(\d+)$/) : null;
  if (!match) throw new Error(`[gam] gam.json ${where}: size must look like "300x250" (got ${JSON.stringify(value)}).`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

function parseFamilies(raw: unknown): Map<string, GamFamilyTargeting> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.keys(raw).length === 0) {
    throw new Error(`[gam] gam.json: "families" must be a non-empty object keyed by family_id.`);
  }
  const families = new Map<string, GamFamilyTargeting>();
  for (const [family_id, value] of Object.entries(raw)) {
    const f = value as { sizes?: unknown; environment?: unknown; ad_unit_ids?: unknown; priority?: unknown };
    if (!Array.isArray(f.sizes) || f.sizes.length === 0) {
      throw new Error(`[gam] gam.json families.${family_id}: "sizes" must be a non-empty array.`);
    }
    const environment = f.environment ?? "BROWSER";
    if (typeof environment !== "string" || !ENVIRONMENTS.has(environment)) {
      throw new Error(`[gam] gam.json families.${family_id}: environment must be BROWSER or VIDEO_PLAYER.`);
    }
    if (
      f.ad_unit_ids !== undefined &&
      (!Array.isArray(f.ad_unit_ids) || f.ad_unit_ids.length === 0 || !f.ad_unit_ids.every((id) => typeof id === "string" && /^\d+$/.test(id)))
    ) {
      throw new Error(`[gam] gam.json families.${family_id}: ad_unit_ids must be a non-empty array of numeric strings.`);
    }
    if (f.priority !== undefined && (typeof f.priority !== "number" || !Number.isInteger(f.priority) || f.priority < 6 || f.priority > 10)) {
      // GAM accepts 6–10 for STANDARD line items (INVALID_PRIORITY_FOR_LINE_ITEM_TYPE otherwise).
      throw new Error(`[gam] gam.json families.${family_id}: priority must be an integer from 6 to 10.`);
    }
    families.set(family_id, {
      sizes: f.sizes.map((s, i) => parseSize(s, `families.${family_id}.sizes[${i}]`)),
      environment: environment as GamFamilyTargeting["environment"],
      ...(f.priority !== undefined ? { priority: f.priority as number } : {}),
      ...(f.ad_unit_ids ? { adUnitIds: f.ad_unit_ids as string[] } : {}),
    });
  }
  return families;
}

// Opt-in loader: null when config/gam.json is absent (caller keeps its seeded/synthetic source).
// A PRESENT file is validated fail-closed — an operator who asked for live GAM must not silently
// get synthetic buckets.
export function loadGamForecastSourceFromFile(
  configDir: string = operatorConfigDir(),
  env: NodeJS.ProcessEnv = process.env
): GamForecastSource | null {
  const path = join(configDir, GAM_CONFIG_FILE);
  if (!existsSync(path)) return null;
  const cfg = JSON.parse(readFileSync(path, "utf-8")) as RawGamConfig;

  if (typeof cfg.network_code !== "string" || !/^\d+$/.test(cfg.network_code)) {
    throw new Error(`[gam] gam.json: network_code must be a numeric string.`);
  }
  const keyPath = env[GAM_SA_KEY_ENV] ?? cfg.service_account_key_path;
  if (typeof keyPath !== "string" || keyPath === "") {
    throw new Error(`[gam] gam.json: set service_account_key_path or ${GAM_SA_KEY_ENV}.`);
  }
  const apiVersion = cfg.api_version ?? DEFAULT_GAM_API_VERSION;
  if (typeof apiVersion !== "string" || !/^v\d{6}$/.test(apiVersion)) {
    throw new Error(`[gam] gam.json: api_version must look like "v202608".`);
  }
  const thresholds = cfg.thresholds ?? DEFAULT_FORECAST_THRESHOLDS;
  validateThresholds(thresholds);
  if (cfg.periods !== undefined) {
    if (!Array.isArray(cfg.periods) || cfg.periods.length === 0) {
      throw new Error(`[gam] gam.json: "periods" must be a non-empty array when present.`);
    }
    for (const p of cfg.periods) {
      if (typeof p !== "string" || parsePeriod(p) === null) {
        throw new Error(`[gam] gam.json: period ${JSON.stringify(p)} is not YYYY-MM, Qn-YYYY or YYYY-Qn with a year from 2000 to 2099.`);
      }
    }
    const seen = new Set<string>();
    for (const p of cfg.periods as string[]) {
      const canonical = canonicalPeriod(p)!;
      if (seen.has(canonical)) {
        process.stderr.write(`[gam] gam.json: period "${p}" repeats ${canonical}; it is queried once.\n`);
      } else {
        seen.add(canonical);
      }
    }
  }
  const families = parseFamilies(cfg.families);

  const tokens = new ServiceAccountTokenProvider(loadServiceAccountKey(keyPath));
  const client = new GamSoapClient(
    { networkCode: cfg.network_code, apiVersion, applicationName: GAM_APPLICATION_NAME },
    tokens
  );
  return new GamForecastSource(client, {
    families,
    thresholds,
    ...(cfg.periods ? { periods: cfg.periods as string[] } : {}),
  });
}
