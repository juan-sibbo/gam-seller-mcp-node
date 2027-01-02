#!/usr/bin/env node
// DSR operator CLI — GDPR Art. 15/17/18/20 for buyer audit data.
//
// Shipped as the `gam-seller-dsr` bin (DRIFT-REPORT D6) so a publisher who installs the node
// via npm/Docker can service a data-subject request WITHOUT cloning the source repo. The dev
// entry `scripts/dsr.ts` (source, via tsx) delegates to the same `runDsrCli`, so there is one
// implementation, not two that can drift.
//
// Usage:
//   gam-seller-dsr export <buyer_id>       → portable JSON to stdout (Art. 15/20)
//   gam-seller-dsr restrict <buyer_id>     → suspend entitlement: DENY, record kept (Art. 18)
//   gam-seller-dsr unrestrict <buyer_id>   → lift a restriction (Art. 18)
//   gam-seller-dsr suppress <buyer_id>     → crypto-shred + erase entitlement (Art. 17)
//
// It operates on the same file-backed stores the server persists — paths honor MCP_DATA_DIR
// via config/paths — so an erasure here is the same erasure the node enforces when it starts.
// This is not a separate copy of the data. It runs only while the node is stopped (owner lease,
// src/owner-lease.ts): against a live node the write would be ignored or undone by the server.
//
// Exit codes: 0 = the requested state is in force; 1 = usage, storage or fatal error; 3 = the
// state directory is owned by the node or another operator command; 4 = not applied (unknown
// buyer, or unrestrict of an erased buyer).
//
// Config resolution follows MCP_CONFIG_DIR. Without operator config the CLI falls back to the
// bundled example like the node and prints a warning on stderr (stdout stays JSON-only). With
// MCP_REQUIRE_OPERATOR_CONFIG=1 a demo fallback is fatal (exit 1) before any store is opened.
//
// The audit volume is opened with openVerifiedAudit() before any store is constructed: a suspect
// ledger/anchor fails closed and nothing is written. DSR commands do not append to the ledger, so
// they never initialize a genesis anchor. The default wiring validates config, audit, retention
// and intents BEFORE constructing EntitlementStore, whose constructor may migrate dsr-state.json.
// After a mutating command, an unhealthy persistence flag turns the command into an error (exit
// 1, no success text and no result JSON). Bin-level errors print one `[dsr] Fatal: <message>` line
// on stderr and exit 1, with no stack trace.

import { RetentionService, DEV_ARCHIVE_PATH } from "../audit/retention.js";
import { openVerifiedAudit } from "../audit/open.js";
import { EntitlementStore, loadEntitlementsFromFile } from "../policy/entitlements.js";
import { DEV_DSR_STATE_PATH } from "../policy/dsr-state.js";
import { loadDeploymentConfigFromFile } from "../config/deployment.js";
import { assertOperatorConfigWhenRequired, demoFallbackFiles, isDemoMode } from "../config/resolve.js";
import { DsrToolkit } from "./toolkit.js";
import { IntentStore, DEV_INTENT_PATH } from "../intent/store.js";
import { isEntrypoint } from "../entrypoint.js";
import { runAsStateOwner } from "../owner-lease.js";

// Narrow seam over the toolkit: exactly the methods the CLI drives. A test injects a fake so
// it can exercise command dispatch without wiring the file-backed stores (their paths are
// resolved once at module load, so they cannot be redirected in-process — see config/paths).
export type DsrToolkitLike = Pick<
  DsrToolkit,
  "exportBuyer" | "restrictBuyer" | "unrestrictBuyer" | "suppressBuyer" | "buyerStatus"
> & {
  isPersistenceHealthy?: () => boolean;
};

export interface DsrCliOptions {
  // Defaults to the real, file-backed wiring. Overridden in tests.
  makeToolkit?: () => DsrToolkitLike | Promise<DsrToolkitLike>;
  // Default to the process streams; injectable so a test can capture without spying globals.
  out?: (line: string) => void;
  err?: (line: string) => void;
}

const COMMANDS = ["export", "restrict", "unrestrict", "suppress"] as const;
type DsrCommand = (typeof COMMANDS)[number];
type LineSink = (line: string) => void;

export const EXIT_NOT_APPLIED = 4;

const PERSISTENCE_ERROR =
  "[dsr] ERROR — the change could not be fully saved; fix the state directory and run the command again\n";

