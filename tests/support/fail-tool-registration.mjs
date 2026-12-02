// Preloaded with `node --import` into a real node process: makes registering get_forecast throw,
// the way a misdeclared tool fails assertFamilyScopeDeclared, without a hook in production code.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const register = McpServer.prototype.tool;
McpServer.prototype.tool = function (name, ...rest) {
  if (name === "get_forecast") throw new Error("get_forecast: simulated registration error");
  return register.call(this, name, ...rest);
};
