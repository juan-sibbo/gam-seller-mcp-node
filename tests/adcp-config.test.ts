import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";
import { ADCP_CONFIG_FILE, loadAdcpConfigFromFile, parseAdcpConfig } from "../src/adcp/config.js";
import { buildAuthoritativeAdagents } from "../src/adcp/adagents.js";
import { adagentsValidator, TEST_ADCP_CONFIG } from "./helpers/adcp-schema.js";

const validate = adagentsValidator();

const tempDirs: string[] = [];

function configDirWith(content: string | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), "adcp-config-"));
  tempDirs.push(dir);
  if (content !== undefined) writeFileSync(join(dir, ADCP_CONFIG_FILE), content);
  return dir;
}

afterEach(() => {
  tempDirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const [webProperty] = TEST_ADCP_CONFIG.properties;

describe("adcp.json loader", () => {
  it("is off when the operator config dir has no adcp.json", () => {
    expect(loadAdcpConfigFromFile(configDirWith(undefined))).toBeUndefined();
  });

  it("loads a valid file", () => {
    const loaded = loadAdcpConfigFromFile(configDirWith(JSON.stringify(TEST_ADCP_CONFIG)));
    expect(loaded?.config).toEqual(TEST_ADCP_CONFIG);
    expect(loaded?.updatedAt).toBeInstanceOf(Date);
  });

  it("fails closed on malformed JSON", () => {
    expect(() => loadAdcpConfigFromFile(configDirWith("{ not json"))).toThrow(/not valid JSON/);
  });
});

describe("bundled adcp.sample.json", () => {
  const exampleDir = join(fileURLToPath(import.meta.url), "../../config/examples/pilot-publisher");
  const sample = readFileSync(join(exampleDir, "adcp.sample.json"), "utf-8");

  it("never switches the demo on: the example dir has no adcp.json", () => {
    expect(loadAdcpConfigFromFile(exampleDir)).toBeUndefined();
  });

  it("fails closed when copied without filling the placeholders", () => {
    expect(() => parseAdcpConfig(JSON.parse(sample))).toThrow(/placeholders at: agent_url/);
  });

  it("yields a schema-valid adagents.json once the placeholders are filled", () => {
    const config = parseAdcpConfig(JSON.parse(sample.replace(/\[\[[^\]]*\]\]/g, "example.com")));
    expect(validate(buildAuthoritativeAdagents(config, new Date())).valid).toBe(true);
  });
});

describe("adcp.json validation", () => {
  const rejects: Array<[string, unknown, RegExp]> = [
    ["a non-https agent_url", { ...TEST_ADCP_CONFIG, agent_url: "http://seller.example.com/mcp" }, /agent_url: must be an https/],
    ["an agent_url with a trailing slash", { ...TEST_ADCP_CONFIG, agent_url: "https://seller.example.com/mcp/" }, /agent_url: path must be exactly \/mcp/],
    ["an agent_url at the root", { ...TEST_ADCP_CONFIG, agent_url: "https://seller.example.com/" }, /agent_url: path must be exactly \/mcp/],
    ["an agent_url with credentials", { ...TEST_ADCP_CONFIG, agent_url: "https://u:p@seller.example.com/mcp" }, /agent_url: must not carry credentials/],
    ["an agent_url with a query", { ...TEST_ADCP_CONFIG, agent_url: "https://seller.example.com/mcp?x=1" }, /agent_url: must not carry a query string/],
    ["an agent_url with a fragment", { ...TEST_ADCP_CONFIG, agent_url: "https://seller.example.com/mcp#f" }, /agent_url: must not carry a fragment/],
    ["a missing publisher_domain", { ...TEST_ADCP_CONFIG, publisher_domain: undefined }, /publisher_domain/],
    ["a publisher_domain with a scheme", { ...TEST_ADCP_CONFIG, publisher_domain: "https://example.com" }, /publisher_domain: must be a bare lowercase hostname/],
    ["a publisher_domain with a port", { ...TEST_ADCP_CONFIG, publisher_domain: "example.com:8443" }, /publisher_domain: must be a bare lowercase hostname/],
    ["a publisher_domain with a path", { ...TEST_ADCP_CONFIG, publisher_domain: "example.com/news" }, /publisher_domain: must be a bare lowercase hostname/],
    ["an uppercase publisher_domain", { ...TEST_ADCP_CONFIG, publisher_domain: "Example.com" }, /publisher_domain: must be a bare lowercase hostname/],
    ...[
      ["a scheme", "https://example.com"],
      ["a path", "example.com/news"],
      ["uppercase", "Example.com"],
    ].map(([label, value]): [string, unknown, RegExp] => [
      `a domain identifier with ${label}`,
      { ...TEST_ADCP_CONFIG, properties: [{ ...webProperty, identifiers: [{ type: "domain", value }] }] },
      /properties\.0\.identifiers\.0\.value: domain identifiers must be a bare lowercase hostname/,
    ]),
    ["no properties", { ...TEST_ADCP_CONFIG, properties: [] }, /properties: needs at least one property/],
    [
      "a duplicate property_id",
      { ...TEST_ADCP_CONFIG, properties: [webProperty, webProperty] },
      /every property_id must be unique/,
    ],
    [
      "a property without property_id",
      { ...TEST_ADCP_CONFIG, properties: [{ ...webProperty, property_id: undefined }] },
      /properties\.0\.property_id/,
    ],
    [
      "a property_id outside the schema pattern",
      { ...TEST_ADCP_CONFIG, properties: [{ ...webProperty, property_id: "Example-Web" }] },
      /properties\.0\.property_id: must match/,
    ],
    [
      "an unfilled placeholder",
      { ...TEST_ADCP_CONFIG, contact: { name: "[[PUBLISHER]] Ad Ops", email: "adops@example.com" } },
      /placeholders at: contact\.name/,
    ],
    ["an invalid contact email", { ...TEST_ADCP_CONFIG, contact: { name: "Ops", email: "nope" } }, /contact\.email/],
    ["an unknown key (typo)", { ...TEST_ADCP_CONFIG, authorised_for: "x" }, /authorised_for/],
  ];

  it.each(rejects)("rejects %s", (_label, raw, message) => {
    expect(() => parseAdcpConfig(raw)).toThrow(message);
  });
});
