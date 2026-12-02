import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { startHttpServer } from "../src/http.js";
import { generateDevKeyPair } from "../src/identity/jwk.js";
import { WellKnownService, WELL_KNOWN_CACHE_TTL_SECONDS } from "../src/discovery/well-known.js";
import { TEST_DEPLOYMENT_CONFIG } from "../src/config/deployment.js";
import { ADAGENTS_PATH, buildAuthoritativeAdagents, type AuthoritativeAdagents } from "../src/adcp/adagents.js";
import { adagentsValidator, TEST_ADCP_CONFIG } from "./helpers/adcp-schema.js";

const servers: Server[] = [];

async function serve(adagents?: AuthoritativeAdagents): Promise<string> {
  const { privateKey, publicKey } = await generateDevKeyPair();
  const server = await startHttpServer(
    {
      makeServer: () => {
        throw new Error("the adagents route must not open an MCP session");
      },
      wellKnown: new WellKnownService(privateKey, publicKey, TEST_DEPLOYMENT_CONFIG),
      adagents,
    },
    { host: "127.0.0.1", port: 0 }
  );
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let withoutConfig: string;
let withConfig: string;

beforeAll(async () => {
  withoutConfig = await serve();
  withConfig = await serve(buildAuthoritativeAdagents(TEST_ADCP_CONFIG, new Date("2026-12-01T10:00:00Z")));
});

afterAll(() => {
  servers.forEach((server) => server.close());
});

describe("GET /.well-known/adagents.json", () => {
  it("without adcp.json answers exactly like an unknown path", async () => {
    const route = await fetch(withoutConfig + ADAGENTS_PATH);
    const unknown = await fetch(withoutConfig + "/.well-known/no-such-file.json");
    expect(route.status).toBe(404);
    expect(await route.text()).toBe("");
    expect(unknown.status).toBe(404);
    expect([...route.headers.keys()].sort()).toEqual([...unknown.headers.keys()].sort());
  });

  it("with adcp.json serves a public document valid against the official schema", async () => {
    const res = await fetch(withConfig + ADAGENTS_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe(`public, max-age=${WELL_KNOWN_CACHE_TTL_SECONDS}`);
    const result = adagentsValidator()(await res.json());
    expect(result.errors).toBe("No errors");
    expect(result.valid).toBe(true);
  });
});
