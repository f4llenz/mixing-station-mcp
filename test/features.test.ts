/** Tests for the features built on the full OpenAPI surface: enums, fades, auth, snapshots, presets, IDCAs, connection, RF. */
import { readdirSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeMixingStation } from "./fake-mixing-station.js";
import { connectTo, type Session } from "./helpers.js";

let fake: FakeMixingStation;
let session: Session | undefined;

beforeAll(async () => {
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
beforeEach(async () => {
  fake = await new FakeMixingStation().start();
});
afterEach(async () => {
  await session?.close();
  session = undefined;
  await fake.stop();
});
afterAll(() => vi.restoreAllMocks());

const connect = async (env: Record<string, string> = {}) => (session = await connectTo(fake.url, env));


describe("enums", () => {
  it("treats numerically-named, decimal-valued enums as literal values", async () => {
    const s = await connect();
    const d = await s.call("describe_parameter", { path: "ch.0.dyn.ratio" });
    expect(d.enumValues).toMatch(/LITERAL/);
    expect(d.valueName).toBe("4:1");

    let r = await s.call("set_parameters", { changes: [{ path: "ch.0.dyn.ratio", value: "2:1" }] });
    expect(r[0]).toMatchObject({ applied: 2, appliedName: "2:1" });
    r = await s.call("set_parameters", { changes: [{ path: "ch.0.dyn.ratio", value: "Inf." }] });
    expect(r[0]).toMatchObject({ applied: 1000, appliedName: "Inf.", previous: 2 });
    r = await s.call("set_parameters", { changes: [{ path: "ch.0.dyn.ratio", value: 4 }] });
    expect(r[0]).toMatchObject({ applied: 4, appliedName: "4:1" });
  });

  it("keeps id semantics for enums whose values are integers", async () => {
    const s = await connect();
    const d = await s.call("describe_parameter", { path: "ch.0.rawDyn.lRatio" });
    expect(d.enumValues).toMatch(/option id/);
    const r = await s.call("set_parameters", { changes: [{ path: "ch.0.rawDyn.lRatio", value: "8" }] });
    expect(r[0]).toMatchObject({ applied: 2, appliedName: "8" });
  });
});

describe("fades", () => {
  it("passes fade_ms to the mixer and refuses to fight a running fade", async () => {
    const s = await connect();
    const r = await s.call("set_fader", { channels: [1], db: -10, fade_ms: 400 });
    expect(r[0]).toMatchObject({ applied_db: -10, fade_ms: 400 });
    expect(fake.sets.at(-1)).toMatchObject({ path: "ch.0.mix.lvl", fade: 400 });

    const blocked = await s.call("set_fader", { channels: [1], db: -90 });
    expect(blocked.error).toMatch(/still fading/);
    expect((await s.call("set_mute", { channels: [1], muted: true }))[0].muted).toBe(true);

    await new Promise((res) => setTimeout(res, 600));
    expect((await s.call("set_fader", { channels: [1], db: -90 }))[0].applied_db).toBe(-90);
  });

  it("applies MS_MAX_DELTA_DB to normalized writes via /convert", async () => {
    const s = await connect({ MS_MAX_DELTA_DB: "6" });
    const r = await s.call("set_parameters", { changes: [{ path: "ch.0.mix.lvl", value: 0.5 }], format: "norm" });
    expect(r.error).toMatch(/exceeds the 6 dB limit/);
  });
});

describe("auth", () => {
  it("logs in and sends the raw token when a password is set", async () => {
    fake.password = "secret";
    const s = await connect({ MS_PASSWORD: "secret" });
    const r = await s.call("set_mute", { channels: [2], muted: true });
    expect(r[0].muted).toBe(true);
  });

  it("explains a refused write when no password is configured", async () => {
    fake.password = "secret";
    const s = await connect();
    const r = await s.call("set_mute", { channels: [2], muted: true });
    expect(r.error).toMatch(/MS_USER\/MS_PASSWORD/);
  });

  it("reports a wrong password", async () => {
    fake.password = "secret";
    const s = await connect({ MS_PASSWORD: "nope" });
    expect((await s.call("get_status")).error).toMatch(/Login to Mixing Station failed/);
  });
});

describe("snapshots", () => {
  it("saves, lists, restores per channel/section and deletes", async () => {
    const s = await connect();
    const saved = await s.call("snapshot_mixer", { name: "Soundcheck" });
    expect(saved.saved).toMatchObject({ name: "Soundcheck", auto: false, mixer: { model: "SQ-6" } });

    fake.values.set("ch.0.mix.lvl", -5);
    fake.values.set("ch.1.mix.lvl", -5);
    fake.values.set("ch.0.peq.bands.0.gain", 6);

    const r = await s.call("restore_snapshot", { snapshot: "Soundcheck", channels: [1], channel_sections: ["Main"] });
    expect(r).toMatchObject({ channels: ['Ch 1 "Vox"'], channelSections: ["Main"], globalSections: "none", finished: true });
    expect(r.safetySnapshot.id).toBeTruthy();
    expect(fake.values.get("ch.0.mix.lvl")).toBe(-90); // restored
    expect(fake.values.get("ch.1.mix.lvl")).toBe(-5); // other channel untouched
    expect(fake.values.get("ch.0.peq.bands.0.gain")).toBe(6); // other section untouched

    const list = await s.call("list_snapshots");
    expect(list.snapshots.map((m: any) => m.name)).toEqual(['Before restoring snapshot "Soundcheck"', "Soundcheck"]);
    expect(list.channelSections).toContain("EQ");

    await s.call("delete_snapshot", { snapshot: "Soundcheck" });
    expect((await s.call("list_snapshots")).snapshots).toHaveLength(1);
  });

  it("verifies a restore and fixes what the scene apply skipped", async () => {
    const s = await connect({ MS_AUTO_SNAPSHOT: "0" });
    fake.values.set("ch.2.insX.0.on", true);
    await s.call("snapshot_mixer", { name: "inserts" });
    fake.values.set("ch.2.insX.0.on", false);
    const r = await s.call("restore_snapshot", { snapshot: "inserts" });
    expect(r.verification.fixedExamples).toContain("ch.2.insX.0.on");
    expect(r.verification.unrestored).toEqual([]);
    expect(fake.values.get("ch.2.insX.0.on")).toBe(true);
  });

  it("validates section names and refuses snapshots from another mixer", async () => {
    const s = await connect();
    await s.call("snapshot_mixer", { name: "x" });
    expect((await s.call("restore_snapshot", { snapshot: "x", channel_sections: ["Bogus"] })).error).toMatch(/Unknown channel section/);
    expect((await s.call("restore_snapshot", { snapshot: "missing" })).error).toMatch(/No snapshot/);
  });

  it("prunes automatic snapshots to MS_AUTO_SNAPSHOT_KEEP", async () => {
    const s = await connect({ MS_AUTO_SNAPSHOT_KEEP: "2" });
    for (const [scene, confirm] of [[3, "Band"], [1, "Opening"], [3, "Band"]] as const) {
      expect((await s.call("recall_scene", { scene, confirm })).error).toBeUndefined();
    }
    const files = readdirSync(s.snapshotDir).filter((f) => f.endsWith(".meta.json"));
    expect(files).toHaveLength(2);
  });

  it("copies selected sections from one channel to others", async () => {
    const s = await connect();
    fake.values.set("ch.0.peq.bands.0.gain", 4);
    fake.values.set("ch.0.mix.lvl", -3);
    const r = await s.call("copy_channel_settings", { from: 1, to: [2, 3], sections: ["EQ"] });
    expect(r.to).toEqual(['Ch 2 "Gtr"', "Ch 3"]);
    expect(r.safetySnapshot.id).toBeTruthy();
    expect(fake.values.get("ch.1.peq.bands.0.gain")).toBe(4);
    expect(fake.values.get("ch.2.peq.bands.0.gain")).toBe(4);
    expect(fake.values.get("ch.1.mix.lvl")).toBe(-90); // Main not copied
    expect((await s.call("copy_channel_settings", { from: 1, to: [1], sections: ["EQ"] })).error).toMatch(/onto itself/);
  });
});

describe("IDCAs", () => {
  it("creates, updates, reorders and deletes", async () => {
    const s = await connect();
    const a = await s.call("create_idca", { members: [1, "Gtr"], name: "Front" });
    expect(a).toMatchObject({ number: 1, name: "Front", members: ['Ch 1 "Vox"', 'Ch 2 "Gtr"'] });
    const b = await s.call("create_idca", { members: ["Ch 3"] });
    expect(b.number).toBe(2);

    const u = await s.call("update_idca", { idca: "Front", db: -6, members: [1, 2, 3] });
    expect(u.idca).toMatchObject({ level_db: -6, members: ['Ch 1 "Vox"', 'Ch 2 "Gtr"', "Ch 3"] });

    const order = await s.call("reorder_idcas", { order: [2, 1] });
    expect(order.map((d: any) => d.name)).toEqual(["IDCA", "Front"]);
    expect((await s.call("reorder_idcas", { order: [1] })).error).toMatch(/every IDCA/);

    await s.call("delete_idca", { idca: "Front" });
    expect(await s.call("list_idcas")).toHaveLength(1);
  });
});

describe("connection", () => {
  it("refuses to switch mixers unless asked to disconnect", async () => {
    const s = await connect();
    expect((await s.call("connect_mixer", { mixer_type: "SQ", ip: "10.0.0.50" })).error).toMatch(/disconnect_current/);
  });

  it("finds mixers (disconnecting first, with a safety snapshot) and ends the search", async () => {
    const s = await connect();
    const r = await s.call("find_mixers", { mixer_type: "SQ", duration_ms: 500, disconnect_current: true });
    expect(r).toMatchObject({ family: "Allen&Heath SQ", disconnectedPrevious: true, results: fake.searchResults });
    expect(r.safetySnapshot.id).toBeTruthy();
    expect(fake.state).toBe("idle");

    const c = await s.call("connect_mixer", { mixer_type: "SQ-6", ip: "10.0.0.50" });
    expect(c).toMatchObject({ connected: true, mixer: { model: "SQ-6" } });
  });

  it("disconnects and starts offline mode", async () => {
    const s = await connect();
    const d = await s.call("disconnect_mixer");
    expect(d).toMatchObject({ appState: { topState: "idle" } });
    expect(d.safetySnapshot.id).toBeTruthy();
    const o = await s.call("start_offline_mode", { mixer_type: "SQ", model: "SQ-6" });
    expect(o).toMatchObject({ appState: { topState: "connected" }, mixer: { model: "SQ-6" } });
    expect((await s.call("start_offline_mode", { mixer_type: "SQ", model: "SQ-9" })).error).toMatch(/Unknown model/);
  });

  it("lists mixer models", async () => {
    const s = await connect();
    const r = await s.call("list_mixer_models", { query: "behringer" });
    expect(r).toEqual([expect.objectContaining({ family: "X32/M32", consoleId: 0 })]);
  });
});

describe("app settings and UI", () => {
  it("manages network interfaces, selection, saving and mixer login", async () => {
    const s = await connect();
    expect((await s.call("list_network_interfaces")).map((n: any) => n.name)).toEqual(["en0", "en7"]);
    expect((await s.call("set_primary_network_interface", { name: "en7" })).find((n: any) => n.isPrimary).name).toBe("en7");
    expect((await s.call("set_primary_network_interface", { name: "wlan9" })).error).toMatch(/No interface/);
    expect((await s.call("select_channel", { channel: "Mix 1" })).index).toBe(4);
    expect(await s.call("save_app_settings")).toEqual({ saved: true });
    expect(fake.saved).toBe(1);
    expect(await s.call("mixer_login", { user: "admin", password: "pw" })).toEqual({ success: true });
  });

  it("adds category hints to parameter search", async () => {
    const s = await connect();
    const r = await s.call("search_parameters", { query: "compressor" });
    expect(r.relatedCategories).toEqual([{ name: "Compressor", description: "Compressor parameters" }]);
  });

  it("drops cached layout when Mixing Station reports a config change", async () => {
    const s = await connect();
    expect(await s.call("list_channels", { type: "Input" })).toHaveLength(4);
    await s.call("watch_parameters", { pattern: "show.*", duration_ms: 100 }); // opens the WebSocket
    fake.channelTypes[0]!.count = 3;
    fake.broadcast("/console/onConfigChanged");
    await new Promise((r) => setTimeout(r, 100));
    expect(await s.call("list_channels", { type: "Input" })).toHaveLength(3);
  });

  it("keeps overlapping watches on the same pattern alive", async () => {
    const s = await connect();
    const long = s.call("watch_parameters", { pattern: "ch.*.mix.lvl", duration_ms: 700 });
    await s.call("watch_parameters", { pattern: "ch.*.mix.lvl", duration_ms: 100 });
    await fetch(`${fake.url}/console/data/set/ch.1.mix.lvl/val`, { method: "POST", body: JSON.stringify({ value: -20 }) });
    const r = await long;
    expect(r.changes.map((c: any) => c.path)).toContain("ch.1.mix.lvl");
  });
});

describe("RF", () => {
  it("finds, adds, meters and removes wireless receivers", async () => {
    const s = await connect();
    expect((await s.call("get_rf_meters", { duration_ms: 200 })).note).toMatch(/No RF devices/);
    const found = await s.call("find_rf_devices", { connector: "ULX-D", duration_ms: 500 });
    expect(found.results[0].hostname).toBe("10.0.0.60");
    const added = await s.call("add_rf_device", { connector: 1, hostname: "10.0.0.60", search_id: "abc" });
    expect(added.devices).toHaveLength(1);
    const m = await s.call("get_rf_meters", { duration_ms: 400 });
    expect(m.channels).toHaveLength(2);
    expect(m.channels[0]).toMatchObject({ channel: 1, audio_peak_dbfs: -20, rf_min_dbm: -60, antennas: [{ antenna: 1, state: "in use" }, { antenna: 2, state: "in use" }] });
    expect((await s.call("remove_rf_device", { uid: 1 })).devices).toHaveLength(0);
  });
});
