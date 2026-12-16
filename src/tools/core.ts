import { z } from "zod";
import { describeChannel, type ChannelRef } from "../channels.js";
import type { Format } from "../client.js";
import { isDb, numericOptionValue, type Mixer } from "../mixer.js";
import { templateOf } from "../paths.js";
import { sleep, type MeterParam } from "../socket.js";
import {
  autoSnapshot,
  channelRef,
  DESTRUCTIVE,
  fadeSchema,
  formatSchema,
  ok,
  range,
  READ,
  round,
  safe,
  WRITE,
  type ToolContext,
} from "./util.js";

async function colorName(mixer: Mixer, id: unknown): Promise<unknown> {
  const colors = (await mixer.getConsoleInfo()).channelColors;
  return typeof id === "number" && colors?.[id] ? colors[id].name : id;
}

export function registerCoreTools(ctx: ToolContext): void {
  const { server, mixer } = ctx;
  const { readOnly } = mixer.config;

  // ───────────────────────────── Orientation ─────────────────────────────

  server.registerTool(
    "get_status",
    {
      title: "Mixer status",
      description:
        "Start here. Shows whether Mixing Station is connected, which mixer it controls, the channel layout (types, numbers and global indexes used in data paths), valid send destinations, the current scene, and this server's safety settings.",
      annotations: READ,
    },
    safe(async () => {
      const [state, mixerInfo] = await Promise.all([mixer.client.getAppState(), mixer.client.getCurrentMixer()]);
      const connected = state.topState.toLowerCase() === "connected";
      const out: Record<string, unknown> = {
        connected,
        appState: state,
        mixer: mixerInfo ? { manufacturer: mixerInfo.manufacturer, family: mixerInfo.name, model: mixerInfo.currentModel } : null,
        server: {
          url: mixer.config.baseUrl,
          readOnly,
          maxDeltaDbPerWrite: mixer.config.maxDeltaDb ?? null,
          autoSnapshot: mixer.config.autoSnapshot,
          snapshotDir: ctx.snapshots.dir,
        },
      };
      const auth = await mixer.client.getAuthInfo().catch(() => undefined);
      if (auth) out.apiAccess = { roles: auth.roles ?? [], publicMixes: auth.publicMixes ?? [] };
      if (readOnly) {
        out.readOnlyNote =
          "This server is read-only (the default), so tools that change the mixer aren't available. To allow changes, the user must set MS_READONLY=0 in the MCP server's configuration and restart the client.";
      }
      if (!connected) {
        out.hint = "Mixing Station isn't connected to a mixer. Use find_mixers + connect_mixer, or start_offline_mode.";
      } else {
        const [map, targets, scene] = await Promise.all([
          mixer.getChannelMap(),
          mixer.getMixTargets(),
          mixer.client.getValue("show.current").catch(() => undefined),
        ]);
        out.channelLayout = map.info.channelTypes.map((t) => {
          const list = map.channels.filter((c) => c.typeName === t.name);
          return {
            type: t.name,
            shortName: t.shortName,
            count: t.count,
            numbers: range(list, (c) => c.number),
            globalIndexes: range(list, (c) => c.index),
            stereo: t.stereo,
          };
        });
        out.sendDestinations = targets.filter((t) => t.isChannel).map((t) => t.name);
        out.currentScene = scene ?? null;
        const users = await mixer.client.getConsoleUsers().catch(() => []);
        if (users.length) out.mixerUsers = users;
      }
      return ok(out);
    }),
  );

  server.registerTool(
    "list_channels",
    {
      title: "List channels",
      description:
        "Overview of channel strips: label, console name, global index, mute state, fader level (dB) and colour. Filter by type and/or pick specific channels. Faders at the minimum (e.g. -90 dB) are effectively off.",
      inputSchema: {
        type: z.string().optional().describe('Only this channel type, e.g. "Input", "Mix", "DCA" (see get_status)'),
        channels: z.array(channelRef).optional().describe("Only these channels"),
        named_only: z.boolean().default(false).describe("Only channels that have a name set on the console"),
      },
      annotations: READ,
    },
    safe(async ({ type, channels, named_only }) => {
      const map = await mixer.getChannelMap(true);
      let list = channels ? channels.map((c) => map.resolve(c)) : type ? map.ofType(type) : map.channels;
      if (named_only) list = list.filter((c) => c.name);
      const paths = list.flatMap((c) => [`ch.${c.index}.mix.on`, `ch.${c.index}.mix.lvl`, `ch.${c.index}.cfg.color`]);
      const values = await mixer.client.getValues(paths);
      const v = (p: string) => values.get(p)?.value;
      const rows = await Promise.all(
        list.map(async (c) => {
          const on = v(`ch.${c.index}.mix.on`);
          const lvl = v(`ch.${c.index}.mix.lvl`);
          return {
            channel: c.label,
            name: c.name || undefined,
            index: c.index,
            muted: typeof on === "boolean" ? !on : null,
            fader_db: typeof lvl === "number" ? round(lvl) : null,
            color: await colorName(mixer, v(`ch.${c.index}.cfg.color`)),
          };
        }),
      );
      return ok(rows);
    }),
  );

  server.registerTool(
    "get_channel",
    {
      title: "Channel details",
      description:
        "Detailed state of one channel strip: name, colour, mute, fader, pan, solo, trim, EQ/dynamics on-states, sends (level/on per destination), DCA and mute-group membership, plus the list of parameter sections available on it. Pass `sections` (e.g. [\"peq\", \"dyn\"]) to also get every raw parameter in those sections.",
      inputSchema: {
        channel: channelRef,
        sections: z.array(z.string()).optional().describe('Extra sections to dump in full, e.g. ["peq", "dyn", "gate", "preamp"]'),
      },
      annotations: READ,
    },
    safe(async ({ channel, sections }) => {
      const [map, index, targets] = await Promise.all([mixer.getChannelMap(), mixer.getParameterIndex(), mixer.getMixTargets()]);
      const c = map.resolve(channel);
      const prefix = `ch.${c.index}.`;
      const own = index.entries.filter((e) => e.path.startsWith(prefix)).map((e) => e.path.slice(prefix.length));
      const has = new Set(own);

      const summaryKeys = ["cfg.color", "mix.on", "mix.lvl", "mix.pan", "solo", "preamp.trim", "peq.on", "dyn.on", "gate.on", "preamp.hpOn", "preamp.inv"];
      const sendKeys = targets.filter((t) => t.isChannel).flatMap((t) => [`mix.sends.${t.id}.lvl`, `mix.sends.${t.id}.on`]);
      const groupKeys = own.filter((k) => k.startsWith("grp."));
      const wanted = [...summaryKeys, ...sendKeys, ...groupKeys].filter((k) => has.has(k));
      const values = await mixer.client.getValues(wanted.map((k) => prefix + k));
      const v = (k: string) => values.get(prefix + k)?.value;

      const sends = targets
        .filter((t) => t.isChannel && (has.has(`mix.sends.${t.id}.lvl`) || has.has(`mix.sends.${t.id}.on`)))
        .map((t) => {
          const lvl = v(`mix.sends.${t.id}.lvl`);
          return { to: t.name, level_db: typeof lvl === "number" ? round(lvl) : undefined, on: v(`mix.sends.${t.id}.on`) };
        });
      const member = (kind: string) =>
        groupKeys.filter((k) => k.startsWith(`grp.${kind}.`) && v(k) === true).map((k) => Number(k.split(".")[2]) + 1);

      const sectionCounts: Record<string, number> = {};
      for (const k of own) {
        const s = k.split(".")[0]!;
        sectionCounts[s] = (sectionCounts[s] ?? 0) + 1;
      }

      const lvl = v("mix.lvl");
      const out: Record<string, unknown> = {
        channel: c.label,
        name: c.name || undefined,
        index: c.index,
        type: c.typeName,
        stereo: c.stereo,
        color: await colorName(mixer, v("cfg.color")),
        muted: typeof v("mix.on") === "boolean" ? !v("mix.on") : undefined,
        fader_db: typeof lvl === "number" ? round(lvl) : undefined,
        pan: v("mix.pan"),
        solo: v("solo"),
        trim_db: v("preamp.trim"),
        eq_on: v("peq.on"),
        dynamics_on: v("dyn.on"),
        gate_on: v("gate.on"),
        dca: member("dca"),
        mute_groups: member("mute"),
        sends,
        available_sections: sectionCounts,
      };

      if (sections?.length) {
        const extra: Record<string, unknown> = {};
        const keys = own.filter((k) => sections.some((s) => k === s || k.startsWith(`${s}.`)));
        if (keys.length > 400) throw new Error(`Sections contain ${keys.length} parameters; ask for fewer sections`);
        const raw = await mixer.client.getValues(keys.map((k) => prefix + k));
        for (const k of keys) extra[prefix + k] = raw.get(prefix + k)?.value ?? raw.get(prefix + k)?.error;
        out.parameters = extra;
      }
      return ok(out);
    }),
  );

  // ───────────────────────────── Discovery & raw access ─────────────────────────────

  server.registerTool(
    "search_parameters",
    {
      title: "Search parameters",
      description:
        'Find data paths for mixer parameters. Keyword search (e.g. "eq gain", "phantom", "mute group", "reverb decay") returns path templates where {n} is a number (channel index, band, etc.). A path or glob (e.g. "ch.0.peq", "ch.*.gate.on", "fx.rack.0.**") returns concrete paths. Use describe_parameter for ranges and units.',
      inputSchema: {
        query: z.string().min(1),
        limit: z.number().int().min(1).max(200).default(40),
      },
      annotations: READ,
    },
    safe(async ({ query, limit }) => {
      const index = await mixer.getParameterIndex();
      const result: Record<string, unknown> = { totalParameters: index.size, ...index.search(query, limit) };
      // Mixing Station's parameter categories aren't linked to paths in the API, but their
      // descriptions help explain what a section covers.
      const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const cats = await mixer.client.getCategories().catch(() => []);
      const flat: { name: string; description: string }[] = [];
      const walk = (list: typeof cats) => list.forEach((c) => (flat.push({ name: c.name, description: c.description }), walk(c.children)));
      walk(cats);
      const related = flat.filter((c) => words.some((w) => `${c.name} ${c.description}`.toLowerCase().includes(w)));
      if (related.length) result.relatedCategories = related.slice(0, 5);
      return ok(result);
    }),
  );

  server.registerTool(
    "describe_parameter",
    {
      title: "Describe parameter",
      description:
        "Definition of one parameter (type, title, unit, min/max, step, enum options) and its current value in both real units and normalized form. Given a group path instead (e.g. ch.0.peq), lists its children.",
      inputSchema: { path: z.string().min(1).describe("Data path, e.g. ch.0.mix.lvl") },
      annotations: READ,
    },
    safe(async ({ path }) => {
      const index = await mixer.getParameterIndex();
      if (!index.has(path)) {
        const children = index.expand(`${path}.**`, 201);
        if (children.length > 0) {
          return ok({ path, group: true, children: children.slice(0, 200), truncated: children.length > 200 });
        }
        throw new Error(`No parameter "${path}". Use search_parameters to find valid paths.`);
      }
      const [definition, val, normValue] = await Promise.all([
        mixer.getDefinition(path),
        mixer.client.getValue(path, "val"),
        mixer.client.getValue(path, "norm").catch(() => undefined),
      ]);
      const out: Record<string, unknown> = { path, template: templateOf(path), definition, value: val, normalized: normValue };
      if (definition.type === "enum") {
        const kind = await mixer.getEnumKind(path, definition);
        if (kind === "literal") {
          out.enumValues =
            "LITERAL: this parameter stores the number shown in the option name, not the option id (e.g. 4 means 4:1). " +
            "Write numbers (the mixer rounds to the nearest option) or option names; never write the ids.";
          let best: string | undefined;
          let dist = Infinity;
          for (const o of definition.enums ?? []) {
            const n = numericOptionValue(o.name);
            if (n !== undefined && typeof val === "number" && Math.abs(n - val) < dist) [best, dist] = [o.name, Math.abs(n - val)];
          }
          if (best) out.valueName = best;
        } else {
          out.enumValues = "The value is the option id. set_parameters also accepts the option name.";
          const name = definition.enums?.find((e) => e.id === val)?.name;
          if (name) out.valueName = name;
        }
      }
      return ok(out);
    }),
  );

  server.registerTool(
    "get_parameters",
    {
      title: "Get parameters",
      description:
        'Read one or more parameters by data path. Paths may contain globs: "*" matches one segment, "**" any number (e.g. "ch.*.mix.lvl" = every fader). At most 500 values.',
      inputSchema: {
        paths: z.array(z.string().min(1)).min(1),
        format: formatSchema,
      },
      annotations: READ,
    },
    safe(async ({ paths, format }) => {
      const expanded = await mixer.expandPaths(paths);
      const values = await mixer.client.getValues(expanded, format as Format);
      const result: Record<string, unknown> = {};
      const errors: Record<string, string> = {};
      for (const p of expanded) {
        const r = values.get(p);
        if (r?.error !== undefined) errors[p] = r.error;
        else result[p] = r?.value;
      }
      return ok({ format, values: result, ...(Object.keys(errors).length ? { errors } : {}) });
    }),
  );

  server.registerTool(
    "watch_parameters",
    {
      title: "Watch parameters",
      description:
        'Subscribe to parameters for a while and report every change (e.g. to see what someone is adjusting on the desk, or wait for a scene change). Pattern uses "*" wildcards, e.g. "ch.*.mix.lvl" or "show.*". Returns the starting values count and a timeline of changes.',
      inputSchema: {
        pattern: z.string().min(1),
        duration_ms: z.number().int().min(100).max(60_000).default(5000),
        format: formatSchema,
        include_initial: z.boolean().default(false).describe("Also return the value of every matched parameter at the start"),
      },
      annotations: READ,
    },
    safe(async ({ pattern, duration_ms, format, include_initial }) => {
      const { initial, changes } = await mixer.socket.watch(pattern, format as Format, duration_ms);
      return ok({
        pattern,
        durationMs: duration_ms,
        matchedParameters: initial.size,
        changes,
        ...(include_initial ? { initial: Object.fromEntries(initial) } : {}),
      });
    }),
  );

  // ───────────────────────────── Metering ─────────────────────────────

  server.registerTool(
    "get_meters",
    {
      title: "Read meters",
      description:
        "Sample signal levels for a short time and report per-channel peak and average (dB, as Mixing Station reports them; around -90/-100 means silence). With dynamics=true also reports gate and compressor gain reduction. Use to answer 'is anything clipping?', 'is there signal on channel 5?', 'which channels are active?'.",
      inputSchema: {
        channels: z.array(channelRef).optional().describe("Channels to meter (default: all)"),
        type: z.string().optional().describe('Only this channel type, e.g. "Input"'),
        duration_ms: z.number().int().min(100).max(10_000).default(1000),
        dynamics: z.boolean().default(false),
        active_only: z.boolean().default(false).describe("Only return channels whose peak is above -80 dB"),
      },
      annotations: READ,
    },
    safe(async ({ channels, type, duration_ms, dynamics, active_only }) => {
      const map = await mixer.getChannelMap();
      const list = channels ? channels.map((c) => map.resolve(c)) : type ? map.ofType(type) : map.channels;
      const params: MeterParam[] = list.map((c) => ({ type: dynamics ? 1 : 0, index: c.index }));
      const frames = await mixer.socket.sampleMeters(params, duration_ms, 50);
      const info = await mixer.getConsoleInfo();

      const rows = list.map((c, i) => {
        const fs = frames[i] ?? [];
        if (fs.length === 0 || fs[0]!.length === 0) return { channel: c.label, name: c.name || undefined, frames: 0 };
        // Level values come first: 1 (mono) or 2 (stereo). With dynamics there are 4 more.
        const nLevels = dynamics ? fs[0]!.length - 4 : fs[0]!.length;
        const levels = fs.map((f) => f.slice(0, Math.max(1, nLevels)));
        const maxPerFrame = levels.map((l) => Math.max(...l));
        const row: Record<string, unknown> = {
          channel: c.label,
          name: c.name || undefined,
          peak_db: round(Math.max(...maxPerFrame)),
          avg_db: round(maxPerFrame.reduce((a, b) => a + b, 0) / maxPerFrame.length),
        };
        if (nLevels === 2) {
          row.peak_left_db = round(Math.max(...levels.map((l) => l[0]!)));
          row.peak_right_db = round(Math.max(...levels.map((l) => l[1]!)));
        }
        if (dynamics && nLevels >= 1) {
          const dyn = fs.map((f) => f.slice(nLevels));
          // Gain reduction is negative dB; values at the meter floor mean "no reading" (e.g. dynamics off).
          const gr = (k: number) => {
            const v = Math.min(...dyn.map((d) => d[k] ?? 0));
            return v <= -80 ? null : round(v);
          };
          row.gate_gr_db = gr(1);
          row.comp_gr_db = gr(3);
        }
        return row;
      });
      const filtered = active_only ? rows.filter((r) => typeof r.peak_db === "number" && (r.peak_db as number) > -80) : rows;
      return ok({
        durationMs: duration_ms,
        dbfsOffset: info.dbfsOffset ?? null,
        channels: filtered,
      });
    }),
  );

  server.registerTool(
    "get_rta",
    {
      title: "Read RTA",
      description:
        "Sample the real-time analyser (frequency spectrum) and return each band's frequency and level (peak and average, dB). The RTA source is whatever is set on the mixer (parameter rta.src; change it with set_parameters).",
      inputSchema: { duration_ms: z.number().int().min(100).max(10_000).default(1000) },
      annotations: READ,
    },
    safe(async ({ duration_ms }) => {
      const info = await mixer.getConsoleInfo();
      const [frames] = await mixer.socket.sampleMeters([{ type: 10, index: 0 }], duration_ms, 50);
      const srcDef = await mixer.getDefinition("rta.src").catch(() => undefined);
      const src = await mixer.client.getValue("rta.src").catch(() => undefined);
      const freqs = info.rtaFrequencies ?? [];
      const fs = frames ?? [];
      const bands = (fs[0] ?? []).map((_, b) => {
        const vals = fs.map((f) => f[b] ?? -100);
        return {
          hz: freqs[b] !== undefined ? round(freqs[b]!, 0) : null,
          peak_db: round(Math.max(...vals)),
          avg_db: round(vals.reduce((a, c) => a + c, 0) / vals.length),
        };
      });
      return ok({ source: srcDef?.enums?.find((e) => e.id === src)?.name ?? src, frames: fs.length, bands });
    }),
  );

  // ───────────────────────────── Scenes ─────────────────────────────

  async function sceneList() {
    const index = await mixer.getParameterIndex();
    const paths = index.expand("show.items.*.name", 2000).sort((a, b) => Number(a.split(".")[2]) - Number(b.split(".")[2]));
    const values = await mixer.client.getValues(paths);
    return paths.map((p) => ({ idx: Number(p.split(".")[2]), name: String(values.get(p)?.value ?? "") }));
  }

  server.registerTool(
    "list_scenes",
    {
      title: "List scenes",
      description: "List the mixer's stored scenes (number and name) and which one is current.",
      inputSchema: { include_empty: z.boolean().default(false).describe("Also list empty scene slots") },
      annotations: READ,
    },
    safe(async ({ include_empty }) => {
      const [list, currentIdx, current] = await Promise.all([
        sceneList(),
        mixer.client.getValue("show.currentIdx"),
        mixer.client.getValue("show.current"),
      ]);
      return ok({
        current: { number: typeof currentIdx === "number" ? currentIdx + 1 : null, label: current },
        scenes: list.filter((s) => include_empty || s.name).map((s) => ({ number: s.idx + 1, name: s.name })),
      });
    }),
  );

  // ───────────────────────────── Writes ─────────────────────────────

  if (readOnly) return;

  server.registerTool(
    "set_parameters",
    {
      title: "Set parameters",
      description:
        'Set one or more parameters by data path. Values are checked against each parameter\'s definition first (range, type); if any is invalid nothing is changed. Enum parameters accept option names ("Red") or ids, except "literal" enums (see describe_parameter; e.g. SQ compressor ratio) which take the number shown (4 = 4:1). Booleans accept true/false/"on"/"off". Returns previous and applied values (the mixer may round to its own resolution).',
      inputSchema: {
        changes: z
          .array(z.object({ path: z.string().min(1), value: z.union([z.number(), z.string(), z.boolean()]) }))
          .min(1)
          .max(200),
        format: formatSchema,
        fade_ms: fadeSchema,
      },
      annotations: WRITE,
    },
    safe(async ({ changes, format, fade_ms }) => ok(await mixer.write(changes, { format: format as Format, fadeMs: fade_ms }))),
  );

  async function levelChange(path: string, db: number | undefined, delta: number | undefined) {
    if ((db === undefined) === (delta === undefined)) throw new Error("Give exactly one of `db` or `delta_db`");
    const def = await mixer.getDefinition(path);
    if (!isDb(def)) throw new Error(`${path} is not a dB parameter`);
    let target = db ?? ((await mixer.client.getValue(path, "val")) as number) + delta!;
    let clamped = false;
    if (def.min !== undefined && target < def.min) [target, clamped] = [def.min, true];
    if (def.max !== undefined && target > def.max) [target, clamped] = [def.max, true];
    return { target, clamped };
  }

  const levelArgs = {
    db: z.number().optional().describe("Absolute level in dB (the minimum, e.g. -90, means off)"),
    delta_db: z.number().optional().describe("Relative change in dB, e.g. +3 or -6"),
    fade_ms: fadeSchema,
  };

  server.registerTool(
    "set_fader",
    {
      title: "Set fader",
      description:
        "Set the main fader level of one or more channels (inputs, mixes, groups, main, DCAs…), either absolutely (db) or relatively (delta_db), instantly or as a timed fade (fade_ms). Values are clamped to the fader's range.",
      inputSchema: { channels: z.array(channelRef).min(1), ...levelArgs },
      annotations: { ...WRITE, idempotentHint: false },
    },
    safe(async ({ channels, db, delta_db, fade_ms }) => {
      const map = await mixer.getChannelMap();
      const resolved = channels.map((c) => map.resolve(c as ChannelRef));
      const plans = await Promise.all(resolved.map((c) => levelChange(`ch.${c.index}.mix.lvl`, db, delta_db)));
      const results = await mixer.write(
        resolved.map((c, i) => ({ path: `ch.${c.index}.mix.lvl`, value: plans[i]!.target })),
        { fadeMs: fade_ms },
      );
      return ok(
        results.map((r, i) => ({
          channel: describeChannel(resolved[i]!),
          previous_db: typeof r.previous === "number" ? round(r.previous) : r.previous,
          applied_db: typeof r.applied === "number" ? round(r.applied, 2) : r.applied,
          ...(plans[i]!.clamped ? { clamped: true } : {}),
          ...(fade_ms ? { fade_ms } : {}),
        })),
      );
    }),
  );

  server.registerTool(
    "set_mute",
    {
      title: "Mute / unmute",
      description: "Mute or unmute one or more channels.",
      inputSchema: { channels: z.array(channelRef).min(1), muted: z.boolean() },
      annotations: WRITE,
    },
    safe(async ({ channels, muted }) => {
      const map = await mixer.getChannelMap();
      const resolved = channels.map((c) => map.resolve(c as ChannelRef));
      // Mixing Station models mute as the channel's "on" switch: on=true means unmuted.
      const results = await mixer.write(resolved.map((c) => ({ path: `ch.${c.index}.mix.on`, value: !muted })));
      return ok(
        results.map((r, i) => ({
          channel: describeChannel(resolved[i]!),
          muted: r.applied === false,
          was_muted: r.previous === false,
        })),
      );
    }),
  );

  server.registerTool(
    "set_send",
    {
      title: "Set send",
      description:
        'Set the level and/or on-state of a channel\'s send to a destination bus (Mix/aux, FX send, matrix, group). Destination is e.g. "Mix 3", 3 (= Mix 3), "FX Send 1", or the bus name ("Drummer IEM"). See get_status for valid destinations.',
      inputSchema: {
        channel: channelRef,
        destination: channelRef,
        ...levelArgs,
        on: z.boolean().optional().describe("Turn the send on/off"),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    safe(async ({ channel, destination, db, delta_db, on, fade_ms }) => {
      if (db === undefined && delta_db === undefined && on === undefined) throw new Error("Give db, delta_db and/or on");
      const [map, targets, index] = await Promise.all([mixer.getChannelMap(), mixer.getMixTargets(), mixer.getParameterIndex()]);
      const src = map.resolve(channel as ChannelRef);
      const { target, channel: dest } = map.resolveSendTarget(destination as ChannelRef, targets);
      const base = `ch.${src.index}.mix.sends.${target.id}`;
      const changes: { path: string; value: unknown }[] = [];
      let clamped = false;
      if (db !== undefined || delta_db !== undefined) {
        if (!index.has(`${base}.lvl`)) throw new Error(`${describeChannel(src)} has no send level to ${target.name}`);
        const plan = await levelChange(`${base}.lvl`, db, delta_db);
        clamped = plan.clamped;
        changes.push({ path: `${base}.lvl`, value: plan.target });
      }
      if (on !== undefined) {
        if (!index.has(`${base}.on`)) throw new Error(`${describeChannel(src)} has no send on/off to ${target.name}`);
        changes.push({ path: `${base}.on`, value: on });
      }
      const results = await mixer.write(changes, { fadeMs: fade_ms });
      return ok({
        channel: describeChannel(src),
        destination: describeChannel(dest),
        results,
        ...(clamped ? { clamped: true } : {}),
      });
    }),
  );

  server.registerTool(
    "recall_scene",
    {
      title: "Recall scene",
      description:
        "Recall a stored scene on the mixer, by number (as shown by list_scenes) or name. This changes many settings at once and can open muted mics. Ask the user to approve the exact scene in chat first; without `confirm` the call is refused. Waits for the recall to finish and reports the new current scene.",
      inputSchema: {
        scene: z.union([z.number().int().min(1), z.string().min(1)]).describe("Scene number (1-based) or exact name"),
        confirm: z
          .string()
          .optional()
          .describe("The scene's exact name, given only after the user approved recalling that scene in chat"),
      },
      annotations: DESTRUCTIVE,
    },
    safe(async ({ scene, confirm }) => {
      const list = await sceneList();
      let idx: number;
      if (typeof scene === "number" || /^\d+$/.test(scene)) {
        idx = Number(scene) - 1;
        if (!list.some((s) => s.idx === idx)) throw new Error(`Scene ${scene} does not exist`);
      } else {
        const want = scene.trim().toLowerCase();
        const matches = list.filter((s) => s.name.toLowerCase() === want);
        if (matches.length !== 1) {
          throw new Error(
            matches.length ? `Several scenes are named "${scene}": ${matches.map((m) => m.idx + 1).join(", ")}` : `No scene named "${scene}"`,
          );
        }
        idx = matches[0]!.idx;
      }
      mixer.assertWritable();
      const name = list.find((s) => s.idx === idx)?.name.trim() || `Scene ${idx + 1}`;
      if (confirm?.trim().toLowerCase() !== name.toLowerCase()) {
        throw new Error(
          `Recalling scene ${idx + 1} "${name}" replaces the whole mix and can open muted mics. Ask the user to approve this exact scene in chat, then call again with confirm: "${name}".`,
        );
      }
      const snapshot = await autoSnapshot(ctx, `recalling scene ${idx + 1}`);
      await mixer.write([{ path: "show.load", value: idx }]);
      const deadline = Date.now() + 15_000;
      let state = await mixer.client.getAppState();
      let current = await mixer.client.getValue("show.currentIdx");
      while ((current !== idx || state.state.toLowerCase().includes("scene")) && Date.now() < deadline) {
        await sleep(200);
        [state, current] = await Promise.all([mixer.client.getAppState(), mixer.client.getValue("show.currentIdx")]);
      }
      const label = await mixer.client.getValue("show.current");
      if (current !== idx) throw new Error(`Recall requested, but the current scene is still "${label}" after 15 s`);
      return ok({ recalled: { number: idx + 1, label }, appState: state, ...(snapshot ? { safetySnapshot: snapshot } : {}) });
    }),
  );
}
