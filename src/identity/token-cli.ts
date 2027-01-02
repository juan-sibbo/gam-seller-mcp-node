// Buyer token issuance/revocation — the operator actions behind `gam-seller-admin issue-token`
// and `revoke-token` (and the dev wrappers scripts/issue-buyer-token.ts / revoke-token.ts).
// Lives in src/ (not scripts/) so it is compiled into dist/ and ships in the npm package and the
// container image: before this, the only implementation was a tsx script that the image does not
// contain, so a containerised node had no way to mint a token.
//
// Both actions write the persistent stores (ledger + anchor, and the denylist for revocation), so
// callers MUST hold the owner lease (src/owner-lease.ts) — see src/admin/cli.ts.
//
// Before writing anything they open the audit volume through openVerifiedAudit(), which fails
// closed on a suspect ledger/anchor instead of appending to an untrustworthy chain. Anchors go to
// the operator-selected destination (MCP_ANCHOR_SINK, same resolver as the server), and a failed
// save rejects the action — a token is never returned and a revocation is never reported as done
// unless its durable state was saved. Writing the local anchor mirror does not confirm external
// submission (TSA/S3): the node reconciles pending anchors to the external store on boot.

import { loadOrCreateKeyPair } from "./keystore.js";
import { TokenIssuer } from "./issuer.js";
import { BUYER_AUD } from "./types.js";
import { Denylist, DEV_DENYLIST_PATH } from "./denylist.js";
import { recordTokenIssuance, recordTokenRevocation } from "./token-audit.js";
import {
  openVerifiedAudit,
  ensureGenesisAnchor,
  anchorLedgerHead,
} from "../audit/open.js";
import { OwnerLeaseLostError } from "../owner-lease.js";

export interface IssuedToken {
  token: string;
  jti: string;
  aud: string;
  exp: number;
}

export interface RevokedToken {
  jti: string;
  expiresAtMs: number;
  denylistSize: number;
}

// Mint an RS256 buyer token (sub = buyer_id, aud = seller-mcp-node) with the node's persistent
// keypair, so the running node accepts it immediately, and audit the issuance (v0.6 hardening C).
// Verified audit first, then keys, genesis, issuance, durability checks and the head anchor.
export async function issueBuyerToken(buyerId: string): Promise<IssuedToken> {
  const audit = await openVerifiedAudit();
  const { ledger, anchor, pseudonyms } = audit;
  if (pseudonyms.isErased(buyerId)) {
    throw new Error("[issue] refused — this buyer_id was erased (Art. 17) and stays denied. No token was issued.");
  }
  // The key first: a corrupt one must refuse the command before a new volume is initialized.
  const keyPair = await loadOrCreateKeyPair();
  ensureGenesisAnchor(ledger, anchor);
  const { token, claims } = await new TokenIssuer(keyPair.privateKey).issue(buyerId, BUYER_AUD);
  recordTokenIssuance(ledger, { buyer_id: buyerId, jti: claims.jti, aud: claims.aud, exp: claims.exp });
  if (!pseudonyms.isPersistenceHealthy()) {
    throw new Error(
      "[issue] the token issuance could not be saved — the pseudonym key store is degraded; fix the state directory and retry."
    );
  }
  // Local anchor mirror only; external submission (TSA/S3) is reconciled by the node on boot.
  anchorLedgerHead(ledger, anchor);
  return { token, jti: claims.jti, aud: claims.aud, exp: claims.exp };
}

// Add a jti to the durable denylist, which prevails over a valid signature, and audit it. The
// entry is kept only until the token would have expired naturally. buyerId is known only when
// revoking from the token itself (its sub); for an erased buyer the ledger omits it (no key is
// minted or reused).
export async function revokeBuyerToken(
  jti: string,
  expiresAtMs: number,
  buyerId?: string
): Promise<RevokedToken> {
  const audit = await openVerifiedAudit();
  const { ledger, anchor, pseudonyms } = audit;
  // Strict read: a corrupt/unreadable denylist must fail before anything is written.
  const denylist = new Denylist(DEV_DENYLIST_PATH);
  ensureGenesisAnchor(ledger, anchor);
  denylist.add(jti, expiresAtMs);
  if (!denylist.isPersistenceHealthy()) {
    throw new Error(
      "[revoke] the revocation could not be saved — the token is STILL VALID after a restart. Fix the state directory and retry."
    );
  }
  try {
    recordTokenRevocation(ledger, { jti, expires_at_ms: expiresAtMs, buyer_id: buyerId });
    if (!pseudonyms.isPersistenceHealthy()) {
      throw new Error("pseudonym key store is degraded");
    }
    // Local anchor mirror only; external submission (TSA/S3) is reconciled by the node on boot.
    anchorLedgerHead(ledger, anchor);
  } catch (err) {
    if (err instanceof OwnerLeaseLostError) throw err;
    throw new Error(
      "[revoke] the token is revoked, but its audit record could not be saved — fix the state directory and run the command again."
    );
  }
  return { jti, expiresAtMs, denylistSize: denylist.size() };
}
