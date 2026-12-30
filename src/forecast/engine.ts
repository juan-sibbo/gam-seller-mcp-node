// Synthetic forecast engine — s5-forecast-demo-mode-authorization-2026-07-04.md
// Produces Low/Mid/High availability buckets from config, zero GAM.
// synthetic: true for every source that is not a live ad-server read (see ForecastSource.live).
// Z3 invariant: response contains no user-level attributes (audience, segment, TC String).
// Rate limit: N=1/T=30s per buyer_id applied in server.ts (same class as discover_products).

import { DEFAULT_DISCLOSURE_POLICY, quantizeAvailability, type DisclosurePolicy } from "./disclosure-policy.js";
import { canonicalPeriod, parsePeriod } from "./period.js";
import type { AvailabilityEstimate, ForecastSource, ListedAvailability } from "./source.js";

// Bucket values — s5-forecast-demo-mode-authorization §bucket-ranges (placeholder for demo).
// Production ranges are [[por definir]] pending pilot publisher inventory data (blocker #6).
export const FORECAST_BUCKET = {
  LOW: "low",
  MID: "mid",
  HIGH: "high",
} as const;

export type ForecastBucket = (typeof FORECAST_BUCKET)[keyof typeof FORECAST_BUCKET];

export const BUCKET_LABELS: Record<ForecastBucket, string> = {
  low: "Limited availability",
  mid: "Moderate availability",
  high: "Strong availability",
};

// TTL 30 min — blocker-#6 §4 RATIFIED
export const FORECAST_TTL_SECONDS = 1800;

export interface ForecastResult {
  family_id: string;
  period: string;
  bucket: ForecastBucket;
  bucket_label: string;
  ttl_seconds: number;
  synthetic: boolean; // false only when the source is a live GAM read (GamForecastSource)
  consent_context: null;        // Pilar 3 reserved field
  legal_basis_provenance: null; // Pilar 3 reserved field
}

export const AVAILABILITY_STATUS = {
  AVAILABLE: "available",     // the requested volume fits under the disclosed availability
  PARTIAL: "partial",         // some volume is available — up to deliverable_up_to
  UNAVAILABLE: "unavailable", // nothing disclosable for this family × period
} as const;

export type AvailabilityStatus = (typeof AVAILABILITY_STATUS)[keyof typeof AVAILABILITY_STATUS];

// check_availability result. `deliverable_up_to` is the publisher's commercial availability: the
// forecast estimate rounded down by the disclosure policy (default 2 significant figures). It is an
// estimate under the product's forecast conditions, not a reservation.
// A family × period where the requested volume does fit — suggested when the request does not.
export interface AvailabilityAlternative {
  family_id: string;
  period: string;
  deliverable_up_to: number;
  viewable_up_to: number | null;
}

// Alternatives are capped so the answer stays a short, actionable list.
export const MAX_ALTERNATIVES = 3;

export interface AvailabilityResult {
  family_id: string;
  period: string;
  requested_impressions: number;
  status: AvailabilityStatus;
  deliverable_up_to: number;
  viewable_up_to: number | null; // viewable impressions within deliverable_up_to, when forecast
  alternatives: AvailabilityAlternative[]; // empty when the request fits
  as_of: string | null;
  valid_for_seconds: number;
  synthetic: boolean;
  consent_context: null;
  legal_basis_provenance: null;
}

// The status is decided on the same figure the buyer sees, so the two never contradict each other.
export function decideAvailability(commercial: number, requested: number): AvailabilityStatus {
  if (commercial <= 0) return AVAILABILITY_STATUS.UNAVAILABLE;
  return requested <= commercial ? AVAILABILITY_STATUS.AVAILABLE : AVAILABILITY_STATUS.PARTIAL;
}

// Default source: deterministic synthetic buckets, zero GAM. The bucket algorithm used to
// live inside ForecastEngine; it is extracted here so the engine depends on the ForecastSource
// seam (source.ts) instead of a hardwired formula. Swapping in a real (GAM) source is a
// constructor injection once the gate + service account land — the engine body does not change.
export class SyntheticForecastSource implements ForecastSource {
  // Deterministic bucket assignment from family_id + period.
  // Same input always produces the same bucket — demo is reproducible across runs.
  async getAvailsBucket(family_id: string, period: string): Promise<ForecastBucket> {
    const buckets: ForecastBucket[] = [FORECAST_BUCKET.LOW, FORECAST_BUCKET.MID, FORECAST_BUCKET.HIGH];
    return buckets[syntheticHash(family_id + period) % 3]!;
  }

