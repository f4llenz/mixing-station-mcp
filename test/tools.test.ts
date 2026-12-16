import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import { FakeMixingStation } from "./fake-mixing-station.js";
import { connectTo, type Session } from "./helpers.js";

let fake: FakeMixingStation;

beforeAll(async () => {
  fake = await new FakeMixingStation().start();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true); // silence write logs
});
afterAll(async () => {
  await fake.stop();
});

const connect = (env: Record<string, string> = {}) => connectTo(fake.url, env);

let session: Session;
afterEach(async () => {
  await session?.close();
  fake.state = "connected";
});
describe("tools", () => {
  it("lists all tools, and hides writes in read-only mode", async () => {
    session = await connect();
    const names = (await session.client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["get_status", "get_meters", "set_fader", "set_mute", "set_send", "set_parameters", "recall_scene"]),
    );
    await session.close();

    session = await connect({ MS_READONLY: "1" });
    const ro = (await session.client.listTools()).tools.map((t) => t.name);
    expect(ro).toContain("get_status");
    expect(ro).not.toContain("set_fader");
    expect(ro).not.toContain("set_parameters");
    await session.close();

    session = await connect({ MS_READONLY: "" }); // unset → read-only by default
    const def = (await session.client.listTools()).tools.map((t) => t.name);
    expect(def).not.toContain("set_fader");
    const status = await session.call("get_status");
    expect(status.server.readOnly).toBe(true);
    expect(status.readOnlyNote).toMatch(/MS_READONLY=0/);
  });

  it("get_status describes the mixer and layout", async () => {
    session = await connect();
    const s = await session.call("get_status");
    expect(s.connected).toBe(true);
    expect(s.mixer.model).toBe("SQ-6");
    expect(s.channelLayout[0]).toMatchObject({ type: "Input", numbers: "1–4", globalIndexes: "0–3" });
    expect(s.sendDestinations).toEqual(["Mix 1", "Mix 2"]);
    expect(s.currentScene).toBe("1 Opening");
  });

  it("list_channels and get_channel", async () => {
    session = await connect();
    const rows = await session.call("list_channels", { type: "Input" });
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ channel: "Ch 1", name: "Vox", muted: false, fader_db: -90, color: "Black" });

    const ch = await session.call("get_channel", { channel: "gtr", sections: ["peq"] });
    expect(ch).toMatchObject({ channel: "Ch 2", name: "Gtr", index: 1 });
    expect(ch.sends).toEqual([
      { to: "Mix 1", level_db: -90, on: true },
      { to: "Mix 2", level_db: -90, on: true },
    ]);
    expect(ch.parameters["ch.1.peq.bands.0.gain"]).toBe(0);
  });

  it("search and describe parameters", async () => {
    session = await connect();
    const s = await session.call("search_parameters", { query: "phantom" });
    expect(s.results[0].template).toBe("headamp.{n}.+48v");
    const d = await session.call("describe_parameter", { path: "headamp.0.+48v" }); // '+' must be URL-encoded
    expect(d.value).toBe(false);
    const g = await session.call("describe_parameter", { path: "ch.0.peq" });
    expect(g.group).toBe(true);
    const bad = await session.call("describe_parameter", { path: "ch.0.nope" });
    expect(bad.error).toMatch(/No parameter/);
  });

  it("get_parameters expands globs", async () => {
    session = await connect();
    const r = await session.call("get_parameters", { paths: ["ch.*.mix.on"] });
    expect(Object.keys(r.values)).toHaveLength(8);
  });

  it("set_fader absolute and relative, with clamping", async () => {
    session = await connect();
    let r = await session.call("set_fader", { channels: [1, "Gtr"], db: -10 });
    expect(r.map((x: any) => x.applied_db)).toEqual([-10, -10]);
    r = await session.call("set_fader", { channels: [1], delta_db: 3 });
    expect(r[0]).toMatchObject({ previous_db: -10, applied_db: -7 });
    r = await session.call("set_fader", { channels: [1], delta_db: 100 });
    expect(r[0]).toMatchObject({ applied_db: 10, clamped: true });
    expect((await session.call("set_fader", { channels: [1] })).error).toMatch(/exactly one/);
  });

  it("set_mute maps to the channel on-switch", async () => {
    session = await connect();
    const r = await session.call("set_mute", { channels: ["Ch 3"], muted: true });
    expect(r[0]).toMatchObject({ channel: "Ch 3", muted: true, was_muted: false });
    expect(fake.values.get("ch.2.mix.on")).toBe(false);
  });

  it("set_send resolves destinations by number and name", async () => {
    session = await connect();
    const r = await session.call("set_send", { channel: 1, destination: "IEM", db: -6, on: false });
    expect(r.destination).toBe('Mix 1 "IEM"');
    expect(fake.values.get("ch.0.mix.sends.0.on")).toBe(false);
    const bad = await session.call("set_send", { channel: 1, destination: "DCA 1", db: 0 });
    expect(bad.error).toMatch(/not a send destination/);
  });

  it("set_parameters validates everything before writing anything", async () => {
    session = await connect();
    const before = fake.sets.length;
    const r = await session.call("set_parameters", {
      changes: [
        { path: "ch.0.peq.bands.0.gain", value: 3 },
        { path: "ch.0.peq.bands.1.gain", value: 99 },
      ],
    });
    expect(r.error).toMatch(/above the maximum 15/);
    expect(fake.sets.length).toBe(before);

    expect((await session.call("set_parameters", { changes: [{ path: "ch.0.cfg.name", value: "Lead Vox" }] })).error).toMatch(/too long/);
    expect((await session.call("set_parameters", { changes: [{ path: "ch.0.cfg.color", value: "Pink" }] })).error).toMatch(/expected one of/);

    const ok = await session.call("set_parameters", {
      changes: [
        { path: "ch.0.cfg.color", value: "blue" },
        { path: "headamp.0.+48v", value: "on" },
      ],
    });
    expect(ok.map((x: any) => x.applied)).toEqual([3, true]);
  });

  it("refuses writes when not connected to a mixer", async () => {
    session = await connect();
    fake.state = "idle";
    const r = await session.call("set_mute", { channels: [1], muted: true });
    expect(r.error).toMatch(/not connected/);
    const s = await session.call("get_status");
    expect(s).toMatchObject({ connected: false, mixer: null });
    expect(s.hint).toMatch(/connect_mixer/);
  });

  it("enforces MS_MAX_DELTA_DB", async () => {
    session = await connect({ MS_MAX_DELTA_DB: "6" });
    fake.values.set("ch.3.mix.lvl", -20);
    expect((await session.call("set_fader", { channels: [4], db: 0 })).error).toMatch(/exceeds the 6 dB limit/);
    expect(await session.call("set_fader", { channels: [4], delta_db: -6 })).toMatchObject([{ applied_db: -26 }]);
  });

  it("scenes: list and recall", async () => {
    session = await connect();
    const l = await session.call("list_scenes");
    expect(l.scenes).toEqual([
      { number: 1, name: "Opening" },
      { number: 3, name: "Band" },
    ]);
    expect((await session.call("recall_scene", { scene: "band" })).error).toMatch(/approve this exact scene.*confirm: "Band"/);
    expect((await session.call("recall_scene", { scene: 3, confirm: "Opening" })).error).toMatch(/confirm: "Band"/);
    const r = await session.call("recall_scene", { scene: "band", confirm: "Band" });
    expect(r.recalled).toEqual({ number: 3, label: "3 Band" });
    expect(r.safetySnapshot.id).toBeTruthy();
    expect((await session.call("recall_scene", { scene: 2, confirm: "Scene 2" })).error).toBeUndefined(); // empty slot still exists
    expect((await session.call("recall_scene", { scene: "Nope" })).error).toMatch(/No scene named/);
  });

  it("get_meters summarises frames, including dynamics", async () => {
    session = await connect();
    fake.meterLevel.set(0, -3);
    fake.meterLevel.set(6, -12);
    const r = await session.call("get_meters", { channels: [1, 2, "Main"], dynamics: true, duration_ms: 300 });
    const [ch1, ch2, main] = r.channels;
    expect(ch1).toMatchObject({ channel: "Ch 1", peak_db: -3, comp_gr_db: -4, gate_gr_db: 0 });
    expect(ch2).toMatchObject({ peak_db: -90, comp_gr_db: 0 });
    expect(main).toMatchObject({ peak_left_db: -12, peak_right_db: -13 });
    const active = await session.call("get_meters", { duration_ms: 200, active_only: true });
    expect(active.channels.map((c: any) => c.channel)).toEqual(["Ch 1", "Main"]);
  });

  it("get_rta pairs bands with frequencies", async () => {
    session = await connect();
    const r = await session.call("get_rta", { duration_ms: 200 });
    expect(r.source).toBe("PAFL");
    expect(r.bands[1]).toEqual({ hz: 1000, peak_db: -40, avg_db: -40 });
  });

  it("watch_parameters reports changes", async () => {
    session = await connect();
    const p = session.call("watch_parameters", { pattern: "ch.*.mix.lvl", duration_ms: 400 });
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${fake.url}/console/data/set/ch.1.mix.lvl/val`, { method: "POST", body: JSON.stringify({ value: -20 }) });
    const r = await p;
    expect(r.matchedParameters).toBe(8);
    expect(r.changes).toEqual([{ path: "ch.1.mix.lvl", value: -20, atMs: expect.any(Number) }]);
  });

  it("reports an unreachable Mixing Station clearly", async () => {
    const { server } = createServer(loadConfig({ MS_URL: "http://127.0.0.1:1" }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    const r = (await client.callTool({ name: "get_status", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/Cannot reach Mixing Station/);
    await client.close();
  });
});
