/**
 * A small in-process imitation of Mixing Station's HTTP + WebSocket API, modelled on what the
 * real app returns (see README "API notes"). Layout: 4 inputs, 2 mixes, 1 main, 1 DCA.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

type Def = Record<string, unknown> & { type: string };

const FADER: Def = { type: "float", title: "Level", unit: " dB", min: -90, max: 10, delta: 0.04, tap: false };
const BOOL: Def = { type: "boolean" };
const COLOR: Def = {
  type: "enum",
  title: "Color",
  enums: ["Black", "Red", "Green", "Blue"].map((name, id) => ({ name, id })),
};
const NAME: Def = { type: "string", constraints: ["ASCII text", "Max length 6"] };
const GAIN: Def = { type: "float", title: "Gain", unit: " dB", min: -15, max: 15, delta: 0.1 };

export class FakeMixingStation {
  readonly values = new Map<string, unknown>();
  readonly defs = new Map<string, Def>();
  readonly sets: { path: string; value: unknown }[] = [];
  connected = true;
  /** Meter level every frame reports, per channel index. */
  meterLevel = new Map<number, number>();
  private server?: Server;
  private wss?: WebSocketServer;
  private readonly subs = new Map<WebSocket, { path: string; format: string }[]>();
  private readonly meterTimers = new Set<NodeJS.Timeout>();

  readonly totalChannels = 8;
  readonly channelTypes = [
    { type: 0, name: "Input", shortName: "Ch", offset: 0, count: 4, stereo: false },
    { type: 4, name: "Mix", shortName: "Mix", offset: 4, count: 2, stereo: false },
    { type: 6, name: "Main", shortName: "Main", offset: 6, count: 1, stereo: true },
    { type: 8, name: "DCA", shortName: "DCA", offset: 7, count: 1, stereo: false },
  ];

  constructor() {
    for (let ch = 0; ch < this.totalChannels; ch++) {
      this.param(`ch.${ch}.mix.lvl`, FADER, -90);
      this.param(`ch.${ch}.mix.on`, BOOL, true);
      this.param(`ch.${ch}.cfg.name`, NAME, "");
      this.param(`ch.${ch}.cfg.color`, COLOR, 0);
      if (ch < 4) {
        this.param(`ch.${ch}.peq.on`, BOOL, false);
        for (let b = 0; b < 2; b++) this.param(`ch.${ch}.peq.bands.${b}.gain`, GAIN, 0);
        for (let s = 0; s < 2; s++) {
          this.param(`ch.${ch}.mix.sends.${s}.lvl`, FADER, -90);
          this.param(`ch.${ch}.mix.sends.${s}.on`, BOOL, true);
        }
        this.param(`ch.${ch}.grp.dca.0`, BOOL, false);
      }
    }
    this.param("headamp.0.+48v", BOOL, false);
    this.param("show.current", { type: "string" }, "1 Opening");
    this.param("show.currentIdx", { type: "integer" }, 0);
    this.param("show.load", { type: "integer" }, 0);
    ["Opening", "", "Band"].forEach((n, i) => this.param(`show.items.${i}.name`, { type: "string" }, n));
    this.param("rta.src", { type: "enum", enums: [{ name: "Off", id: 0 }, { name: "PAFL", id: 1 }] }, 1);
    this.values.set("ch.0.cfg.name", "Vox");
    this.values.set("ch.1.cfg.name", "Gtr");
    this.values.set("ch.4.cfg.name", "IEM");
  }

  private param(path: string, def: Def, value: unknown) {
    this.defs.set(path, def);
    this.values.set(path, value);
  }

  get url(): string {
    const { port } = this.server!.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.wss = new WebSocketServer({ server: this.server });
    this.wss.on("connection", (ws) => this.onSocket(ws));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    return this;
  }

  async stop(): Promise<void> {
    for (const t of this.meterTimers) clearInterval(t);
    for (const ws of this.wss?.clients ?? []) ws.terminate();
    this.wss?.close();
    await new Promise<void>((r) => this.server?.close(() => r()));
  }

  private pathTree() {
    const root: { name: string; val?: string[]; child?: Record<string, unknown> } = { name: "" };
    for (const path of this.defs.keys()) {
      const segs = path.split(".");
      let node: { name: string; val?: string[]; child?: Record<string, unknown> } = root;
      for (const seg of segs.slice(0, -1)) {
        node.child ??= {};
        node = (node.child[seg] ??= { name: seg === "peq" ? "EQ 1" : "" }) as typeof node;
      }
      (node.val ??= []).push(segs[segs.length - 1]!);
    }
    return root;
  }

  private setValue(path: string, value: unknown) {
    this.sets.push({ path, value });
    let applied = value;
    if (path.endsWith(".lvl") && typeof value === "number") applied = Math.round(value / 0.04) * 0.04; // mimic rounding
    this.values.set(path, applied);
    if (path === "show.load" && typeof value === "number") {
      const name = this.values.get(`show.items.${value}.name`);
      this.values.set("show.currentIdx", value);
      this.values.set("show.current", `${value + 1} ${name}`);
    }
    for (const [ws, subs] of this.subs) {
      for (const s of subs) {
        if (matches(s.path, path)) {
          ws.send(JSON.stringify({ path: `/console/data/get/${path}`, method: "GET", body: { format: s.format, value: applied } }));
        }
      }
    }
    return applied;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = decodeURIComponent(req.url ?? "/");
    const body = await new Promise<string>((r) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => r(b));
    });
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const state = this.connected
      ? { msg: "", progress: 0, state: "connected", topState: "connected" }
      : { msg: "", progress: 0, state: "idle", topState: "idle" };

    if (url === "/app/state") return json(200, state);
    if (url === "/app/mixers/current") return json(200, { consoleId: 5, name: "SQ", manufacturer: "Allen&Heath", currentModel: "SQ-6" });
    if (url === "/console/information") {
      return json(200, {
        totalChannels: this.totalChannels,
        channelTypes: this.channelTypes,
        channelColors: ["Black", "Red", "Green", "Blue"].map((name) => ({ name })),
        rtaFrequencies: [100, 1000, 10000],
        dbfsOffset: 18,
      });
    }
    if (url === "/console/mixTargets") {
      return json(200, {
        targets: [
          { id: 0, name: "Mix 1", isChannel: true, channelIndex: 4 },
          { id: 1, name: "Mix 2", isChannel: true, channelIndex: 5 },
          { id: -2, name: "Gain", isChannel: false, channelIndex: 0 },
        ],
      });
    }
    if (url === "/console/data/paths") return json(200, this.pathTree());

    let m = /^\/console\/data\/definitions2\/(.+)$/.exec(url);
    if (m) {
      const def = this.defs.get(m[1]!);
      return def ? json(200, { value: def }) : json(200, { node: {} });
    }
    m = /^\/console\/data\/get\/(.+)\/(val|norm)$/.exec(url);
    if (m) {
      if (!this.values.has(m[1]!)) return json(404, { errorMsg: "No data found at path" });
      return json(200, { format: m[2], value: this.values.get(m[1]!) });
    }
    m = /^\/console\/data\/set\/(.+)\/(val|norm)$/.exec(url);
    if (m && req.method === "POST") {
      if (!this.values.has(m[1]!)) return json(404, { errorMsg: "No data found at path" });
      const { value } = JSON.parse(body) as { value: unknown };
      const def = this.defs.get(m[1]!)!;
      if (def.type === "enum" && typeof value !== "number") {
        return json(400, { errorMsg: "Can't convert from class java.lang.String to class java.lang.Integer" });
      }
      return json(200, { format: m[2], value: this.setValue(m[1]!, value) });
    }
    // Like the real app: unknown routes serve the web UI.
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<!doctype html><html></html>");
  }

  private onSocket(ws: WebSocket) {
    this.subs.set(ws, []);
    ws.on("close", () => this.subs.delete(ws));
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as { path: string; body: Record<string, unknown> };
      if (msg.path === "/console/data/subscribe") {
        const sub = { path: String(msg.body.path), format: String(msg.body.format) };
        this.subs.get(ws)!.push(sub);
        for (const [path, value] of this.values) {
          if (matches(sub.path, path)) {
            ws.send(JSON.stringify({ path: `/console/data/get/${path}`, method: "GET", body: { format: sub.format, value } }));
          }
        }
      } else if (msg.path === "/console/data/unsubscribe") {
        const list = this.subs.get(ws)!;
        this.subs.set(ws, list.filter((s) => s.path !== msg.body.path));
      } else if (msg.path === "/console/metering2/subscribe") {
        const params = msg.body.params as { type: number; index: number }[];
        const id = msg.body.id;
        if (params.length === 0) return;
        const timer = setInterval(() => {
          if (ws.readyState !== ws.OPEN) return clearInterval(timer);
          const v = params.map((p) => {
            if (p.type === 10) return [-50, -40, -60];
            const ch = this.channelTypes.find((t) => p.index >= t.offset && p.index < t.offset + t.count);
            if (!ch) return [];
            const lvl = this.meterLevel.get(p.index) ?? -90;
            const levels = ch.stereo ? [lvl, lvl - 1] : [lvl];
            return p.type === 1 ? [...levels, -100, 0, lvl, lvl > -10 ? -4 : 0] : levels;
          });
          ws.send(JSON.stringify({ path: `/console/metering2/${id}`, body: { v } }));
        }, Number(msg.body.interval));
        this.meterTimers.add(timer);
        ws.on("message", (r2) => {
          const m2 = JSON.parse(String(r2)) as { path: string; body: { id?: unknown; params?: unknown[] } };
          if (m2.path === "/console/metering2/subscribe" && m2.body.id === id && m2.body.params?.length === 0) clearInterval(timer);
        });
      }
    });
  }
}

function matches(pattern: string, path: string): boolean {
  const p = pattern.split(".");
  const s = path.split(".");
  for (let i = 0; i < p.length; i++) {
    if (i === p.length - 1 && p[i] === "*") return s.length >= p.length;
    if (p[i] !== "*" && p[i] !== s[i]) return false;
  }
  return p.length === s.length;
}
