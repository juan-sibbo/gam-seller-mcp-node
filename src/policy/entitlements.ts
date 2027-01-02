import { readFileSync } from "fs";
import { resolveConfigPath } from "../config/resolve.js";
import type { Entitlement } from "./types.js";
import { AllowedSurface } from "./types.js";
import {
  loadDsrState,
  saveDsrState,
  hashBuyerId,
  suppressedHashes,
  DSR_STATE_SCHEMA_VERSION,
  type DsrState,
} from "./dsr-state.js";

// Entitlements loaded from config — one entry per buyer_id.
// Production: replace with signed config file or DB read gated by policy.
// Dev: explicit list here; absence = DENY by engine (Default-Deny, KANON P5).
//
// ONBOARDING RULE — SIGNED A1 (s6-consent-hardening-acts-2026-07-05.md):
// buyer_id MUST identify an organization or automated system, never a natural person.
// Contact persons associated with a buyer_id are stored separately (onboarding record),
// minimized to professional contact data (Art. 19 LOPDGDD), and are never written to
// the audit ledger, JWTs, or any buyer-facing response. Under this rule buyer_id is
// outside GDPR scope (Recital 14) — see gdpr-analysis §Q1.
export interface EntitlementsConfig {
  entitlements: Entitlement[];
}

export interface BuyerDsrStatus {
  in_config: boolean;
  restricted: boolean;
  erased: boolean;
}

export class EntitlementStore {
  private readonly index: Map<string, Entitlement>;
  // Art. 18 GDPR restriction: raw buyer_ids whose access is suspended. Kept separate from the
  // config-derived index — a restriction is a data subject's right, independent of whether the
  // operator config currently grants the buyer (and must survive config changes / DSR commands
  // on other buyers). get() returns undefined for restricted ids (Policy Engine DENY).
  private restricted: Set<string>;
  // Art. 17 GDPR erasure: buyer_ids removed by a data-subject request. Tracked so the
  // erasure is durable across restarts and survives a later config re-grant.
  private erased: Set<string>;
  // When set, DSR overrides (restrict/reinstate/erase) are persisted to this overlay file
  // and re-applied on construction. Null = pure in-memory store (unchanged legacy behavior).
  private readonly persistPath: string | null;

  constructor(config: EntitlementsConfig, persistPath: string | null = null) {
    this.index = new Map(config.entitlements.map((e) => [e.buyer_id, e]));
    this.restricted = new Set();
    this.erased = new Set();
    this.persistPath = persistPath;
    if (persistPath) {
      const migrated = this.applyOverlay(loadDsrState(persistPath));
      // A legacy overlay stored raw buyer_ids in `suppressed`; applyOverlay hashed them into
      // `erased`. Re-persist once so the raw ids are replaced on disk by their hashes (#83).
      if (migrated) this.persist(this.restricted, this.erased);
    }
  }

  // Re-apply persisted DSR overrides on top of the config-derived index. Erasure takes precedence
  // over restriction. `erased` holds HASHES (#83); a v1 overlay stores hashes, a legacy overlay
  // stores raw ids that are hashed here on load. Restrictions are loaded independently of the
  // config: an id is kept in `restricted` even if the config does not currently grant it, so a
  // migration or a DSR command on another buyer can never silently drop it. The index is never
  // mutated here. Returns true if a legacy overlay was migrated.
  private applyOverlay(state: DsrState): boolean {
    const legacy = state.schema_version !== DSR_STATE_SCHEMA_VERSION;
    for (const hash of suppressedHashes(state)) {
      this.erased.add(hash);
    }
    // `restricted` is always the raw buyer_id (a reversible Art. 18 restriction). Keep every
    // non-erased id regardless of config membership; erasure takes precedence over restriction.
    for (const buyer_id of state.restricted) {
      if (this.erased.has(hashBuyerId(buyer_id))) continue;
      this.restricted.add(buyer_id);
    }
    return legacy && state.suppressed.length > 0;
  }

  // Write the current DSR override set to the overlay file. No-op for in-memory stores.
  private persist(restricted: Set<string>, erased: Set<string>): void {
    if (!this.persistPath) return;
    saveDsrState(this.persistPath, {
      schema_version: DSR_STATE_SCHEMA_VERSION,
      suppressed: [...erased], // hashes (#83)
      restricted: [...restricted], // raw (reversible Art. 18)
    });
  }

