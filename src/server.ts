import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "./config.js";
import { Mixer } from "./mixer.js";
import { SnapshotStore } from "./snapshots.js";
import { registerTools, SERVER_INSTRUCTIONS } from "./tools/index.js";

export const SERVER_NAME = "mixing-station";
export const SERVER_VERSION = "0.2.0";

export function createServer(config: Config): { server: McpServer; mixer: Mixer; snapshots: SnapshotStore } {
  const mixer = new Mixer(config);
  const snapshots = new SnapshotStore(config.snapshotDir, config.autoSnapshotKeep);
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: {} } },
  );
  registerTools({ server, mixer, snapshots });
  return { server, mixer, snapshots };
}
