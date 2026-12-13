#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

async function main() {
  const config = loadConfig();
  const { server, mixer } = createServer(config);
  const shutdown = () => {
    mixer.close();
    void server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(new StdioServerTransport());
  process.stderr.write(
    `[mixing-station-mcp] ready: ${config.baseUrl}${config.readOnly ? " (read-only)" : ""}` +
      `${config.maxDeltaDb !== undefined ? ` (max ${config.maxDeltaDb} dB per write)` : ""}\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`[mixing-station-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
