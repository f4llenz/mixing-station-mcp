/**
 * Mixer: the shared state behind all tools. Wraps the HTTP and WebSocket clients, caches the
 * console layout, path index and parameter definitions, and funnels every write through one
 * place that applies type coercion and the safety settings.
 */
import { ChannelMap, type ChannelInfo } from "./channels.js";
import {
  MixingStationClient,
  type ChannelAddress,
  type ConsoleInfo,
  type Definition,
  type Format,
  type MixTarget,
} from "./client.js";
import type { Config } from "./config.js";
import { ParameterIndex, templateOf } from "./paths.js";
import { MsSocket, sleep } from "./socket.js";

/** Channel names change rarely; re-read them at most this often. */
const CHANNEL_MAP_TTL_MS = 10_000;
/** Layout (channel types, send targets) is refreshed at least this often, or on a config-change event. */
const LAYOUT_TTL_MS = 30_000;
/** The parameter tree is large; refresh it at most this often unless invalidated. */
const INDEX_TTL_MS = 5 * 60_000;

export interface WriteRequest {
  path: string;
  value: unknown;
}

export interface WriteOptions {
  format?: Format;
  /** Move to the new value gradually over this many milliseconds. */
  fadeMs?: number;
}

export interface WriteResult {
  path: string;
  title?: string;
  unit?: string;
  previous?: unknown;
  requested: unknown;
  applied: unknown;
  /** For enum parameters: the option name of the applied value. */
  appliedName?: string;
  fadeMs?: number;
  warning?: string;
}

/** How an enum parameter's value relates to its options. */
export type EnumKind = "id" | "literal";

interface PlannedWrite extends WriteResult {
  value: unknown;
  format: Format;
  def: Definition;
  enumKind?: EnumKind;
}

const NUMERIC_NAME = /^\s*([-+]?\d+(?:\.\d+)?)\s*(?::\s*1)?\s*[a-z%]*\.?\s*$/i;

/** "3:1" → 3, "4" → 4, "10 ms" → 10; anything else → undefined. */
export function numericOptionValue(name: string): number | undefined {
  const m = NUMERIC_NAME.exec(name);
  return m ? Number(m[1]) : undefined;
}

export class Mixer {
  readonly client: MixingStationClient;
  readonly socket: MsSocket;

  private layoutKey?: string;
  private consoleInfo?: { value: ConsoleInfo; at: number };
  private mixTargets?: { value: MixTarget[]; at: number };
  private paramIndex?: { value: ParameterIndex; at: number };
  private channelMap?: { map: ChannelMap; at: number };
  private readonly definitions = new Map<string, Definition>();
  private readonly enumKinds = new Map<string, EnumKind>();
  /**
   * Fades this server started, by path. Mixing Station can't interrupt a running fade: later
   * writes to the same parameter (instant or faded) are overridden as the fade continues to its
   * target. So writes to a path with a running fade are refused until it finishes.
   */
  private readonly fades = new Map<string, { until: number; target: unknown }>();

  constructor(readonly config: Config) {
    this.client = new MixingStationClient({
      baseUrl: config.baseUrl,
      timeoutMs: config.timeoutMs,
      user: config.user,
      password: config.password,
    });
    this.socket = new MsSocket(this.client.wsUrl, {
      timeoutMs: config.timeoutMs,
      credentials: config.password !== undefined ? { user: config.user ?? "", password: config.password } : undefined,
    });
    // Mixing Station pushes this event when the console's configuration (e.g. bus layout) changes.
    this.socket.onMessage((msg) => {
      if (msg.path === "/console/onConfigChanged") this.invalidateLayout();
    });
  }

  /** Forget everything cached about the console layout and parameters. */
  invalidateLayout(): void {
    this.consoleInfo = undefined;
    this.mixTargets = undefined;
    this.paramIndex = undefined;
    this.channelMap = undefined;
    this.definitions.clear();
    this.enumKinds.clear();
  }

