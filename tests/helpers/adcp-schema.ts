import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { ADCP_VERSION, ADAGENTS_SCHEMA_URL, type AdcpConfig } from "../../src/adcp/adagents.js";

const schemaDir = join(fileURLToPath(import.meta.url), "../../fixtures/adcp-schemas", ADCP_VERSION);

function schemaFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? schemaFiles(full) : [full];
  });
}

// strict:false because the official schemas carry vendor keywords (x-entity) and an OpenAPI-style
// discriminator that ajv's strict mode rejects; neither changes what validates.
export function adagentsValidator(): (doc: unknown) => { valid: boolean; errors: string } {
  const ajv = new Ajv({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const file of schemaFiles(schemaDir)) {
    ajv.addSchema(JSON.parse(readFileSync(file, "utf-8")));
  }
  const validate = ajv.getSchema(ADAGENTS_SCHEMA_URL);
  if (!validate) throw new Error(`official schema ${ADAGENTS_SCHEMA_URL} not found in ${schemaDir}`);
  return (doc) => {
    const valid = validate(doc) as boolean;
    return { valid, errors: ajv.errorsText(validate.errors) };
  };
}

export const TEST_ADCP_CONFIG: AdcpConfig = {
  agent_url: "https://seller.example.com/mcp",
  publisher_domain: "example.com",
  authorized_for: "Guaranteed and non-guaranteed display and video on example.com properties",
  contact: { name: "Example Ad Ops", email: "adops@example.com" },
  properties: [
    {
      property_id: "example_web",
      property_type: "website",
      name: "Example News",
      identifiers: [{ type: "domain", value: "example.com" }],
      tags: ["news"],
    },
    {
      property_id: "example_ios",
      property_type: "mobile_app",
      name: "Example News iOS",
      identifiers: [{ type: "ios_bundle", value: "com.example.news" }],
    },
  ],
};
