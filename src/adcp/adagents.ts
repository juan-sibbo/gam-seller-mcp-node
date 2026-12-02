// AdCP adagents.json: the manifest a publisher hosts at https://<publisher-domain>/.well-known/
// adagents.json to say which sales agents may sell its inventory. Modeled on the two oneOf
// variants of the official 3.2.12 schema (tests/fixtures/adcp-schemas/3.2.12/adagents.json):
// the authoritative document this node serves, and the pointer the publisher hosts to delegate
// to it. Public discovery metadata only: no buyer data, no pricing.

export const ADCP_VERSION = "3.2.12";
export const ADAGENTS_SCHEMA_URL = `https://adcontextprotocol.org/schemas/${ADCP_VERSION}/adagents.json`;
export const ADAGENTS_PATH = "/.well-known/adagents.json";

export const PROPERTY_TYPES = [
  "website",
  "mobile_app",
  "ctv_app",
  "desktop_app",
  "dooh",
  "podcast",
  "radio",
  "linear_tv",
  "streaming_audio",
  "ai_assistant",
] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

export const IDENTIFIER_TYPES = [
  "domain",
  "subdomain",
  "network_id",
  "ios_bundle",
  "android_package",
  "apple_app_store_id",
  "google_play_id",
  "roku_store_id",
  "fire_tv_asin",
  "samsung_app_id",
  "apple_tv_bundle",
  "bundle_id",
  "venue_id",
  "screen_id",
  "openooh_venue_type",
  "rss_url",
  "apple_podcast_id",
  "spotify_collection_id",
  "podcast_guid",
  "station_id",
  "facility_id",
] as const;
export type IdentifierType = (typeof IDENTIFIER_TYPES)[number];

// Shared by property_id and tags in the schema (core/property-id.json, core/property-tag.json).
export const ADCP_ID_PATTERN = /^[a-z0-9_]+$/;

export interface PropertyIdentifier {
  readonly type: IdentifierType;
  readonly value: string;
}

// core/property.json, with property_id required: the node authorizes itself by property_ids,
// so every property must be addressable.
export interface Property {
  readonly property_id: string;
  readonly property_type: PropertyType;
  readonly name: string;
  readonly identifiers: readonly PropertyIdentifier[];
  readonly tags?: readonly string[];
  // Where adagents.json is checked for this property; stamped by the builder so a foreign domain
  // that points at the node's public file cannot inherit the properties.
  readonly publisher_domain?: string;
}

export interface Contact {
  readonly name: string;
  readonly email: string;
}

// The operator's adcp.json, after validation.
export interface AdcpConfig {
  readonly agent_url: string;
  readonly publisher_domain: string;
  readonly authorized_for: string;
  readonly contact: Contact;
  readonly properties: readonly Property[];
}

export interface PropertyIdsAuthorization {
  readonly url: string;
  readonly authorized_for: string;
  readonly authorization_type: "property_ids";
  readonly property_ids: readonly string[];
}

export interface AuthoritativeAdagents {
  readonly $schema: typeof ADAGENTS_SCHEMA_URL;
  readonly contact: Contact;
  readonly properties: readonly Property[];
  readonly authorized_agents: readonly [PropertyIdsAuthorization];
  readonly last_updated: string;
}

export interface PointerAdagents {
  readonly $schema: typeof ADAGENTS_SCHEMA_URL;
  readonly authoritative_location: string;
  readonly last_updated: string;
}

export function buildAuthoritativeAdagents(config: AdcpConfig, lastUpdated: Date): AuthoritativeAdagents {
  return {
    $schema: ADAGENTS_SCHEMA_URL,
    contact: config.contact,
    properties: config.properties.map((p) => ({ ...p, publisher_domain: config.publisher_domain })),
    authorized_agents: [
      {
        url: config.agent_url,
        authorized_for: config.authorized_for,
        authorization_type: "property_ids",
        property_ids: config.properties.map((p) => p.property_id),
      },
    ],
    last_updated: lastUpdated.toISOString(),
  };
}

// The node serves the authoritative document on the agent's own origin, so the pointer is derived
// from agent_url (which carries the MCP path, e.g. https://seller.example.com/mcp).
export function authoritativeLocation(config: AdcpConfig): string {
  return new URL(ADAGENTS_PATH, config.agent_url).href;
}

export function buildPointerAdagents(config: AdcpConfig, lastUpdated: Date): PointerAdagents {
  return {
    $schema: ADAGENTS_SCHEMA_URL,
    authoritative_location: authoritativeLocation(config),
    last_updated: lastUpdated.toISOString(),
  };
}