  /** Forget the parameter tree only (e.g. after IDCAs are added or removed). */
  invalidateParameters(): void {
    this.paramIndex = undefined;
  }

  /**
   * Drop cached layout data if Mixing Station has switched to a different mixer/model.
   * Cheap (one request) so it is called at the start of anything that uses the caches.
   */
  private async checkLayout(): Promise<void> {
    const m = await this.client.getCurrentMixer();
    if (!m) {
      this.layoutKey = undefined;
      await this.assertConnected();
      throw new Error("Mixing Station has no mixer selected. Connect it to a mixer first (connect_mixer or start_offline_mode).");
    }
    const key = `${m.consoleId}/${m.currentModel ?? ""}`;
    if (key !== this.layoutKey) {
      this.layoutKey = key;
      this.invalidateLayout();
    }
  }

  async getConsoleInfo(): Promise<ConsoleInfo> {
    await this.checkLayout();
    if (!this.consoleInfo || Date.now() - this.consoleInfo.at > LAYOUT_TTL_MS) {
      this.consoleInfo = { value: await this.client.getConsoleInfo(), at: Date.now() };
    }
    return this.consoleInfo.value;
  }

  async getMixTargets(): Promise<MixTarget[]> {
    await this.checkLayout();
    if (!this.mixTargets || Date.now() - this.mixTargets.at > LAYOUT_TTL_MS) {
      this.mixTargets = { value: await this.client.getMixTargets(), at: Date.now() };
    }
    return this.mixTargets.value;
  }

  async getParameterIndex(): Promise<ParameterIndex> {
    await this.checkLayout();
    if (!this.paramIndex || Date.now() - this.paramIndex.at > INDEX_TTL_MS) {
      this.paramIndex = { value: new ParameterIndex(await this.client.getPathTree()), at: Date.now() };
    }
    return this.paramIndex.value;
  }

  async getChannelMap(fresh = false): Promise<ChannelMap> {
    const info = await this.getConsoleInfo();
    if (!fresh && this.channelMap && this.channelMap.map.info === info && Date.now() - this.channelMap.at < CHANNEL_MAP_TTL_MS) {
      return this.channelMap.map;
    }
    const paths = Array.from({ length: info.totalChannels }, (_, i) => `ch.${i}.cfg.name`);
    const values = await this.client.getValues(paths);
    const names = paths.map((p) => {
      const v = values.get(p)?.value;
      return typeof v === "string" ? v : "";
    });
    const map = new ChannelMap(info, names);
    this.channelMap = { map, at: Date.now() };
    return map;
  }

  async getDefinition(path: string): Promise<Definition> {
    let def = this.definitions.get(path);
    if (!def) {
      def = await this.client.getDefinition(path);
      this.definitions.set(path, def);
    }
    return def;
  }

  /**
   * Some parameters are defined as enums but store the number the option shows, not its id
   * (on the SQ, compressor ratio: option "3:1" has id 20 but the value is 3). Those are detected
   * by option names that are mostly numbers AND a value that Mixing Station serializes as a
   * decimal ("3.0"); true id-based enums serialize as integers.
   */
  async getEnumKind(path: string, def: Definition): Promise<EnumKind> {
    const key = templateOf(path);
    const cached = this.enumKinds.get(key);
    if (cached) return cached;
    const opts = def.enums ?? [];
    const numeric = opts.filter((o) => numericOptionValue(o.name) !== undefined).length;
    let kind: EnumKind = "id";
    if (opts.length > 0 && numeric >= opts.length / 2) {
      const { decimal } = await this.client.getValueInfo(path, "val");
      if (decimal) kind = "literal";
    }
    this.enumKinds.set(key, kind);
    return kind;
  }

