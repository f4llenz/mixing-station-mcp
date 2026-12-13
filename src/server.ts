import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "./config.js";
import { Mixer } from "./mixer.js";
import { registerTools, SERVER_INSTRUCTIONS } from "./tools.js";

export const SERVER_NAME = "mixing-station";
export const SERVER_VERSION = "0.1.0";

export function createServer(config: Config): { server: McpServer; mixer: Mixer } {
  const mixer = new Mixer(config);
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: {} } },
  );
  registerTools(server, mixer);
  return { server, mixer };
}