// Wire the real, file-backed stores — identical to what the server constructs (server.ts),
// so the CLI reads and writes the very state the node serves. Deferred until after argument
// validation so a usage error never touches the disk. Order is deliberate: config and the
// verified audit first, then retention and intents, and EntitlementStore LAST because its
// constructor can migrate dsr-state.json and must not do so until everything else is valid.
async function defaultToolkit(err: LineSink): Promise<DsrToolkitLike> {
  const deployment = loadDeploymentConfigFromFile();
  const entitlements = loadEntitlementsFromFile();
  assertOperatorConfigWhenRequired();
  if (isDemoMode()) {
    err(
      `[dsr] WARNING — no operator config for: ${demoFallbackFiles().join(", ")}. ` +
        `Using the bundled example. Set MCP_CONFIG_DIR to your config directory.\n`
    );
  }
  const audit = await openVerifiedAudit();
  const retention = new RetentionService(deployment.retention, audit.anchor, DEV_ARCHIVE_PATH);
  // intents.json is the only store holding a raw buyer_id, so export/suppress must reach it
  // (Art. 15/20 completeness + Art. 17 erasure).
  const intentStore = new IntentStore(undefined, DEV_INTENT_PATH);
  // Real entitlements + persistent DSR overlay: restrict/unrestrict/suppress survive restart.
  const store = new EntitlementStore(entitlements, DEV_DSR_STATE_PATH);
  const toolkit = new DsrToolkit({ store, ledger: audit.ledger, retention, intentStore });
  return {
    exportBuyer: (buyerId) => toolkit.exportBuyer(buyerId),
    restrictBuyer: (buyerId) => toolkit.restrictBuyer(buyerId),
    unrestrictBuyer: (buyerId) => toolkit.unrestrictBuyer(buyerId),
    suppressBuyer: (buyerId) => toolkit.suppressBuyer(buyerId),
    buyerStatus: (buyerId) => toolkit.buyerStatus(buyerId),
    isPersistenceHealthy: () =>
      audit.pseudonyms.isPersistenceHealthy() && intentStore.isPersistenceHealthy(),
  };
}

// True when argv is a well-formed DSR command. Lets a caller reject bad arguments before taking
// the owner lease or touching any store (src/admin/cli.ts).
export function dsrArgsValid(argv: string[]): boolean {
  const [command, buyerId] = argv;
  return Boolean(command && buyerId && COMMANDS.includes(command as DsrCommand));
}

function persistenceHealthy(toolkit: DsrToolkitLike): boolean {
  return toolkit.isPersistenceHealthy?.() !== false;
}

// Art. 15/20: JSON only on stdout; a note on stderr when the node holds nothing to match.
function exportCommand(
  toolkit: DsrToolkitLike,
  buyerId: string,
  out: LineSink,
  err: LineSink
): number {
  const result = toolkit.exportBuyer(buyerId);
  out(JSON.stringify(result, null, 2) + "\n");
  const { status } = result;
  if (
    !status.in_config &&
    !status.restricted &&
    !status.erased &&
    result.pseudonym === null &&
    result.active_intents.length === 0
  ) {
    err(
      `[dsr] NOTE — the node holds nothing for ${buyerId} with this config. ` +
        `Check the buyer_id and MCP_CONFIG_DIR.\n`
    );
  }
  return 0;
}

// Art. 18: inspect status before writing so every outcome maps to one closed message.
function restrictCommand(toolkit: DsrToolkitLike, buyerId: string, err: LineSink): number {
  const status = toolkit.buyerStatus(buyerId);
  const shouldApply = status.in_config && !status.restricted && !status.erased;
  const applied = shouldApply && toolkit.restrictBuyer(buyerId);
  // Success is reported from what the store did, never from the status read before.
  if (applied !== shouldApply || !persistenceHealthy(toolkit)) {
    err(PERSISTENCE_ERROR);
    return 1;
  }
  if (status.erased) {
    err(`[dsr] NO-OP — ${buyerId} is already erased (Art. 17); access stays denied\n`);
    return 0;
  }
  if (status.restricted) {
    err(`[dsr] NO-OP — ${buyerId} is already restricted (Art. 18); access stays denied\n`);
    return 0;
  }
  if (applied) {
    err(`[dsr] restricted ${buyerId} — entitlement suspended (Art. 18), persisted to overlay\n`);
    return 0;
  }
  err(
    `[dsr] NOT RESTRICTED — ${buyerId} is not in entitlements.json, so nothing was saved. ` +
      `Check the buyer_id and MCP_CONFIG_DIR.\n`
  );
  return EXIT_NOT_APPLIED;
}

