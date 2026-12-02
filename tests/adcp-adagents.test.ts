import { describe, it, expect } from "vitest";
import {
  ADAGENTS_SCHEMA_URL,
  buildAuthoritativeAdagents,
  buildPointerAdagents,
} from "../src/adcp/adagents.js";
import { adagentsValidator, TEST_ADCP_CONFIG } from "./helpers/adcp-schema.js";

const validate = adagentsValidator();
const updated = new Date("2026-12-01T10:00:00.000Z");

describe("adagents.json against the official AdCP 3.2.12 schema", () => {
  it("the authoritative document validates", () => {
    const result = validate(buildAuthoritativeAdagents(TEST_ADCP_CONFIG, updated));
    expect(result.errors).toBe("No errors");
    expect(result.valid).toBe(true);
  });

  it("the pointer document validates", () => {
    const result = validate(buildPointerAdagents(TEST_ADCP_CONFIG, updated));
    expect(result.errors).toBe("No errors");
    expect(result.valid).toBe(true);
  });

  it("rejects an authorized_agents entry without authorization_type (the 3.1 spike shape)", () => {
    const doc = buildAuthoritativeAdagents(TEST_ADCP_CONFIG, updated);
    const { authorization_type: _dropped, ...legacyEntry } = doc.authorized_agents[0];
    expect(validate({ ...doc, authorized_agents: [legacyEntry] }).valid).toBe(false);
  });

  it("rejects a pointer to a non-https location", () => {
    const pointer = buildPointerAdagents(TEST_ADCP_CONFIG, updated);
    expect(validate({ ...pointer, authoritative_location: "http://seller.example.com/.well-known/adagents.json" }).valid).toBe(false);
  });
});

describe("adagents.json content", () => {
  it("authorizes this node for every configured property by id", () => {
    const doc = buildAuthoritativeAdagents(TEST_ADCP_CONFIG, updated);
    expect(doc.$schema).toBe(ADAGENTS_SCHEMA_URL);
    expect(doc.authorized_agents).toEqual([
      {
        url: "https://seller.example.com/mcp",
        authorized_for: TEST_ADCP_CONFIG.authorized_for,
        authorization_type: "property_ids",
        property_ids: ["example_web", "example_ios"],
      },
    ]);
    expect(doc.last_updated).toBe("2026-12-01T10:00:00.000Z");
  });

  it("points the publisher at the node's well-known route on the agent's origin", () => {
    expect(buildPointerAdagents(TEST_ADCP_CONFIG, updated).authoritative_location).toBe(
      "https://seller.example.com/.well-known/adagents.json"
    );
  });
});

describe("publisher_domain binding", () => {
  it("stamps publisher_domain on every property of the authoritative document", () => {
    const doc = buildAuthoritativeAdagents(TEST_ADCP_CONFIG, new Date());
    expect(doc.properties.map((p) => p.publisher_domain)).toEqual(["example.com", "example.com"]);
  });
});
