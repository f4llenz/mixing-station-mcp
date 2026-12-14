import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ChannelMap } from "../src/channels.js";
import { loadConfig } from "../src/config.js";
import { globMatch, ParameterIndex, templateOf } from "../src/paths.js";
import { matchesPattern } from "../src/socket.js";
import { numericOptionValue } from "../src/mixer.js";

describe("numericOptionValue", () => {
  it("reads the number an enum option shows", () => {
    expect(numericOptionValue("3:1")).toBe(3);
    expect(numericOptionValue("1.03:1")).toBe(1.03);
    expect(numericOptionValue("8")).toBe(8);
    expect(numericOptionValue("10 ms")).toBe(10);
    expect(numericOptionValue("Inf.")).toBeUndefined();
    expect(numericOptionValue("Lo-Cut")).toBeUndefined();
  });
});

describe("loadConfig", () => {
  it("has sensible defaults", () => {
    expect(loadConfig({})).toEqual({
      baseUrl: "http://localhost:8080",
      user: undefined,
      password: undefined,
      readOnly: true,
      maxDeltaDb: undefined,
      timeoutMs: 5000,
      snapshotDir: join(homedir(), ".mixing-station-mcp", "snapshots"),
      autoSnapshot: true,
      autoSnapshotKeep: 20,
    });
  });

  it("is read-only unless MS_READONLY turns it off", () => {
    expect(loadConfig({ MS_READONLY: "" }).readOnly).toBe(true);
    for (const v of ["0", "false", "no", "OFF"]) expect(loadConfig({ MS_READONLY: v }).readOnly).toBe(false);
    for (const v of ["1", "true", "yes", "on"]) expect(loadConfig({ MS_READONLY: v }).readOnly).toBe(true);
    expect(() => loadConfig({ MS_READONLY: "maybe" })).toThrow(/MS_READONLY/);
  });

  it("parses snapshot settings", () => {
    const c = loadConfig({ MS_SNAPSHOT_DIR: "/tmp/snaps", MS_AUTO_SNAPSHOT: "0", MS_AUTO_SNAPSHOT_KEEP: "5" });
    expect(c).toMatchObject({ snapshotDir: "/tmp/snaps", autoSnapshot: false, autoSnapshotKeep: 5 });
    expect(() => loadConfig({ MS_AUTO_SNAPSHOT_KEEP: "0" })).toThrow(/MS_AUTO_SNAPSHOT_KEEP/);
  });

  it("parses settings", () => {
    const c = loadConfig({ MS_URL: "http://10.0.0.5:9000/", MS_READONLY: "true", MS_MAX_DELTA_DB: "6", MS_PASSWORD: "x" });
    expect(c.baseUrl).toBe("http://10.0.0.5:9000");
    expect(c.readOnly).toBe(true);
    expect(c.maxDeltaDb).toBe(6);
    expect(c.password).toBe("x");
  });

  it("rejects bad values", () => {
    expect(() => loadConfig({ MS_URL: "localhost:8080" })).toThrow(/MS_URL/);
    expect(() => loadConfig({ MS_MAX_DELTA_DB: "-1" })).toThrow(/MS_MAX_DELTA_DB/);
  });
});

