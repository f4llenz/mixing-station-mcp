/**
 * Mixer: the shared state behind all tools. Wraps the HTTP and WebSocket clients, caches the
 * console layout, path index and parameter definitions, and funnels every write through one
 * place that applies type coercion and the safety settings.
 */
import { ChannelMap } from "./channels.js";
import {
  MixingStationClient,
  type ConsoleInfo,
  type Definition,
  type Format,
  type MixTarget,
} from "./client.js";
import type { Config } from "./config.js";
import { ParameterIndex } from "./paths.js";
import { MsSocket } from "./socket.js";

/** Channel names change rarely; re-read them at most this often. */
const CHANNEL_MAP_TTL_MS = 10_000;

export interface WriteRequest {
  path: string;
  value: unknown;
}

export interface WriteResult {
  path: string;
  title?: string;
  unit?: string;
  previous?: unknown;
  requested: unknown;
  applied: unknown;
}

export class Mixer {
  readonly client: MixingStationClient;
  readonly socket: MsSocket;

  private layoutKey?: string;
  private consoleInfo?: ConsoleInfo;
  private mixTargets?: MixTarget[];
  private paramIndex?: ParameterIndex;
  private channelMap?: { map: ChannelMap; at: number };
  private readonly definitions = new Map<string, Definition>();

  constructor(readonly config: Config) {
    this.client = new MixingStationClient({
      baseUrl: config.baseUrl,
      timeoutMs: config.timeoutMs,
      user: config.user,
      password: config.password,
    });
    this.socket = new MsSocket(this.client.wsUrl, config.timeoutMs);
  }

  /**
   * Drop cached layout data if Mixing Station has switched to a different mixer/model.
   * Cheap (one request) so it is called at the start of anything that uses the caches.
   */
  private async checkLayout(): Promise<void> {
    const m = await this.client.getCurrentMixer();
    const key = `${m.consoleId}/${m.currentModel ?? ""}`;
    if (key !== this.layoutKey) {
      this.layoutKey = key;
      this.consoleInfo = undefined;
      this.mixTargets = undefined;
      this.paramIndex = undefined;
      this.channelMap = undefined;
      this.definitions.clear();
    }
  }

  async getConsoleInfo(): Promise<ConsoleInfo> {
    await this.checkLayout();
    this.consoleInfo ??= await this.client.getConsoleInfo();
    return this.consoleInfo;
  }

  async getMixTargets(): Promise<MixTarget[]> {
    await this.checkLayout();
    this.mixTargets ??= await this.client.getMixTargets();
    return this.mixTargets;
  }

  async getParameterIndex(): Promise<ParameterIndex> {
    await this.checkLayout();
    this.paramIndex ??= new ParameterIndex(await this.client.getPathTree());
    return this.paramIndex;
  }

  async getChannelMap(fresh = false): Promise<ChannelMap> {
    const info = await this.getConsoleInfo();
    if (!fresh && this.channelMap && Date.now() - this.channelMap.at < CHANNEL_MAP_TTL_MS) return this.channelMap.map;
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
        `Mixing Station is not connected to a mixer (state: ${s.topState}/${s.state}). Connect it to a mixer in the app first.`,
      );
    }
  }

  /** Convert a user-supplied value to what Mixing Station expects for this parameter. */
  coerce(path: string, def: Definition, value: unknown, format: Format): unknown {
    const fail = (msg: string): never => {
      throw new Error(`${path}: ${msg}`);
    };
    if (format === "norm") {
      const n = typeof value === "string" ? Number(value) : value;
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1) fail(`normalized values must be numbers 0–1 (got ${JSON.stringify(value)})`);
      return n;
    }
    switch (def.type) {
      case "boolean": {
        if (typeof value === "boolean") return value;
        if (value === 1 || value === 0) return value === 1;
        const s = String(value).trim().toLowerCase();
        if (["true", "on", "yes"].includes(s)) return true;
        if (["false", "off", "no"].includes(s)) return false;
        return fail(`expected true/false (got ${JSON.stringify(value)})`);
      }
      case "enum": {
        const opts = def.enums ?? [];
        if (typeof value === "number" && opts.some((o) => o.id === value)) return value;
        const s = String(value).trim().toLowerCase();
        const byName = opts.find((o) => o.name.toLowerCase() === s);
        if (byName) return byName.id;
        if (/^-?\d+$/.test(s) && opts.some((o) => o.id === Number(s))) return Number(s);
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
        return def.type === "float" || def.type === "double" ? n : Math.round(n);
      }
      case "string": {
        const str = String(value);
        for (const c of def.constraints ?? []) {
          const max = /max(?:imum)? length (\d+)/i.exec(c);
          if (max && str.length > Number(max[1])) fail(`"${str}" is too long (${c}; ${str.length} characters)`);
          if (/ascii/i.test(c) && !/^[\x20-\x7e]*$/.test(str)) fail(`"${str}" must be plain ASCII text`);
        }
        return str;
      }
      default:
        return value;
    }
  }

  /**
   * Validate every write first (types, ranges, safety limits), then apply them in order.
   * If any write fails validation, nothing is changed.
   */
  async write(requests: WriteRequest[], format: Format = "val"): Promise<WriteResult[]> {
    if (this.config.readOnly) throw new Error("This server is in read-only mode (MS_READONLY); writes are disabled.");
    if (requests.length === 0) return [];
    await this.assertConnected();

    const planned: (WriteResult & { coerced: unknown })[] = [];
    for (const r of requests) {
      const def = await this.getDefinition(r.path);
      const coerced = this.coerce(r.path, def, r.value, format);
      let previous: unknown;
      if (this.config.maxDeltaDb !== undefined && isDb(def)) {
        if (format === "norm") {
          throw new Error(`${r.path}: use format "val" (dB) for level changes while MS_MAX_DELTA_DB is set`);
        }
        previous = await this.client.getValue(r.path, "val");
        const delta = Math.abs((coerced as number) - (previous as number));
        if (delta > this.config.maxDeltaDb + 1e-6) {
          throw new Error(
            `${r.path}: change of ${delta.toFixed(1)} dB (${fmt(previous)} → ${fmt(coerced)}) exceeds the ${this.config.maxDeltaDb} dB limit per write (MS_MAX_DELTA_DB). Make the change in smaller steps.`,
          );
        }
      }
      planned.push({ path: r.path, title: def.title, unit: def.unit?.trim() || undefined, previous, requested: r.value, coerced, applied: undefined });
    }

    const results: WriteResult[] = [];
    for (const p of planned) {
      if (p.previous === undefined) p.previous = await this.client.getValue(p.path, format).catch(() => undefined);
      try {
        p.applied = await this.client.setValue(p.path, p.coerced, format);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const done = results.length
          ? ` Already applied before the failure: ${results.map((r) => `${r.path} = ${JSON.stringify(r.applied)} (was ${JSON.stringify(r.previous)})`).join("; ")}.`
          : " Nothing was changed.";
        const skipped = planned.length - results.length - 1;
        throw new Error(`Mixer rejected ${p.path} = ${JSON.stringify(p.coerced)}: ${msg}.${done}${skipped > 0 ? ` ${skipped} later change(s) were not attempted.` : ""}`);
      }
      process.stderr.write(`[mixing-station-mcp] set ${p.path} = ${JSON.stringify(p.applied)} (${format}, was ${JSON.stringify(p.previous)})\n`);
      const { coerced: _c, ...result } = p;
      results.push(result);
    }
    return results;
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
