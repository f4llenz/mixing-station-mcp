import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

export type Session = Awaited<ReturnType<typeof connectTo>>;

/** Start an MCP server against `url` and connect an in-memory client to it. */
export async function connectTo(url: string, env: Record<string, string> = {}) {
  const snapshotDir = mkdtempSync(join(tmpdir(), "ms-mcp-test-"));
  const created = createServer(loadConfig({ MS_URL: url, MS_SNAPSHOT_DIR: snapshotDir, MS_READONLY: "0", ...env }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await created.server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0]!.text;
    if (r.isError) return { error: text };
    return JSON.parse(text) as any;
  };
  return {
    client,
    call,
    mixer: created.mixer,
    snapshots: created.snapshots,
    snapshotDir,
    close: async () => (created.mixer.close(), client.close()),
  };
}
