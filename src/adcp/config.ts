import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { z } from "zod";
import { operatorConfigDir } from "../config/resolve.js";
import { MCP_PATH } from "../http.js";
import { ADCP_ID_PATTERN, IDENTIFIER_TYPES, PROPERTY_TYPES, type AdcpConfig } from "./adagents.js";

export const ADCP_CONFIG_FILE = "adcp.json";

const PLACEHOLDER_MARKER = "[[";

const adcpId = z.string().regex(ADCP_ID_PATTERN, "must match ^[a-z0-9_]+$");

// agent_url is the string buyers match against authorized_agents[].url, so it must be exactly the
// URL the node answers MCP at: https, the MCP path, nothing else.
const agentUrl = z.string().superRefine((value, ctx) => {
  if (!URL.canParse(value)) return void ctx.addIssue({ code: "custom", message: "must be an https:// URL" });
  const url = new URL(value);
  const problem =
    url.protocol !== "https:"
      ? "must be an https:// URL"
      : url.username || url.password
        ? "must not carry credentials"
        : url.search
          ? "must not carry a query string"
          : url.hash
            ? "must not carry a fragment"
            : url.pathname !== MCP_PATH
              ? `path must be exactly ${MCP_PATH} (the URL the node answers MCP at), got ${url.pathname}`
              : undefined;
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

const HOSTNAME_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const bareHostname = z.string().regex(HOSTNAME_PATTERN, "must be a bare lowercase hostname (no scheme, port, or path)");

const identifierSchema = z
  .strictObject({ type: z.enum(IDENTIFIER_TYPES), value: z.string().min(1) })
  .superRefine((identifier, ctx) => {
    if (identifier.type === "domain" && !HOSTNAME_PATTERN.test(identifier.value)) {
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message: "domain identifiers must be a bare lowercase hostname (no scheme, port, or path)",
      });
    }
  });

const propertySchema = z.strictObject({
  property_id: adcpId,
  property_type: z.enum(PROPERTY_TYPES),
  name: z.string().min(1),
  identifiers: z
    .array(identifierSchema)
    .min(1, "needs at least one identifier"),
  tags: z
    .array(adcpId)
    .refine((tags) => new Set(tags).size === tags.length, "must not repeat a tag")
    .optional(),
});

const adcpConfigSchema = z.strictObject({
  _comment: z.string().optional(),
  agent_url: agentUrl,
  publisher_domain: bareHostname,
  authorized_for: z.string().min(1),
  contact: z.strictObject({
    name: z.string().min(1).max(255),
    email: z.email().max(255),
  }),
  properties: z
    .array(propertySchema)
    .min(1, "needs at least one property")
    .refine(
      (properties) => new Set(properties.map((p) => p.property_id)).size === properties.length,
      "every property_id must be unique"
    ),
});

function placeholderPaths(value: unknown, path: string): string[] {
  if (typeof value === "string") return value.includes(PLACEHOLDER_MARKER) ? [path] : [];
  if (Array.isArray(value)) return value.flatMap((item, i) => placeholderPaths(item, `${path}[${i}]`));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => placeholderPaths(item, path ? `${path}.${key}` : key));
  }
  return [];
}

export function parseAdcpConfig(raw: unknown): AdcpConfig {
  const placeholders = placeholderPaths(raw, "");
  if (placeholders.length > 0) {
    throw new Error(`[adcp] ${ADCP_CONFIG_FILE} still has "${PLACEHOLDER_MARKER}" placeholders at: ${placeholders.join(", ")}`);
  }
  const parsed = adcpConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    throw new Error(`[adcp] ${ADCP_CONFIG_FILE} is invalid: ${issues.join("; ")}`);
  }
  const { _comment, ...config } = parsed.data;
  return config;
}

export interface LoadedAdcpConfig {
  readonly config: AdcpConfig;
  // The file's mtime: adagents.json last_updated must change only when the authorization does.
  readonly updatedAt: Date;
}

// Opt-in loader: reads only the operator config dir (no bundled-example fallback), so the bundled
// demo never publishes an authorization. Absent file means the feature is off; a present but
// unreadable or invalid file throws (fail-closed).
export function loadAdcpConfigFromFile(configDir: string = operatorConfigDir()): LoadedAdcpConfig | undefined {
  const path = join(configDir, ADCP_CONFIG_FILE);
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf-8");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`[adcp] ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { config: parseAdcpConfig(raw), updatedAt: statSync(path).mtime };
}