  get(buyer_id: string): Entitlement | undefined {
    // An erased buyer must never be served, even if a later config re-grant put them back in the
    // index — `erased` (hashed) is the authoritative "must never be served" set (#83). A
    // restricted buyer is denied too, whether or not the config grants it.
    if (this.erased.has(hashBuyerId(buyer_id))) return undefined;
    if (this.restricted.has(buyer_id)) return undefined;
    return this.index.get(buyer_id);
  }

  has(buyer_id: string): boolean {
    return this.get(buyer_id) !== undefined;
  }

  // DSR restriction (Art. 18): stop processing without deleting the record or mutating the
  // config-derived index. Suppressed, already-restricted or unconfigured buyers are a no-op.
  suspend(buyer_id: string): boolean {
    if (this.erased.has(hashBuyerId(buyer_id))) return false;
    if (this.restricted.has(buyer_id)) return false;
    if (!this.index.has(buyer_id)) return false;
    const restricted = new Set(this.restricted);
    restricted.add(buyer_id);
    this.persist(restricted, this.erased);
    this.restricted = restricted;
    return true;
  }

  // Lift an Art. 18 restriction. Never creates a grant: an unconfigured buyer stays undefined.
  reinstate(buyer_id: string): boolean {
    if (!this.restricted.has(buyer_id)) return false;
    const restricted = new Set(this.restricted);
    restricted.delete(buyer_id);
    this.persist(restricted, this.erased);
    this.restricted = restricted;
    return true;
  }

  isSuspended(buyer_id: string): boolean {
    return this.restricted.has(buyer_id);
  }

  isErased(buyer_id: string): boolean {
    return this.erased.has(hashBuyerId(buyer_id));
  }

  status(buyer_id: string): BuyerDsrStatus {
    const erased = this.isErased(buyer_id);
    return {
      in_config: !erased && this.index.has(buyer_id),
      restricted: !erased && this.restricted.has(buyer_id),
      erased,
    };
  }

  // DSR erasure (Art. 17): remove the record entirely (active or restricted) and record the
  // erasure durably, so it persists across restarts and is not undone by a later config re-grant.
  remove(buyer_id: string): boolean {
    const restricted = new Set(this.restricted);
    restricted.delete(buyer_id);
    const erased = new Set(this.erased);
    erased.add(hashBuyerId(buyer_id)); // store the hash, never the raw id (#83)
    const removed = this.index.has(buyer_id);
    // Persist before mutating either the index or the override sets, so a failed save leaves
    // memory exactly as it was and the operation can be retried.
    this.persist(restricted, erased);
    this.index.delete(buyer_id);
    this.restricted = restricted;
    this.erased = erased;
    return removed;
  }
}

// Default dev config — no buyer has any entitlement by default.
// Add entries here (or via config file) to grant access during testing.
export const DEFAULT_ENTITLEMENTS_CONFIG: EntitlementsConfig = {
  entitlements: [],
};

const VALID_SURFACES: ReadonlySet<string> = new Set(Object.values(AllowedSurface));

// Fail-closed validation: a node with an invalid entitlements config must not start
// (same criterion as config/deployment.ts) — silently ignoring a malformed entry would
// mean serving with a different access set than whoever wrote the file intended.
// An explicitly empty `entitlements: []` is a valid deployment state (Default-Deny already
// covers it), not an error.
export function validateEntitlementsConfig(raw: unknown): EntitlementsConfig {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("entitlements config: not an object");
  }
  const entitlements = (raw as Record<string, unknown>)["entitlements"];
  if (!Array.isArray(entitlements)) {
    throw new Error("entitlements config: entitlements must be an array");
  }

  return {
    entitlements: entitlements.map((entry, i) => {
      if (typeof entry !== "object" || entry === null) {
        throw new Error(`entitlements config: entitlements[${i}] is not an object`);
      }
      const e = entry as Record<string, unknown>;

      const buyerId = e["buyer_id"];
      if (typeof buyerId !== "string" || buyerId.trim() === "") {
        throw new Error(`entitlements config: entitlements[${i}].buyer_id must be a non-empty string`);
      }

      const surfaces = e["surfaces"];
      if (!Array.isArray(surfaces) || !surfaces.every((s) => typeof s === "string" && VALID_SURFACES.has(s))) {
        throw new Error(
          `entitlements config: entitlements[${i}].surfaces must only contain ${[...VALID_SURFACES].join(", ")}`
        );
      }

      const scopes = e["scopes"];
      if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((s) => typeof s === "string")) {
        throw new Error(`entitlements config: entitlements[${i}].scopes must be a non-empty string array`);
      }

      const phase = e["phase"];
      if (typeof phase !== "string" || phase.trim() === "") {
        throw new Error(`entitlements config: entitlements[${i}].phase must be a non-empty string`);
      }

      return { buyer_id: buyerId, surfaces: surfaces as AllowedSurface[], scopes, phase };
    }),
  };
}