  // Deterministic illustrative volumes for the demo (labeled synthetic: true downstream).
  async getAvailability(family_id: string, period: string): Promise<AvailabilityEstimate> {
    const units = SYNTHETIC_UNITS[syntheticHash(family_id + period) % SYNTHETIC_UNITS.length]!;
    return { units, viewableUnits: Math.floor(units * SYNTHETIC_VIEWABLE_RATE), asOf: null };
  }
}

const SYNTHETIC_UNITS = [180_000, 950_000, 2_600_000, 8_300_000, 24_000_000];
const SYNTHETIC_VIEWABLE_RATE = 0.55;

function syntheticHash(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return hash;
}

export class ForecastEngine {
  // Source-agnostic. Defaults to the synthetic source so existing callers and the demo keep
  // working unchanged. `synthetic` is derived from the source's own `live` declaration: only
  // GamForecastSource (a live ForecastService snapshot) sets it, so synthetic and seeded data stay
  // labeled synthetic: true.
  constructor(
    private readonly source: ForecastSource = new SyntheticForecastSource(),
    private readonly policy: DisclosurePolicy = DEFAULT_DISCLOSURE_POLICY
  ) {}

  async forecast(family_id: string, requested: string): Promise<ForecastResult> {
    const period = canonicalPeriod(requested) ?? requested;
    const bucket = await this.source.getAvailsBucket(family_id, period);
    return {
      family_id,
      period,
      bucket,
      bucket_label: BUCKET_LABELS[bucket],
      ttl_seconds: FORECAST_TTL_SECONDS,
      synthetic: this.source.live !== true,
      consent_context: null,
      legal_basis_provenance: null,
    };
  }

  // "Can you deliver `requested` impressions of this family in this period?" The estimate is rounded
  // by the publisher's disclosure policy before the decision is taken. When the request does not
  // fit, suggests where it would: other periods of the same family first, then other families —
  // restricted to `allowedFamilies` (the buyer's entitled families) when given.
  async checkAvailability(
    family_id: string,
    periodInput: string,
    requested: number,
    allowedFamilies?: ReadonlySet<string>
  ): Promise<AvailabilityResult> {
    const period = canonicalPeriod(periodInput) ?? periodInput;
    if (!this.source.getAvailability) {
      throw new Error("forecast source does not support availability checks");
    }
    const estimate = await this.source.getAvailability(family_id, period);
    const commercial = quantizeAvailability(estimate.units, this.policy);
    const status = decideAvailability(commercial, requested);
    const alternatives =
      status === AVAILABILITY_STATUS.AVAILABLE
        ? []
        : await this.findAlternatives(family_id, period, requested, allowedFamilies);
    return {
      family_id,
      period,
      requested_impressions: requested,
      status,
      deliverable_up_to: commercial,
      viewable_up_to: this.viewable(estimate),
      alternatives,
      as_of: estimate.asOf === null ? null : new Date(estimate.asOf).toISOString(),
      valid_for_seconds: FORECAST_TTL_SECONDS,
      synthetic: this.source.live !== true,
      consent_context: null,
      legal_basis_provenance: null,
    };
  }

  private viewable(estimate: AvailabilityEstimate): number | null {
    return estimate.viewableUnits === null ? null : quantizeAvailability(estimate.viewableUnits, this.policy);
  }

  private async findAlternatives(
    family_id: string,
    period: string,
    requested: number,
    allowedFamilies?: ReadonlySet<string>
  ): Promise<AvailabilityAlternative[]> {
    if (!this.source.listAvailability) return [];
    const periodStart = (p: string) => {
      const r = parsePeriod(p);
      return r ? r.start.year * 10_000 + r.start.month * 100 + r.start.day : Number.MAX_SAFE_INTEGER;
    };
    const candidates = (await this.source.listAvailability())
      .filter((c: ListedAvailability) => !(c.family_id === family_id && c.period === period))
      .filter((c) => allowedFamilies === undefined || allowedFamilies.has(c.family_id))
      .map((c) => ({ c, commercial: quantizeAvailability(c.estimate.units, this.policy) }))
      .filter(({ commercial }) => commercial >= requested);
    candidates.sort(
      (a, b) =>
        Number(b.c.family_id === family_id) - Number(a.c.family_id === family_id) ||
        periodStart(a.c.period) - periodStart(b.c.period) ||
        a.c.family_id.localeCompare(b.c.family_id)
    );
    return candidates.slice(0, MAX_ALTERNATIVES).map(({ c, commercial }) => ({
      family_id: c.family_id,
      period: c.period,
      deliverable_up_to: commercial,
      viewable_up_to: this.viewable(c.estimate),
    }));
  }
}
