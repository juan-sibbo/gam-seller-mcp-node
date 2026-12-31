import { describe, it, expect } from "vitest";
import { randomUUID } from "crypto";
import { BUYER as A, responseText as text, setupFamilyServer } from "./support/family-server.js";
import { generateDevKeyPair } from "../src/identity/jwk.js";
import { TokenIssuer } from "../src/identity/issuer.js";
import { TokenValidator } from "../src/identity/validator.js";
import { BUYER_AUD, BUYER_ISS } from "../src/identity/types.js";
import { createMemoryDenylist } from "../src/identity/denylist.js";
import { EntitlementStore } from "../src/policy/entitlements.js";
import { AllowedSurface } from "../src/policy/types.js";

// Two competing buyers share one node. TEST_CATALOG_CONFIG grants video-pre-roll only to A,
// branded-content only to B and display-ros to both: a per-buyer mirror must hold in every
// direction, with the same client_request_id reused by each buyer without cross-buyer leakage.
const B = "pilot-buyer-001";
const PERIOD = "2027-01";
const NONEXISTENT_FAMILY = "no-such-family";

const FAMILY_TOOLS = ["get_forecast", "check_availability", "create_intent"] as const;
type FamilyTool = (typeof FAMILY_TOOLS)[number];

const FAMILIES = [
  { family_id: "video-pre-roll", price_ref: 18, owner: A },
  { family_id: "branded-content", price_ref: 45, owner: B },
  { family_id: "display-ros", price_ref: 4.5, owner: null },
] as const;

function toolArgs(tool: FamilyTool, family_id: string, price_ref: number) {
  if (tool === "create_intent") return { family_id, period: PERIOD, price_ref };
  if (tool === "check_availability") return { family_id, period: PERIOD, impressions: 1_000 };
  return { family_id, period: PERIOD };
}

type CallResult = Awaited<ReturnType<Awaited<ReturnType<typeof setupFamilyServer>>["call"]>>;

// Compare the full error object a buyer sees, ignoring only the per-request request_id.
function withoutRequestId(res: CallResult) {
  const { request_id, ...envelope } = JSON.parse(text(res)) as Record<string, unknown>;
  expect(request_id).toBeTruthy();
  return { isError: Boolean(res.isError), envelope };
}

async function setupCompetingBuyers() {
  const keyPair = await generateDevKeyPair();
  const issuer = new TokenIssuer(keyPair.privateKey);
  const validator = new TokenValidator(keyPair.publicKey, createMemoryDenylist(), BUYER_ISS, BUYER_AUD);
  const store = new EntitlementStore({
    entitlements: [A, B].map((buyer_id) => ({
      buyer_id,
      surfaces: [AllowedSurface.PRODUCT_DISCOVERY, AllowedSurface.FORECAST, AllowedSurface.INTENT],
      scopes: ["gam.readonly"],
      phase: "phase-1-readonly" as const,
    })),
  });
  const fixture = await setupFamilyServer(undefined, { issuer, validator, store });
  return {
    ...fixture,
    a: (await issuer.issue(A, BUYER_AUD)).token,
    b: (await issuer.issue(B, BUYER_AUD)).token,
  };
}

