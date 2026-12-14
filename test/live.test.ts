/**
 * Integration test against a real, running Mixing Station (by default http://localhost:8080).
 * Skipped unless MS_LIVE=1. Run with `npm run test:live`.
 *
 * It writes to the mixer (Input 1 fader, mute, colour and compressor ratio, Input 1's send to
 * the first destination, a temporary IDCA) and restores every value afterwards. Snapshots go to
 * a temporary directory. It never disconnects or switches mixers. Use a demo/offline mixer, not a
 * live show.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import type { Mixer } from "../src/mixer.js";

const live = process.env.MS_LIVE === "1";

describe.skipIf(!live)("live Mixing Station", () => {
  let client: Client;
  let mixer: Mixer;
  const saved = new Map<string, unknown>();
  const touched = ["ch.0.mix.lvl", "ch.0.mix.on", "ch.0.cfg.color", "ch.0.dyn.ratio", "ch.1.mix.lvl"];

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    if (r.isError) throw new Error(r.content[0]!.text);
    return JSON.parse(r.content[0]!.text) as any;
  };

  beforeAll(async () => {
    const created = createServer(
      loadConfig({ ...process.env, MS_READONLY: "0", MS_MAX_DELTA_DB: "", MS_SNAPSHOT_DIR: mkdtempSync(join(tmpdir(), "ms-live-")) }),
    );
    mixer = created.mixer;
    const [a, b] = InMemoryTransport.createLinkedPair();
    await created.server.connect(a);
    client = new Client({ name: "live-test", version: "0" });
    await client.connect(b);
    for (const p of touched) saved.set(p, await mixer.client.getValue(p));
  });

  afterAll(async () => {
    for (const [p, v] of saved) await mixer.client.setValue(p, v).catch(() => {});
    mixer?.close();
    await client?.close();
  });

  it("is connected and reports a layout", async () => {
    const s = await call("get_status");
    expect(s.connected).toBe(true);
    expect(s.channelLayout.length).toBeGreaterThan(0);
  });

  it("finds parameters", async () => {
    const r = await call("search_parameters", { query: "fader" });
    expect(r.results.map((x: any) => x.template)).toContain("ch.{n}.mix.lvl");
  });

  it("sets and restores a fader, mute and colour", async () => {
    const f = await call("set_fader", { channels: [1], db: -12 });
    expect(Math.abs(f[0].applied_db - -12)).toBeLessThan(0.5);
    const m = await call("set_mute", { channels: [1], muted: true });
    expect(m[0].muted).toBe(true);
    const c = await call("set_parameters", { changes: [{ path: "ch.0.cfg.color", value: 1 }] });
    expect(c[0].applied).toBe(1);
  });

  it("sets and restores a send", async () => {
    const status = await call("get_status");
    const dest = status.sendDestinations[0];
    const ch = await call("get_channel", { channel: 1 });
    const before = ch.sends.find((s: any) => s.to === dest);
    await call("set_send", { channel: 1, destination: dest, db: -20 });
    await call("set_send", { channel: 1, destination: dest, db: before.level_db });
  });

  it("reads meters and RTA", async () => {
    const m = await call("get_meters", { channels: [1, "Main"], duration_ms: 400, dynamics: true });
    expect(m.channels).toHaveLength(2);
    expect(m.channels[0].peak_db).toBeTypeOf("number");
    const rta = await call("get_rta", { duration_ms: 300 });
    expect(rta.bands.length).toBeGreaterThan(0);
  });

  it("handles literal enums (compressor ratio) if the mixer has them", async () => {
    const d = await call("describe_parameter", { path: "ch.0.dyn.ratio" }).catch(() => undefined);
    if (!d || d.definition.type !== "enum") return;
    const r = await call("set_parameters", { changes: [{ path: "ch.0.dyn.ratio", value: "4:1" }] });
    if (d.enumValues.startsWith("LITERAL")) expect(r[0].applied).toBe(4);
    expect(r[0].appliedName).toBe("4:1");
  });

  it("fades a fader and blocks writes until the fade ends", async () => {
    await call("set_fader", { channels: [2], db: -30 });
    await call("set_fader", { channels: [2], db: -20, fade_ms: 600 });
    await expect(call("set_fader", { channels: [2], db: -90 })).rejects.toThrow(/still fading/);
    await new Promise((r) => setTimeout(r, 900));
    expect(Math.abs((await mixer.client.getValue("ch.1.mix.lvl")) as number - -20)).toBeLessThan(0.5);
  });

  it("snapshots and restores one channel section", async () => {
    await call("snapshot_mixer", { name: "live test" });
    const before = await mixer.client.getValue("ch.0.mix.lvl");
    await call("set_fader", { channels: [1], db: -33 });
    const r = await call("restore_snapshot", { snapshot: "live test", channels: [1], channel_sections: ["Main"] });
    expect(r.finished).toBe(true);
    expect(Math.abs(((await mixer.client.getValue("ch.0.mix.lvl")) as number) - (before as number))).toBeLessThan(0.5);
  });

  it("creates and deletes an IDCA", async () => {
    const before = (await call("list_idcas")).length;
    const created = await call("create_idca", { members: [1, 2], name: "LiveT" });
    expect(created.name).toBe("LiveT");
    await call("delete_idca", { idca: created.number });
    expect(await call("list_idcas")).toHaveLength(before);
  });

  it("lists scenes", async () => {
    const l = await call("list_scenes");
    expect(l.current.number).toBeGreaterThanOrEqual(1);
  });
});