describe("paths", () => {
  const tree = {
    name: "",
    child: {
      ch: {
        name: "",
        child: {
          "0": {
            name: "",
            val: ["solo"],
            child: {
              mix: { name: "", val: ["lvl", "on"] },
              peq: { name: "EQ 1", child: { bands: { name: "Band", child: { "0": { name: "", val: ["gain", "freq"] } } } } },
            },
          },
          "1": { name: "", child: { mix: { name: "", val: ["lvl", "on"] } } },
        },
      },
      headamp: { name: "", child: { "0": { name: "", val: ["gain", "+48v"] } } },
    },
  };
  const index = new ParameterIndex(tree);

  it("flattens the tree", () => {
    expect(index.size).toBe(9);
    expect(index.has("ch.0.peq.bands.0.gain")).toBe(true);
    expect(index.entries.find((e) => e.path === "ch.0.peq.bands.0.gain")?.labels).toEqual(["EQ 1", "Band"]);
  });

  it("makes templates", () => {
    expect(templateOf("ch.12.peq.bands.3.gain")).toBe("ch.{n}.peq.bands.{n}.gain");
  });

  it("globs", () => {
    expect(globMatch("ch.*.mix.lvl", "ch.1.mix.lvl")).toBe(true);
    expect(globMatch("ch.*.lvl", "ch.1.mix.lvl")).toBe(false);
    expect(globMatch("ch.0.**", "ch.0.peq.bands.0.gain")).toBe(true);
    expect(index.expand("ch.*.mix.on")).toEqual(["ch.0.mix.on", "ch.1.mix.on"]);
  });

  it("keyword search groups by template and understands synonyms", () => {
    const r = index.search("fader");
    expect(r.mode).toBe("keyword");
    if (r.mode !== "keyword") return;
    expect(r.results[0]).toMatchObject({ template: "ch.{n}.mix.lvl", count: 2 });

    const p = index.search("phantom");
    expect(p.mode === "keyword" && p.results[0]?.template).toBe("headamp.{n}.+48v");

    const eq = index.search("eq gain");
    expect(eq.mode === "keyword" && eq.results.map((x) => x.template)).toEqual(["ch.{n}.peq.bands.{n}.gain"]);
  });

  it("path search lists concrete paths", () => {
    const r = index.search("ch.0.peq");
    expect(r).toMatchObject({ mode: "path", paths: ["ch.0.peq.bands.0.gain", "ch.0.peq.bands.0.freq"] });
  });
});

describe("matchesPattern (subscriptions)", () => {
  it("matches like Mixing Station subscriptions", () => {
    expect(matchesPattern("ch.*.mix.lvl", "ch.3.mix.lvl")).toBe(true);
    expect(matchesPattern("ch.0.mix.*", "ch.0.mix.sends.0.on")).toBe(true);
    expect(matchesPattern("ch.0.mix.lvl", "ch.0.mix.lvl.x")).toBe(false);
  });
});

describe("ChannelMap", () => {
  const info = {
    totalChannels: 8,
    channelTypes: [
      { type: 0, name: "Input", shortName: "Ch", offset: 0, count: 4, stereo: false },
      { type: 4, name: "Mix", shortName: "Mix", offset: 4, count: 2, stereo: false },
      { type: 6, name: "Main", shortName: "Main", offset: 6, count: 1, stereo: true },
      { type: 8, name: "DCA", shortName: "DCA", offset: 7, count: 1, stereo: false },
    ],
  };
  const map = new ChannelMap(info, ["Vox", "Gtr", "Vox", "", "Drum IEM", "", "", ""]);

  it("labels channels", () => {
    expect(map.channels.map((c) => c.label)).toEqual(["Ch 1", "Ch 2", "Ch 3", "Ch 4", "Mix 1", "Mix 2", "Main", "DCA"]);
  });

  it("resolves numbers, types, aliases and indexes", () => {
    expect(map.resolve(2).index).toBe(1);
    expect(map.resolve("4").index).toBe(3);
    expect(map.resolve("Ch 4").index).toBe(3);
    expect(map.resolve("input 1").index).toBe(0);
    expect(map.resolve("Mix 2").index).toBe(5);
    expect(map.resolve("aux 1").index).toBe(4);
    expect(map.resolve("main").index).toBe(6);
    expect(map.resolve("LR").index).toBe(6);
    expect(map.resolve("DCA 1").index).toBe(7);
    expect(map.resolve("#5").index).toBe(5);
  });

  it("resolves names, and refuses ambiguous ones", () => {
    expect(map.resolve("gtr").index).toBe(1);
    expect(map.resolve("drum").index).toBe(4);
    expect(() => map.resolve("Vox")).toThrow(/several channels/);
    expect(() => map.resolve("Bass")).toThrow(/No channel matches/);
    expect(() => map.resolve(9)).toThrow(/inputs 1–4/);
    expect(() => map.resolve("Mix 3")).toThrow(/Mix 1–2/);
  });

  it("resolves send destinations", () => {
    const targets = [
      { id: 0, name: "Mix 1", isChannel: true, channelIndex: 4 },
      { id: 1, name: "Mix 2", isChannel: true, channelIndex: 5 },
    ];
    expect(map.resolveSendTarget(2, targets).target.id).toBe(1);
    expect(map.resolveSendTarget("Drum IEM", targets).target.id).toBe(0);
    expect(() => map.resolveSendTarget("DCA 1", targets)).toThrow(/not a send destination/);
  });
});
