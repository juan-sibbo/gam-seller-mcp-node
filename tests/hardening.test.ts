import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, statSync, writeFileSync, chmodSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { request } from "http";
import { generateKeyPairSync } from "crypto";
import { loadOrCreateKeyPair } from "../src/identity/keystore.js";
import { PseudonymService } from "../src/audit/pseudonym.js";
import { GamSoapClient } from "../src/gam/soap.js";
import { ServiceAccountTokenProvider, type FetchLike } from "../src/gam/auth.js";
import { startHttpServer, MCP_PATH, HEALTH_PATH } from "../src/http.js";
import { buildServer } from "../src/server.js";
import { WellKnownService } from "../src/discovery/well-known.js";
import { generateDevKeyPair } from "../src/identity/jwk.js";
import { TEST_DEPLOYMENT_CONFIG } from "../src/config/deployment.js";
import { buildHealthReport } from "../src/health.js";

const modeOf = (path: string) => statSync(path).mode & 0o777;
const scratch = () => mkdtempSync(join(tmpdir(), "gsm-hardening-"));

describe("secret files are readable by the node's user only", () => {
  it("the RS256 private key is created 0600", async () => {
    const path = join(scratch(), "keys", "node.private.jwk.json");
    await loadOrCreateKeyPair(path);
    expect(modeOf(path)).toBe(0o600);
  });

  it("an RS256 key left 0644 by an older version is tightened on load", async () => {
    const path = join(scratch(), "node.private.jwk.json");
    await loadOrCreateKeyPair(path);
    chmodSync(path, 0o644);
    await loadOrCreateKeyPair(path);
    expect(modeOf(path)).toBe(0o600);
  });

  it("a pseudonym key store left 0644 by an older version is tightened on load", () => {
    const path = join(scratch(), "pseudonym-keys.json");
    writeFileSync(path, JSON.stringify({ version: 2, keys: {} }));
    chmodSync(path, 0o644);
    new PseudonymService(path);
    expect(modeOf(path)).toBe(0o600);
  });

  it("the pseudonym HMAC key store is written 0600, also over an existing 0644 file", () => {
    const path = join(scratch(), "pseudonym-keys.json");
    writeFileSync(path, JSON.stringify({ version: 2, keys: {} }));
    chmodSync(path, 0o644);
    const pseudonyms = new PseudonymService(path);
    pseudonyms.pseudonymize("buyer-1");
    expect(modeOf(path)).toBe(0o600);
  });
});

// A fetch that never answers until its signal aborts, like a GAM endpoint that hangs.
const hangingFetch: FetchLike = (_url, init) =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  });

describe("calls to Google end on a deadline", () => {
  it("a hanging SOAP call fails after the timeout", async () => {
    const client = new GamSoapClient(
      { networkCode: "1", apiVersion: "v202608", applicationName: "t" },
      { getAccessToken: async () => "t" },
      hangingFetch,
      50
    );
    await expect(client.call("ForecastService", "getAvailabilityForecast", "")).rejects.toThrow(/timed out after 50 ms/);
  });

  it("a hanging OAuth token request fails after the timeout", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const provider = new ServiceAccountTokenProvider({ client_email: "sa@x", private_key: pem }, hangingFetch, Date.now, 50);
    await expect(provider.getAccessToken()).rejects.toThrow(/timed out after 50 ms/);
  });
});

// Sends one request with an arbitrary Host header (fetch does not allow setting it).
function get(port: number, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("a loopback-bound node answers only to loopback host names", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  async function start(allowedHosts?: string[]) {
    const keyPair = await generateDevKeyPair();
    const wellKnown = new WellKnownService(keyPair.privateKey, keyPair.publicKey, TEST_DEPLOYMENT_CONFIG);
    server = await startHttpServer(
      {
        makeServer: () => buildServer({} as Parameters<typeof buildServer>[0]),
        wellKnown,
        getHealth: () => buildHealthReport(true, "test-node"),
      },
      { host: "127.0.0.1", port: 0, ...(allowedHosts ? { allowedHosts } : {}) }
    );
    return (server.address() as AddressInfo).port;
  }

  it("refuses a rebound host name with 421 on every route", async () => {
    const port = await start();
    expect(await get(port, HEALTH_PATH, `evil.example:${port}`)).toBe(421);
    expect(await get(port, MCP_PATH, `evil.example:${port}`)).toBe(421);
  });

  it("serves loopback host names", async () => {
    const port = await start();
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
      expect(await get(port, HEALTH_PATH, host), host).toBe(200);
    }
  });

  it("an allowed host listed with a port matches that name", async () => {
    const port = await start(["Seller.Example.com:443"]);
    expect(await get(port, HEALTH_PATH, "seller.example.com")).toBe(200);
  });

  it("serves a host name the operator allowed", async () => {
    const port = await start(["seller.example.com"]);
    expect(await get(port, HEALTH_PATH, "seller.example.com")).toBe(200);
    expect(await get(port, HEALTH_PATH, `evil.example:${port}`)).toBe(421);
  });
});