// Art. 18: lift a restriction; never grants access by itself (config still decides).
function unrestrictCommand(toolkit: DsrToolkitLike, buyerId: string, err: LineSink): number {
  const status = toolkit.buyerStatus(buyerId);
  const applied = status.restricted && toolkit.unrestrictBuyer(buyerId);
  if (applied !== status.restricted || !persistenceHealthy(toolkit)) {
    err(PERSISTENCE_ERROR);
    return 1;
  }
  if (status.erased) {
    err(`[dsr] NOT LIFTED — ${buyerId} was erased (Art. 17) and cannot be reinstated\n`);
    return EXIT_NOT_APPLIED;
  }
  if (applied) {
    err(
      `[dsr] unrestricted ${buyerId} — restriction lifted (Art. 18); access depends on entitlements.json\n`
    );
    return 0;
  }
  if (status.in_config) {
    err(`[dsr] NO-OP — ${buyerId} was not under restriction\n`);
    return 0;
  }
  err(
    `[dsr] NOT LIFTED — ${buyerId} is not restricted and is not in entitlements.json. ` +
      `Check the buyer_id and MCP_CONFIG_DIR.\n`
  );
  return EXIT_NOT_APPLIED;
}

// Art. 17: JSON only on stdout; warn when nothing was held so a typo is visible.
function suppressCommand(
  toolkit: DsrToolkitLike,
  buyerId: string,
  out: LineSink,
  err: LineSink
): number {
  const result = toolkit.suppressBuyer(buyerId);
  if (!persistenceHealthy(toolkit)) {
    err(PERSISTENCE_ERROR);
    return 1;
  }
  out(JSON.stringify(result, null, 2) + "\n");
  err(
    `[dsr] erasure saved for ${buyerId}. No local pseudonym key remains for this buyer. ` +
      `This does not erase existing audit records or external copies.\n`
  );
  if (
    !result.already_erased &&
    !result.entitlement_removed &&
    !result.restriction_removed &&
    !result.key_shredded &&
    result.intents_purged === 0
  ) {
    err(
      `[dsr] NOTE — the node held nothing for ${buyerId}. The erasure is recorded and cannot be undone; ` +
        `check the buyer_id.\n`
    );
  }
  return 0;
}

// Returns a process exit code (0 = requested state in force, 1 = usage/storage error,
// 4 = not applied). Deliberately does NOT call process.exit itself so it stays unit-testable;
// the bin entry maps the return value to the process exit code.
export async function runDsrCli(argv: string[], options: DsrCliOptions = {}): Promise<number> {
  const out = options.out ?? ((line) => void process.stdout.write(line));
  const err = options.err ?? ((line) => void process.stderr.write(line));
  const [command, buyerId] = argv;

  if (!dsrArgsValid(argv)) {
    err(`Usage: gam-seller-dsr <${COMMANDS.join("|")}> <buyer_id>\n`);
    return 1;
  }

  const toolkit = await (options.makeToolkit ? options.makeToolkit() : defaultToolkit(err));

  switch (command as DsrCommand) {
    case "export":
      return exportCommand(toolkit, buyerId, out, err);
    case "restrict":
      return restrictCommand(toolkit, buyerId, err);
    case "unrestrict":
      return unrestrictCommand(toolkit, buyerId, err);
    case "suppress":
      return suppressCommand(toolkit, buyerId, out, err);
  }
}

// Run only when invoked directly (as the bin), not when imported by a test. isEntrypoint is
// symlink-aware — the npx bin is a node_modules/.bin symlink (see src/entrypoint.ts, #60).
// The bin runs as the single state owner: refused (exit 3) while the node is running, instead of
// a restriction the live node would ignore or an erasure it would silently undo.
if (isEntrypoint(import.meta.url, process.argv[1])) {
  const argv = process.argv.slice(2);
  try {
    const code = dsrArgsValid(argv)
      ? await runAsStateOwner(() => runDsrCli(argv))
      : await runDsrCli(argv);
    process.exit(code);
  } catch (e) {
    process.stderr.write(`[dsr] Fatal: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
