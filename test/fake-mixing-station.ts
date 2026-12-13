/**
 * A small in-process imitation of Mixing Station's HTTP + WebSocket API, modelled on what the
 * real app returns (see README "API notes"), including its quirks:
 * - literal-valued enums serialized as decimals (compressor ratio),
 * - fades that later writes can't interrupt,
 * - scene apply that skips insert on-switches,
 * - an empty /app/mixers/current body when idle, and search only allowed when idle,
 * - bearer-token auth for writes when a password is set.
 * Layout: 4 inputs, 2 mixes, 1 main, 1 DCA.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

type Def = Record<string, unknown> & { type: string };
type Addr = { type: number; offset: number };

const FADER: Def = { type: "float", title: "Level", unit: " dB", min: -90, max: 10, delta: 0.04, tap: false };
const BOOL: Def = { type: "boolean" };
const COLOR: Def = {
  type: "enum",
  title: "Color",
  enums: ["Black", "Red", "Green", "Blue"].map((name, id) => ({ name, id })),
};
const NAME: Def = { type: "string", constraints: ["ASCII text", "Max length 6"] };
const GAIN: Def = { type: "float", title: "Gain", unit: " dB", min: -15, max: 15, delta: 0.1 };
const RATIO_OPTIONS = ["1:1", "2:1", "4:1", "Inf."];
const RATIO_VALUES = [1, 2, 4, 1000];
const RATIO: Def = { type: "enum", title: "Ratio", enums: RATIO_OPTIONS.map((name, id) => ({ name, id })) };
const LIMIT_RATIO: Def = { type: "enum", title: "Ratio", enums: ["All", "4", "8"].map((name, id) => ({ name, id })) };
const FX_LEVEL: Def = { type: "float", title: "Level", unit: " dB", min: -40, max: 0 };

/** Paths whose values Mixing Station serializes as decimals ("4.0"). */
const LITERAL = /\.dyn\.ratio$/;

const CHANNEL_SCOPES = [
  { name: "Main", bitPos: 8 },
  { name: "EQ", bitPos: 4 },
  { name: "Name", bitPos: 9 },
  { name: "Insert (FX)", bitPos: 13 },
];
const GLOBAL_SCOPES = [{ name: "FX", bitPos: 1 }];