describe("family mirror between two competing buyers", () => {
  it("serves each buyer only its own families on all three tools with shared client_request_ids", async () => {
    const { a, b, client, call } = await setupCompetingBuyers();
    try {
      let calls = 0;
      for (const { family_id, price_ref, owner } of FAMILIES) {
        for (const [buyer_id, token] of [
          [A, a],
          [B, b],
        ] as const) {
          for (const tool of FAMILY_TOOLS) {
            const res = await call(tool, {
              token,
              client_request_id: `${tool}-${family_id}`,
              ...toolArgs(tool, family_id, price_ref),
            });
            expect(Boolean(res.isError), `${tool} ${family_id}`).toBe(Boolean(owner && owner !== buyer_id));
            calls++;
          }
        }
      }
      expect(calls).toBe(18);
    } finally {
      await client.close();
    }
  });

  it("answers a foreign family exactly like a nonexistent family on all three tools", async () => {
    const { a, b, client, call } = await setupCompetingBuyers();
    try {
      for (const [token, foreign] of [
        [a, FAMILIES[1]],
        [b, FAMILIES[0]],
      ] as const) {
        for (const tool of FAMILY_TOOLS) {
          const foreignRes = await call(tool, {
            token,
            ...toolArgs(tool, foreign.family_id, foreign.price_ref),
          });
          const missingRes = await call(tool, {
            token,
            ...toolArgs(tool, NONEXISTENT_FAMILY, foreign.price_ref),
          });
          expect(withoutRequestId(foreignRes)).toEqual(withoutRequestId(missingRes));
        }
      }
    } finally {
      await client.close();
    }
  });

  it("stores only each buyer's own families after the full matrix", async () => {
    const { a, b, client, call, intentStore } = await setupCompetingBuyers();
    try {
      for (const { family_id, price_ref } of FAMILIES) {
        for (const token of [a, b]) {
          for (const tool of FAMILY_TOOLS) {
            await call(tool, {
              token,
              client_request_id: `${tool}-${family_id}`,
              ...toolArgs(tool, family_id, price_ref),
            });
          }
        }
      }
      expect(intentStore.byBuyer(A).map((i) => i.family_id).sort()).toEqual(["display-ros", "video-pre-roll"]);
      expect(intentStore.byBuyer(B).map((i) => i.family_id).sort()).toEqual(["branded-content", "display-ros"]);
    } finally {
      await client.close();
    }
  });

  it("refuses a cross-buyer revoke exactly like an unknown intent and leaves the intent active", async () => {
    const { a, b, client, call, intentStore } = await setupCompetingBuyers();
    try {
      const created = await call("create_intent", {
        token: a,
        client_request_id: "create-a",
        family_id: "display-ros",
        period: PERIOD,
        price_ref: 4.5,
      });
      expect(created.isError).toBeFalsy();
      const { intent_id } = JSON.parse(text(created)) as { intent_id: string };

      const foreignRevoke = await call("revoke_intent", { token: b, intent_id });
      const unknownRevoke = await call("revoke_intent", { token: b, intent_id: randomUUID() });
      expect(foreignRevoke.isError).toBe(true);
      expect(withoutRequestId(foreignRevoke)).toEqual(withoutRequestId(unknownRevoke));

      expect(intentStore.byBuyer(A)).toHaveLength(1);
      expect(intentStore.get(intent_id, A)?.status).toBe("active");

      const ownRevoke = await call("revoke_intent", { token: a, intent_id });
      expect(ownRevoke.isError).toBeFalsy();
      expect(intentStore.byBuyer(A)).toHaveLength(0);
    } finally {
      await client.close();
    }
  });

  it("an ambiguous INVALID_REQUEST does not reveal whether an intent was stored", async () => {
    const { a, client, call, intentStore } = await setupCompetingBuyers();
    try {
      const invalidResults: ReturnType<typeof withoutRequestId>[] = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await call("create_intent", {
          token: a,
          client_request_id: "retry-invalid",
          family_id: "display-ros",
          period: PERIOD,
          price_ref: 99,
        });
        expect(res.isError).toBe(true);
        expect((JSON.parse(text(res)) as { code: string }).code).toBe("INVALID_REQUEST");
        invalidResults.push(withoutRequestId(res));
      }
      expect(invalidResults[0]).toEqual(invalidResults[1]);
      expect(intentStore.byBuyer(A)).toHaveLength(0);

      const created = await call("create_intent", {
        token: a,
        client_request_id: "commit-once",
        family_id: "display-ros",
        period: PERIOD,
        price_ref: 4.5,
      });
      expect(created.isError).toBeFalsy();

      const replay = await call("create_intent", {
        token: a,
        client_request_id: "commit-once",
        family_id: "display-ros",
        period: PERIOD,
        price_ref: 4.5,
      });
      expect(replay.isError).toBe(true);
      expect((JSON.parse(text(replay)) as { code: string }).code).toBe("INVALID_REQUEST");
      expect(intentStore.byBuyer(A)).toHaveLength(1);

      // The replay and the stale-price refusal share one buyer-invisible envelope.
      expect(withoutRequestId(replay)).toEqual(invalidResults[0]);
    } finally {
      await client.close();
    }
  });
});
