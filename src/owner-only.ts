import { chmodSync } from "fs";

// Narrows a secret file to its owner (0600). A file created by an older version, or copied in by
// the operator, keeps whatever mode it had, so this runs on every load and save. A failure is
// reported, not thrown: refusing to boot over a mode the node cannot change would not protect the
// key, and the operator can fix the mode by hand.
export function restrictToOwner(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch (err) {
    process.stderr.write(
      `[security] WARNING: could not restrict ${path} to its owner (${err instanceof Error ? err.message : String(err)}); set its mode to 0600.\n`
    );
  }
}