  /** Expand any globs in `paths` against the parameter index. */
  async expandPaths(paths: string[], limit = 500): Promise<string[]> {
    if (!paths.some((p) => p.includes("*"))) return paths;
    const index = await this.getParameterIndex();
    const out: string[] = [];
    for (const p of paths) {
      for (const e of index.expand(p, limit)) {
        out.push(e);
        if (out.length > limit) throw new Error(`Pattern(s) match more than ${limit} parameters; narrow them down`);
      }
    }
    return out;
  }

  async assertConnected(): Promise<void> {
    const s = await this.client.getAppState();
    if (s.topState.toLowerCase() !== "connected") {
      throw new Error(
        `Mixing Station is not connected to a mixer (state: ${s.topState}/${s.state}). Connect it to a mixer first (connect_mixer or start_offline_mode).`,
      );
    }
  }

  assertWritable(): void {
    if (this.config.readOnly) throw new Error("This server is in read-only mode (MS_READONLY); changes are disabled.");
  }

  /** Channel → the {type, offset} address the preset and IDCA endpoints use. */
  static address(c: ChannelInfo): ChannelAddress {
    return { type: c.typeId, offset: c.number - 1 };
  }

  /** {type, offset} address → channel, if it exists on this mixer. */
  static fromAddress(map: ChannelMap, a: ChannelAddress): ChannelInfo | undefined {
    return map.channels.find((c) => c.typeId === a.type && c.number === a.offset + 1);
  }

