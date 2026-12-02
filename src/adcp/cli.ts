#!/usr/bin/env node
// Operator CLI for AdCP discovery. Read-only: it reads config/adcp.json and never touches node
// state, so it takes no owner lease and is safe to run next to a live node.
//
// Usage:
//   gam-seller-adagents pointer   → the adagents.json the publisher hosts at
//                                   https://<publisher-domain>/.well-known/adagents.json
//                                   (exit 3 when the node is on the publisher domain: no pointer)

import { isEntrypoint } from "../entrypoint.js";
import { operatorConfigDir } from "../config/resolve.js";
import { ADCP_CONFIG_FILE, loadAdcpConfigFromFile } from "./config.js";
import { buildPointerAdagents } from "./adagents.js";

export const EXIT_OK = 0;
export const EXIT_USAGE = 1;
export const EXIT_NOT_CONFIGURED = 2;
export const EXIT_SELF_POINTER = 3;

const USAGE = "Usage: gam-seller-adagents pointer\n";

export interface AdagentsCliOptions {
  out?: (line: string) => void;
  err?: (line: string) => void;
  configDir?: string;
  now?: Date;
}

export function runAdagentsCli(argv: readonly string[], options: AdagentsCliOptions = {}): number {
  const out = options.out ?? ((line) => void process.stdout.write(line));
  const err = options.err ?? ((line) => void process.stderr.write(line));
  const configDir = options.configDir ?? operatorConfigDir();

  if (argv.length !== 1 || argv[0] !== "pointer") {
    err(USAGE);
    return EXIT_USAGE;
  }
  const loaded = loadAdcpConfigFromFile(configDir);
  if (!loaded) {
    err(`[adcp] no ${ADCP_CONFIG_FILE} in ${configDir}; AdCP discovery is off. See docs/PUBLISHER-DEPLOYMENT.md.\n`);
    return EXIT_NOT_CONFIGURED;
  }
  const { agent_url, publisher_domain } = loaded.config;
  if (new URL(agent_url).hostname === publisher_domain) {
    err(
      `[adcp] agent_url host ${publisher_domain} is the publisher domain, so no pointer is needed: ` +
        "a pointer there would point at itself (a circular authoritative_location). " +
        "Make the publisher serve the node's document at its root: https://" +
        `${publisher_domain}/.well-known/adagents.json must answer with the node's document directly.\n`
    );
    return EXIT_SELF_POINTER;
  }
  out(JSON.stringify(buildPointerAdagents(loaded.config, options.now ?? new Date()), null, 2) + "\n");
  return EXIT_OK;
}

if (isEntrypoint(import.meta.url, process.argv[1])) {
  try {
    process.exit(runAdagentsCli(process.argv.slice(2)));
  } catch (e: unknown) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(EXIT_USAGE);
  }
}