export function loadEntitlementsFromFile(configPath?: string): EntitlementsConfig {
  const path = configPath ?? resolveConfigPath("entitlements.json");
  const raw = readFileSync(path, "utf-8");
  return validateEntitlementsConfig(JSON.parse(raw));
}

// Test fixture: a buyer with minimal allowed surfaces for S1 tests.
export const TEST_ENTITLEMENTS_CONFIG: EntitlementsConfig = {
  entitlements: [
    {
      buyer_id: "test-buyer-001",
      surfaces: [AllowedSurface.DISCOVERY, AllowedSurface.WELL_KNOWN],
      scopes: ["gam.readonly"],
      phase: "phase-1-readonly",
    },
  ],
};

// Test fixture: a buyer with PRODUCT_DISCOVERY surface for S4 catalog tests.
export const TEST_ENTITLEMENTS_WITH_PRODUCTS_CONFIG: EntitlementsConfig = {
  entitlements: [
    {
      buyer_id: "test-buyer-001",
      surfaces: [AllowedSurface.DISCOVERY, AllowedSurface.WELL_KNOWN, AllowedSurface.PRODUCT_DISCOVERY],
      scopes: ["gam.readonly"],
      phase: "phase-1-readonly",
    },
  ],
};

// Test fixture: v0.5 Bloque B — buyers entitled to the INTENT commitment surface.
// Two buyers so cross-buyer isolation (a buyer can't revoke another's intent) is testable.
export const TEST_ENTITLEMENTS_INTENT_CONFIG: EntitlementsConfig = {
  entitlements: [
    {
      buyer_id: "test-buyer-001",
      surfaces: [
        AllowedSurface.DISCOVERY,
        AllowedSurface.WELL_KNOWN,
        AllowedSurface.PRODUCT_DISCOVERY,
        AllowedSurface.INTENT,
      ],
      scopes: ["gam.readonly"],
      phase: "phase-1-readonly",
    },
    {
      buyer_id: "pilot-buyer-001",
      surfaces: [
        AllowedSurface.DISCOVERY,
        AllowedSurface.WELL_KNOWN,
        AllowedSurface.PRODUCT_DISCOVERY,
        AllowedSurface.INTENT,
      ],
      scopes: ["gam.readonly"],
      phase: "phase-1-readonly",
    },
  ],
};

// Test fixture: full S5 demo entitlements including FORECAST surface.
export const TEST_ENTITLEMENTS_DEMO_CONFIG: EntitlementsConfig = {
  entitlements: [
    {
      buyer_id: "test-buyer-001",
      surfaces: [
        AllowedSurface.DISCOVERY,
        AllowedSurface.WELL_KNOWN,
        AllowedSurface.PRODUCT_DISCOVERY,
        AllowedSurface.FORECAST,
      ],
      scopes: ["gam.readonly"],
      phase: "phase-1-readonly",
    },
    {
      buyer_id: "pilot-buyer-001",
      surfaces: [
        AllowedSurface.DISCOVERY,
        AllowedSurface.WELL_KNOWN,
        AllowedSurface.PRODUCT_DISCOVERY,
        AllowedSurface.FORECAST,
      ],
      scopes: ["gam.readonly"],
      phase: "phase-1-readonly",
    },
  ],
};