  /**
   * Convert a user-supplied value to what Mixing Station expects for this parameter.
   * Returns the value and the format to write it in (literal enums addressed by a non-numeric
   * option name, such as "Inf.", are written by position in normalized format).
   */
  coerce(path: string, def: Definition, value: unknown, format: Format, enumKind: EnumKind = "id"): { value: unknown; format: Format } {
    const fail = (msg: string): never => {
      throw new Error(`${path}: ${msg}`);
    };
    if (format === "norm") {
      const n = typeof value === "string" ? Number(value) : value;
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1) fail(`normalized values must be numbers 0–1 (got ${JSON.stringify(value)})`);
      return { value: n, format };
    }
    switch (def.type) {
      case "boolean": {
        if (typeof value === "boolean") return { value, format };
        if (value === 1 || value === 0) return { value: value === 1, format };
        const s = String(value).trim().toLowerCase();
        if (["true", "on", "yes"].includes(s)) return { value: true, format };
        if (["false", "off", "no"].includes(s)) return { value: false, format };
        return fail(`expected true/false (got ${JSON.stringify(value)})`);
      }
      case "enum": {
        const opts = def.enums ?? [];
        const list = opts.map((o) => `"${o.name}"`).join(", ");
        if (enumKind === "literal") {
          if (typeof value === "number" && Number.isFinite(value)) return { value, format };
          const s = String(value).trim();
          const byName = opts.findIndex((o) => o.name.toLowerCase() === s.toLowerCase() || o.name.toLowerCase().replace(/\.$/, "") === s.toLowerCase());
          if (byName >= 0) {
            const num = numericOptionValue(opts[byName]!.name);
            if (num !== undefined) return { value: num, format };
            // Non-numeric option (e.g. "Inf."): select it by its position in normalized form.
            return { value: opts.length > 1 ? byName / (opts.length - 1) : 0, format: "norm" };
          }
          const num = numericOptionValue(s);
          if (num !== undefined) return { value: num, format };
          return fail(`expected a number (the mixer rounds to the nearest option) or one of ${list} (got ${JSON.stringify(value)})`);
        }
        if (typeof value === "number" && opts.some((o) => o.id === value)) return { value, format };
        const s = String(value).trim().toLowerCase();
        const byName = opts.filter((o) => o.name.toLowerCase() === s);
        if (byName.length === 1) return { value: byName[0]!.id, format };
        if (byName.length > 1) {
          return fail(`several options are named "${value}" (ids ${byName.map((o) => o.id).join(", ")}); pass the id`);
        }
        if (/^-?\d+$/.test(s) && opts.some((o) => o.id === Number(s))) return { value: Number(s), format };
        return fail(`expected one of ${opts.map((o) => `"${o.name}" (${o.id})`).join(", ")} (got ${JSON.stringify(value)})`);
      }
      case "float":
      case "integer":
      case "int":
      case "long":
      case "double": {
        const n = typeof value === "string" ? Number(value.trim()) : value;
        if (typeof n !== "number" || !Number.isFinite(n)) return fail(`expected a number (got ${JSON.stringify(value)})`);
        if (def.min !== undefined && n < def.min) fail(`${n}${def.unit ?? ""} is below the minimum ${def.min}${def.unit ?? ""}`);
        if (def.max !== undefined && n > def.max) fail(`${n}${def.unit ?? ""} is above the maximum ${def.max}${def.unit ?? ""}`);
        return { value: def.type === "float" || def.type === "double" ? n : Math.round(n), format };
      }
      case "string": {
        const str = String(value);
        for (const c of def.constraints ?? []) {
          const max = /max(?:imum)? length (\d+)/i.exec(c);
          if (max && str.length > Number(max[1])) fail(`"${str}" is too long (${c}; ${str.length} characters)`);
          if (/ascii/i.test(c) && !/^[\x20-\x7e]*$/.test(str)) fail(`"${str}" must be plain ASCII text`);
        }
        return { value: str, format };
      }
      default:
        return { value, format };
    }
  }

  /**
   * Validate every write first (types, ranges, safety limits), then apply them in order.
   * If any write fails validation, nothing is changed.
   */
  async write(requests: WriteRequest[], options: WriteOptions | Format = {}): Promise<WriteResult[]> {
    const { format = "val", fadeMs } = typeof options === "string" ? { format: options } : options;
    this.assertWritable();
    if (requests.length === 0) return [];
    await this.assertConnected();

    const now = Date.now();
    for (const r of requests) {
      const fade = this.fades.get(r.path);
      if (fade && fade.until > now) {
        throw new Error(
          `${r.path} is still fading to ${JSON.stringify(fade.target)} for another ${((fade.until - now) / 1000).toFixed(1)} s. ` +
            `Mixing Station can't interrupt a running fade (a new value would be overridden), so nothing was changed. ` +
            `Wait for it to finish, or use set_mute to silence the channel immediately.`,
        );
      }
    }

    const planned: PlannedWrite[] = [];
    for (const r of requests) {
      const def = await this.getDefinition(r.path);
      const enumKind = def.type === "enum" ? await this.getEnumKind(r.path, def) : undefined;
      const coerced = this.coerce(r.path, def, r.value, format, enumKind);
      let previous: unknown;
      if (this.config.maxDeltaDb !== undefined && isDb(def)) {
        const target = coerced.format === "norm" ? await this.client.convert(r.path, "ntov", coerced.value as number) : (coerced.value as number);
        previous = await this.client.getValue(r.path, "val");
        const delta = Math.abs(target - (previous as number));
        if (delta > this.config.maxDeltaDb + 1e-6) {
          throw new Error(
            `${r.path}: change of ${delta.toFixed(1)} dB (${fmt(previous)} → ${fmt(target)}) exceeds the ${this.config.maxDeltaDb} dB limit per write (MS_MAX_DELTA_DB). Make the change in smaller steps.`,
          );
        }
        if (coerced.format !== "val") previous = undefined; // re-read in the write's own format below
      }
      planned.push({
        path: r.path,
        title: def.title,
        unit: def.unit?.trim() || undefined,
        previous,
        requested: r.value,
        applied: undefined,
        value: coerced.value,
        format: coerced.format,
        def,
        enumKind,
        ...(fadeMs ? { fadeMs } : {}),
      });
    }

    const results: WriteResult[] = [];
    for (const p of planned) {
      if (p.previous === undefined) {
        const readFormat = p.enumKind === "literal" ? "val" : p.format;
        p.previous = await this.client.getValue(p.path, readFormat).catch(() => undefined);
      }
      try {
        p.applied = await this.client.setValue(p.path, p.value, p.format, fadeMs);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const done = results.length
          ? ` Already applied before the failure: ${results.map((r) => `${r.path} = ${JSON.stringify(r.applied)} (was ${JSON.stringify(r.previous)})`).join("; ")}.`
          : " Nothing was changed.";
        const skipped = planned.length - results.length - 1;
        throw new Error(`Mixer rejected ${p.path} = ${JSON.stringify(p.value)}: ${msg}.${done}${skipped > 0 ? ` ${skipped} later change(s) were not attempted.` : ""}`);
      }
      process.stderr.write(
        `[mixing-station-mcp] set ${p.path} = ${JSON.stringify(p.applied)} (${p.format}${fadeMs ? `, fade ${fadeMs} ms` : ""}, was ${JSON.stringify(p.previous)})\n`,
      );
      if (fadeMs && fadeMs > 0) this.fades.set(p.path, { until: Date.now() + fadeMs + 150, target: p.applied });
      await this.checkEnumWrite(p);
      const { value: _v, format: _f, def: _d, enumKind: _k, ...result } = p;
      results.push(result);
    }
    return results;
  }

  /** After an enum write, name the applied option and flag a mismatch with what was asked for. */
  private async checkEnumWrite(p: PlannedWrite): Promise<void> {
    if (p.def.type !== "enum") return;
    const opts = p.def.enums ?? [];
    if (p.enumKind === "literal") {
      const applied = p.format === "norm" ? await this.client.getValue(p.path, "val").catch(() => p.applied) : p.applied;
      p.applied = applied;
      if (typeof applied === "number") {
        // Name the option whose number is closest to the stored value.
        let best: string | undefined;
        let bestDist = Infinity;
        for (const o of opts) {
          const n = numericOptionValue(o.name);
          if (n !== undefined && Math.abs(n - applied) < bestDist) [best, bestDist] = [o.name, Math.abs(n - applied)];
        }
        if (p.format === "norm") best = opts[Math.round((p.value as number) * (opts.length - 1))]?.name ?? best;
        if (best) p.appliedName = best;
      }
      return;
    }
    if (p.format !== "val") return;
    const name = opts.find((o) => o.id === p.applied)?.name;
    if (name) p.appliedName = name;
    if (p.applied !== p.value) {
      const wanted = opts.find((o) => o.id === p.value)?.name;
      p.warning = `Requested ${wanted ? `"${wanted}" (${JSON.stringify(p.value)})` : JSON.stringify(p.value)} but the mixer stored ${name ? `"${name}" (${JSON.stringify(p.applied)})` : JSON.stringify(p.applied)}.`;
    }
  }

  /** Wait for an MS Scene / preset recall to finish; returns any errors the app reported. */
  async waitForPresetRecall(timeoutMs = 30_000): Promise<{ finished: boolean; errors: Record<string, unknown> }> {
    const deadline = Date.now() + timeoutMs;
    await sleep(150);
    let finished = false;
    while (Date.now() < deadline) {
      const [preset, app] = await Promise.all([this.client.getPresetState(), this.client.getAppState()]);
      const busy = (preset.state && preset.state.toLowerCase() !== "idle") || app.state.toLowerCase().includes("scene");
      if (!busy) {
        finished = true;
        break;
      }
      await sleep(200);
    }
    const errors = await this.client.getPresetLastError().catch(() => ({}));
    return { finished, errors: errors ?? {} };
  }

  close(): void {
    this.socket.close();
  }
}

export function isDb(def: Definition): boolean {
  return (def.unit ?? "").trim().toLowerCase() === "db";
}

function fmt(v: unknown): string {
  return typeof v === "number" ? `${Math.round(v * 10) / 10} dB` : String(v);
}
