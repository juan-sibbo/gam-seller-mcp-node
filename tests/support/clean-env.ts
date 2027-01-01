// The suite runs against the repo's own config, never an operator's: an MCP_* variable exported in
// the developer's shell (MCP_CONFIG_DIR, MCP_DATA_DIR, ...) would otherwise point tests and the
// processes they spawn at other files. A test that needs one sets it itself.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("MCP_")) delete process.env[name];
}