export class FakeMixingStation {
  readonly values = new Map<string, unknown>();
  readonly defs = new Map<string, Def>();
  readonly sets: { path: string; value: unknown; fade?: number }[] = [];
  /** "connected" | "idle" | "searching" */
  state: "connected" | "idle" | "searching" = "connected";
  /** When set, writes need a token from /auth/login with this password. */
  password?: string;
  readonly token = "tok-123";
  readonly searchResults = [{ ip: "10.0.0.50", name: "FOH", model: "SQ-6", modelId: 1, version: "1.6.0" }];
  readonly idcas: { members: Addr[] }[] = [];
  readonly rfDevices: { uid: number; hostname: string; connectorId: number; searchId?: string }[] = [];
  selectedChannel = 7;
  saved = 0;
  primaryInterface = "en0";
  /** Meter level every frame reports, per channel index. */
  meterLevel = new Map<number, number>();
  private readonly fades = new Map<string, { target: unknown; until: number }>();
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
        this.param(`ch.${ch}.insX.0.on`, BOOL, false);
        this.param(`ch.${ch}.dyn.ratio`, RATIO, 4);
        this.param(`ch.${ch}.rawDyn.lRatio`, LIMIT_RATIO, 0);
      }
    }
    this.param("fx.rack.0.echo1Level", FX_LEVEL, -40);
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

  /** Push a WebSocket event to every client (e.g. "/console/onConfigChanged"). */
  broadcast(path: string, body: unknown = null): void {
    for (const ws of this.wss?.clients ?? []) ws.send(JSON.stringify({ path, method: "GET", body }));
  }

  private address(index: number): Addr {
    const t = this.channelTypes.find((c) => index >= c.offset && index < c.offset + c.count)!;
    return { type: t.type, offset: index - t.offset };
  }

  private indexOf(a: Addr): number {
    const t = this.channelTypes.find((c) => c.type === a.type)!;
    return t.offset + a.offset;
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

  /** Mirror of the channel data that an MS Scene / channel preset carries, per section. */
  private channelData(index: number) {
    const v = (k: string) => this.values.get(`ch.${index}.${k}`);
    const eq: Record<string, unknown> = {};
    for (let b = 0; b < 2; b++) if (this.values.has(`ch.${index}.peq.bands.${b}.gain`)) eq[`bands.${b}.gain`] = v(`peq.bands.${b}.gain`);
    return {
      main: { generic: { "mix.lvl": v("mix.lvl"), "mix.on": v("mix.on") } },
      eq: { generic: eq },
      name: { generic: { "cfg.name": v("cfg.name") } },
      insert: { generic: this.values.has(`ch.${index}.insX.0.on`) ? { "insX.0.on": v("insX.0.on") } : {} },
    };
  }

  private applyChannelData(index: number, data: ReturnType<FakeMixingStation["channelData"]>, scope: number) {
    const has = (name: string) => (scope & (1 << CHANNEL_SCOPES.find((s) => s.name === name)!.bitPos)) !== 0;
    const put = (section: { generic: Record<string, unknown> }, prefix = "") => {
      for (const [k, val] of Object.entries(section.generic)) this.values.set(`ch.${index}.${prefix}${k}`, val);
    };
    if (has("Main")) put(data.main);
    if (has("EQ")) put(data.eq, "peq."); // scene EQ keys omit the "peq." path prefix, like the real app
    if (has("Name")) put(data.name);
    // Like the real app on the SQ: insert on-switches are NOT restored by an apply.
  }

  private setValue(path: string, value: unknown, fade?: number) {
    this.sets.push({ path, value, ...(fade ? { fade } : {}) });
    let applied = value;
    if (path.endsWith(".lvl") && typeof value === "number") applied = Math.round(value / 0.04) * 0.04; // mimic rounding
    const running = this.fades.get(path);
    if (running && running.until > Date.now()) {
      // A running fade wins: the new value is overridden as the fade continues.
      this.values.set(path, running.target);
      return applied;
    }
    if (fade) this.fades.set(path, { target: applied, until: Date.now() + fade });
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
    const parsed = body ? (JSON.parse(body) as Record<string, any>) : {};
    const json = (status: number, data: unknown, raw?: string) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(raw ?? JSON.stringify(data));
    };
    const empty = () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("");
    };
    const connected = this.state === "connected";
    const authorized = !this.password || req.headers.authorization === `Bearer ${this.token}`;
    const isWrite = req.method === "POST" && url !== "/auth/login";
    if (isWrite && !authorized) return json(401, { errorMsg: "Not authorized" });
    const needConsole = () => json(404, { errorMsg: "Console not available, start offline mode or connect to a mixer" });

    // ── auth & app ──
    if (url === "/auth/login") {
      if (this.password && parsed.password !== this.password) return json(401, { errorMsg: "Invalid credentials" });
      return json(200, { token: this.token, roles: ["write"], publicMixes: [] });
    }
    if (url === "/auth/info") return json(200, { roles: authorized ? ["write"] : [], publicMixes: [] });
    if (url === "/console/auth/info") return json(200, { users: [] });
    if (url === "/console/auth/login") return json(200, { success: parsed.user === "admin" && parsed.password === "pw" });
    if (url === "/app/state") {
      const top = this.state === "searching" ? "connecting" : this.state;
      return json(200, { msg: "", progress: 0, state: this.state, topState: top });
    }
    if (url === "/app/mixers/current") {
      if (!connected) return empty();
      return json(200, { consoleId: 5, name: "SQ", manufacturer: "Allen&Heath", currentModel: "SQ-6", currentModelId: 1 });
    }
    if (url === "/app/mixers/available") {
      return json(200, {
        consoles: [
          { consoleId: 5, name: "SQ", manufacturer: "Allen&Heath", models: ["SQ-5", "SQ-6"], modelEnums: [{ name: "SQ-5", id: 0 }, { name: "SQ-6", id: 1 }], canSearch: true },
          { consoleId: 0, name: "X32/M32", manufacturer: "Behringer", models: ["X32/M32"], modelEnums: [{ name: "X32/M32", id: 0 }], canSearch: true },
        ],
      });
    }
    if (url === "/app/mixers/disconnect") {
      this.state = "idle";
      return empty();
    }
    if (url === "/app/mixers/search") {
      if (this.state !== "idle") return json(400, { errorMsg: "App state is not idle, please disconnect first" });
      this.state = "searching";
      return empty();
    }
    if (url === "/app/mixers/searchResults") return json(200, { results: this.state === "searching" ? this.searchResults : [] });
    if (url === "/app/mixers/connect" || url === "/app/mixers/offline") {
      if (this.state !== "idle") return json(400, { errorMsg: "App state is not idle, please disconnect first" });
      this.state = "connected";
      return empty();
    }
    if (url === "/app/network/interfaces") {
      return json(200, { interfaces: ["en0", "en7"].map((n) => ({ name: n, displayName: n, ipAddress: n === "en0" ? "192.168.1.5" : "10.0.0.5", subnetMask: "255.255.255.0", isPrimary: n === this.primaryInterface, overridePrimary: false })) });
    }
    if (url === "/app/network/interfaces/primary") {
      this.primaryInterface = parsed.name;
      return json(200, { interfaces: [] });
    }
    if (url === "/app/save") {
      this.saved++;
      return empty();
    }
    if (url === "/app/ui/selectedChannel") return json(200, { genericName: `#${this.selectedChannel}`, name: "", index: this.selectedChannel });
    let m = /^\/app\/ui\/selectedChannel\/(.+)$/.exec(url);
    if (m) {
      this.selectedChannel = Number(m[1]);
      return empty();
    }

    // ── RF ──
    if (url === "/rf/connectors") return json(200, { items: [{ id: 0, name: "Shure", connectors: [{ id: 1, name: "Axient / ULX-D / SLX-D", models: ["ULX-D"], canSearch: true }] }] });
    if (url === "/rf/devices") return json(200, { devices: this.rfDevices });
    if (url === "/rf/search/start" || url === "/rf/search/stop") return empty();
    if (url === "/rf/search/results") return json(200, { results: [{ hostname: "10.0.0.60", name: "ULXD4Q", id: "abc" }] });
    if (url === "/rf/devices/add") {
      this.rfDevices.push({ uid: this.rfDevices.length + 1, hostname: parsed.hostname, connectorId: parsed.connectorId, searchId: parsed.searchId });
      return empty();
    }
    m = /^\/rf\/devices\/remove\/(\d+)$/.exec(url);
    if (m) {
      const i = this.rfDevices.findIndex((d) => d.uid === Number(m![1]));
      if (i >= 0) this.rfDevices.splice(i, 1);
      return empty();
    }

    // ── everything below needs a console ──
    if (!connected) return needConsole();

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
    if (url === "/console/data/categories") {
      return json(200, { categories: [{ id: 1, name: "Channel", description: "All channels", children: [{ id: 5, name: "Compressor", description: "Compressor parameters", children: [] }] }] });
    }

    // ── presets, scenes ──
    if (url === "/app/presets/scopes") return json(200, { channel: CHANNEL_SCOPES, global: GLOBAL_SCOPES });
    if (url === "/app/presets/state") return json(200, { progress: 0, state: "idle" });
    if (url === "/app/presets/lastError") return json(200, {});
    if (url === "/app/presets/scenes/create") {
      const ch = Array.from({ length: this.totalChannels }, (_, i) => ({ ref: this.address(i), data: this.channelData(i) }));
      return json(200, { data: { ch, fx: [{ fxValues: { echo1Level: this.values.get("fx.rack.0.echo1Level") } }] }, globalScope: 0, channelScopes: [] });
    }
    if (url === "/app/presets/scenes/apply") {
      const data = parsed.data as { ch: { ref: Addr; data: ReturnType<FakeMixingStation["channelData"]> }[]; fx: { fxValues: Record<string, unknown> }[] };
      for (const cs of parsed.channelScopes as { src: Addr; dest: Addr; scope: number }[]) {
        const src = data.ch.find((c) => c.ref.type === cs.src.type && c.ref.offset === cs.src.offset);
        if (src) this.applyChannelData(this.indexOf(cs.dest), src.data, cs.scope);
      }
      return empty();
    }
    if (url === "/app/presets/channel/create") {
      return json(200, { data: this.channelData(this.indexOf(parsed.src)), scope: parsed.scope, channel: parsed.src });
    }
    if (url === "/app/presets/channel/apply") {
      this.applyChannelData(this.indexOf(parsed.channel), parsed.data, parsed.scope);
      return empty();
    }

    // ── IDCAs ──
    const listIdcas = () => ({ dcas: this.idcas.map((d, index) => ({ index, members: d.members })) });
    const idcaParams = (i: number) => {
      this.param(`idca.${i}.cfg.name`, { type: "string" }, "IDCA");
      this.param(`idca.${i}.levelData.-1.lvl`, FADER, -90);
      this.param(`idca.${i}.levelData.-1.on`, BOOL, true);
    };
    const resetIdcaParams = () => {
      for (const k of [...this.defs.keys()]) if (k.startsWith("idca.")) this.defs.delete(k);
      this.idcas.forEach((_, i) => {
        if (!this.values.has(`idca.${i}.cfg.name`)) idcaParams(i);
        else for (const k of ["cfg.name", "levelData.-1.lvl", "levelData.-1.on"]) this.defs.set(`idca.${i}.${k}`, k === "cfg.name" ? { type: "string" } : k.endsWith("lvl") ? FADER : BOOL);
      });
    };
    if (url === "/app/idcas" && req.method === "GET") return json(200, listIdcas());
    if (url === "/app/idcas" && req.method === "POST") {
      this.idcas.push({ members: parsed.members });
      idcaParams(this.idcas.length - 1);
      return json(200, { members: parsed.members, index: this.idcas.length }); // real app reports index+1 here
    }
    if (url === "/app/idcas/rearrange") {
      const order = parsed.newIndices as number[];
      const names = order.map((i) => this.values.get(`idca.${i}.cfg.name`));
      const reordered = order.map((i) => this.idcas[i]!);
      this.idcas.splice(0, this.idcas.length, ...reordered);
      names.forEach((n, i) => this.values.set(`idca.${i}.cfg.name`, n));
      return json(200, {});
    }
    m = /^\/app\/idcas\/(\d+)\/delete$/.exec(url);
    if (m) {
      const i = Number(m[1]);
      const names = this.idcas.map((_, j) => this.values.get(`idca.${j}.cfg.name`));
      this.idcas.splice(i, 1);
      names.splice(i, 1);
      for (const k of [...this.values.keys()]) if (k.startsWith("idca.")) this.values.delete(k);
      resetIdcaParams();
      names.forEach((n, j) => this.values.set(`idca.${j}.cfg.name`, n));
      return empty();
    }
    m = /^\/app\/idcas\/(\d+)$/.exec(url);
    if (m) {
      this.idcas[Number(m[1])]!.members = parsed.members;
      return json(200, {});
    }

    // ── data ──
    m = /^\/console\/data\/definitions2\/(.+)$/.exec(url);
    if (m) {
      const def = this.defs.get(m[1]!);
      return def ? json(200, { value: def }) : json(200, { node: {} });
    }
    m = /^\/convert\/(.+)\/(vton|ntov)\/(.+)$/.exec(url);
    if (m) {
      const def = this.defs.get(m[1]!)!;
      const [min, max] = [def.min as number, def.max as number];
      const v = Number(m[3]);
      return json(200, m[2] === "ntov" ? { format: "val", value: min + v * (max - min) } : { format: "norm", value: (v - min) / (max - min) });
    }
    m = /^\/console\/data\/get\/(.+)\/(val|norm)$/.exec(url);
    if (m) {
      const [path, fmt] = [m[1]!, m[2]!];
      if (!this.values.has(path)) return json(404, { errorMsg: "No data found at path" });
      if (LITERAL.test(path)) {
        const v = this.values.get(path) as number;
        if (fmt === "norm") return json(200, { format: "norm", value: RATIO_VALUES.indexOf(v) / (RATIO_VALUES.length - 1) });
        return json(200, null, `{"format": "val", "value": ${Number.isInteger(v) ? v.toFixed(1) : v}}`);
      }
      return json(200, { format: fmt, value: this.values.get(path) });
    }
    m = /^\/console\/data\/set\/(.+)\/(val|norm)$/.exec(url);
    if (m && req.method === "POST") {
      const [path, fmt] = [m[1]!, m[2]!];
      if (!this.values.has(path)) return json(404, { errorMsg: "No data found at path" });
      let value = parsed.value as unknown;
      const def = this.defs.get(path)!;
      if (LITERAL.test(path)) {
        if (fmt === "norm") value = RATIO_VALUES[Math.round((value as number) * (RATIO_VALUES.length - 1))];
        return json(200, null, `{"format": "val", "value": ${Number(this.setValue(path, value)).toFixed(1)}}`);
      }
      if (def.type === "enum" && typeof value !== "number") {
        return json(400, { errorMsg: "Can't convert from class java.lang.String to class java.lang.Integer" });
      }
      if (fmt === "norm" && def.min !== undefined) value = (def.min as number) + (value as number) * ((def.max as number) - (def.min as number));
      return json(200, { format: fmt, value: this.setValue(path, value, parsed.fade) });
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
            if (p.type === 11) {
              const dev = this.rfDevices.find((d) => d.uid === p.index >> 8);
              return dev && (p.index & 0xff) < 2 ? [-20, -60, 0b0101] : [];
            }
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
