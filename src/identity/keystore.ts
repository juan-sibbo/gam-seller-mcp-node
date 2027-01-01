import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import { exportJWK, importJWK, type JWK } from "jose";
import { restrictToOwner } from "../owner-only.js";
import { generateDevKeyPair, type KeyPairBundle } from "./jwk.js";
import { keysPath } from "../config/paths.js";
import { assertStateOwned } from "../state-guard.js";

// Persistent RS256 keypair — Fase A (resolves auditoría I-9).
// Ephemeral per-boot keys broke every outstanding token and well-known signature on
// restart, incompatible with the buyer-side cache TTL ratified in e12-signoff §6.
// The private key lives as a JWK file under keys/ (gitignored — hard rule #2).
//
// Rotation (domain2-signoff §5): EMERGENCY rotation in dev = delete the key file and
// restart (new pair, all outstanding tokens die — that is the point of an emergency).
// ponytail: no overlap-window machinery yet; add the two-key validator set when the
// first external consumer exists (periodic cadence is [[por definir]] Fase 1 anyway).

export const DEV_KEYSTORE_PATH = keysPath("node-rs256.private.jwk.json");

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

function isRsaPrivateJwk(v: unknown): v is JWK {
  if (!isRecord(v)) return false;
  return (
    v.kty === "RSA" &&
    typeof v.d === "string" &&
    v.d.length > 0 &&
    typeof v.n === "string" &&
    v.n.length > 0 &&
    typeof v.e === "string" &&
    v.e.length > 0
  );
}

function corruptKeyFile(path: string, reason: string): Error {
  return new Error(
    `[keystore] Corrupt key file at ${path} — refusing to start (fail-closed); refusing to overwrite. ` +
      `Emergency rotation = delete the file and restart. Cause: ${reason}`
  );
}

export async function loadOrCreateKeyPair(path = DEV_KEYSTORE_PATH): Promise<KeyPairBundle> {
  let raw: string | undefined;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    if (errorCode(err) !== "ENOENT") {
      throw new Error(
        `[keystore] Cannot read key file at ${path} (${errorCode(err)}) — refusing to start (fail-closed)`
      );
    }
    // Missing file — legitimate first boot, generate below
  }

  if (raw !== undefined) {
    // Fail-closed: a corrupt key file must NOT be silently replaced — that would
    // rotate the node identity without an operator act (same posture as denylist).
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw corruptKeyFile(path, "invalid JSON");
    }
    if (!isRsaPrivateJwk(parsed)) {
      throw corruptKeyFile(path, "invalid structure");
    }
    const privateJwk = parsed;
    // RSA private JWK contains the public components — derive the public JWK from them.
    const publicJwk: JWK = { kty: privateJwk.kty, n: privateJwk.n, e: privateJwk.e };
    let privateKey: CryptoKey;
    let publicKey: CryptoKey;
    try {
      privateKey = (await importJWK(privateJwk, "RS256")) as CryptoKey;
      publicKey = (await importJWK(publicJwk, "RS256")) as CryptoKey;
    } catch {
      throw corruptKeyFile(path, "invalid structure");
    }
    restrictToOwner(path);
    return { privateKey, publicKey, publicJwk };
  }

  const pair = await generateDevKeyPair();
  const privateJwk = await exportJWK(pair.privateKey);
  // After the awaits: ownership may have been lost while the key was being generated.
  assertStateOwned();
  // Owner-only: the private key signs every buyer token and the trust anchor.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(privateJwk, null, 2), { encoding: "utf-8", mode: 0o600 });
  return pair;
}
