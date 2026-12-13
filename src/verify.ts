/**
 * Verify a snapshot restore and fix what Mixing Station's scene apply left out.
 *
 * Observed on an offline SQ-6: /app/presets/scenes/apply leaves insert on-switches
 * (ch.N.insX.0.on) unset and can put EQ bands into different slots. This compares a fresh
 * capture with the snapshot (for the restored channels/sections), maps each differing value to
 * its data path, and writes it directly.
 */
import type { ChannelMap } from "./channels.js";
import type { MsScene } from "./client.js";
import { Mixer } from "./mixer.js";

/** Scene data section → preset scope name (SQ naming; unknown sections follow "all sections"). */
const SECTION_SCOPES: Record<string, string> = {
  insert: "Insert (FX)",
  insertRoute: "Insert Routing",
  cfg: "Config",
  eq: "EQ",
  eqMisc: "EQ",
  dyn: "Dyn",
  dynMisc: "Dyn",
  gate: "Gate",
  sends: "Sends",
  main: "Main",
  routing: "Routing",
  delay: "Delay",
  name: "Name",
  headamp: "Headamp",
};

/** Alternative path prefixes for scene sections whose data paths use another name. */
const SECTION_PATHS: Record<string, string[]> = { eq: ["peq"], eqMisc: ["peq"], dynMisc: ["dyn"] };

interface SceneChannel {
  ref: { type: number; offset: number };
  data: Record<string, unknown>;
}

interface SceneData {
  ch?: SceneChannel[];
  fx?: { fxValues?: Record<string, unknown> }[];
}

export interface VerifyResult {
  checked: number;
  fixed: string[];
  unrestored: { path: string; wanted: unknown; actual: unknown; reason: string }[];
}

function flatten(obj: unknown, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out[prefix] = obj;
  }
  return out;
}

function same(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= Math.max(0.05, Math.abs(a) * 0.002);
  return JSON.stringify(a) === JSON.stringify(b);
}

export async function verifyAndFixRestore(
  mixer: Mixer,
  snapshot: MsScene,
  options: { channelIndexes: Set<number>; channelScopes: Set<string> | "all"; fx: boolean },
): Promise<VerifyResult> {
  const [now, map, index] = await Promise.all([mixer.client.createScene(), mixer.getChannelMap(true), mixer.getParameterIndex()]);
  const want = snapshot.data as SceneData;
  const have = now.data as SceneData;
  const result: VerifyResult = { checked: 0, fixed: [], unrestored: [] };
  const candidates: { path: string; wanted: unknown; actual: unknown }[] = [];

  const scopeWanted = (section: string) =>
    options.channelScopes === "all" || options.channelScopes.has((SECTION_SCOPES[section] ?? "").toLowerCase());

  const resolvePath = (prefixes: string[], key: string) => prefixes.map((p) => `${p}.${key}`).find((p) => index.has(p));

  for (const wc of want.ch ?? []) {
    const channel = Mixer.fromAddress(map as ChannelMap, wc.ref);
    if (!channel || !options.channelIndexes.has(channel.index)) continue;
    const hc = (have.ch ?? []).find((c) => c.ref.type === wc.ref.type && c.ref.offset === wc.ref.offset);
    if (!hc) continue;
    for (const [section, body] of Object.entries(wc.data)) {
      if (!scopeWanted(section) || !body || typeof body !== "object") continue;
      // Only the "generic" part of each section maps onto data paths one-to-one.
      const wantFlat = flatten((body as Record<string, unknown>).generic ?? {});
      const haveFlat = flatten(((hc.data[section] ?? {}) as Record<string, unknown>).generic ?? {});
      for (const [key, wanted] of Object.entries(wantFlat)) {
        result.checked++;
        const actual = haveFlat[key];
        if (same(wanted, actual)) continue;
        const base = `ch.${channel.index}`;
        const path = resolvePath([base, `${base}.${section}`, ...(SECTION_PATHS[section] ?? []).map((s) => `${base}.${s}`)], key);
        if (!path) {
          result.unrestored.push({ path: `${base} ${section}.${key}`, wanted, actual, reason: "no matching data path" });
          continue;
        }
        candidates.push({ path, wanted, actual });
      }
    }
  }

  if (options.fx) {
    (want.fx ?? []).forEach((wf, i) => {
      const hf = have.fx?.[i];
      for (const [key, wanted] of Object.entries(flatten(wf.fxValues ?? {}))) {
        result.checked++;
        const actual = flatten(hf?.fxValues ?? {})[key];
        if (same(wanted, actual)) continue;
        const path = `fx.rack.${i}.${key}`;
        if (index.has(path)) candidates.push({ path, wanted, actual });
        else result.unrestored.push({ path, wanted, actual, reason: "no matching data path" });
      }
    });
  }

  for (const c of candidates) {
    const def = await mixer.getDefinition(c.path).catch(() => undefined);
    // A snapshot value outside the parameter's range is stored by the mixer as the nearest limit.
    if (def && typeof c.wanted === "number" && typeof c.actual === "number") {
      if (def.min !== undefined && c.wanted < def.min && same(c.actual, def.min)) continue;
      if (def.max !== undefined && c.wanted > def.max && same(c.actual, def.max)) continue;
    }
    try {
      await mixer.write([{ path: c.path, value: c.wanted }]);
      result.fixed.push(c.path);
    } catch (err) {
      result.unrestored.push({ ...c, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
