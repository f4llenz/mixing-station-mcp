/**
 * Channel layout and name resolution.
 *
 * Mixing Station numbers every strip on the console with one zero-based "global index"
 * (data path ch.<index>...). /console/information describes the blocks: e.g. on an SQ-6,
 * Input 0–47, FX Return 48–55, Mix 56–67, Group 68–79, FX Send 80–83, Matrix 84–89,
 * Main 90, DCA 91–98. People say "channel 5" or "Mix 3" or "Lead Vox", so this module
 * converts between those and global indexes.
 */
import type { ConsoleInfo, MixTarget } from "./client.js";

export interface ChannelInfo {
  /** Zero-based global index used in data paths (ch.<index>.…). */
  index: number;
  typeId: number;
  typeName: string;
  shortName: string;
  /** One-based number within its type (Input 1, Mix 3…). */
  number: number;
  /** Human label such as "Ch 5" or "Mix 3". */
  label: string;
  stereo: boolean;
  /** Name set on the console, or "" if none. */
  name: string;
}

export type ChannelRef = number | string;

/** Extra words people use for channel types, mapped to the type names Mixing Station reports. */
const TYPE_ALIASES: Record<string, string[]> = {
  input: ["input", "ch", "channel", "chan", "in"],
  "fx return": ["fx return", "fxret", "fx ret", "fxreturn", "return", "ret"],
  mix: ["mix", "aux", "bus", "monitor", "mon"],
  group: ["group", "grp"],
  "fx send": ["fx send", "fxsnd", "fx snd", "fxsend"],
  matrix: ["matrix", "mtx"],
  main: ["main", "lr", "master", "st", "stereo", "main lr"],
  dca: ["dca", "vca"],
};

function norm(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

export class ChannelMap {
  readonly channels: ChannelInfo[];

  constructor(
    readonly info: ConsoleInfo,
    names: string[] = [],
  ) {
    this.channels = [];
    for (const t of info.channelTypes) {
      for (let i = 0; i < t.count; i++) {
        const index = t.offset + i;
        this.channels.push({
          index,
          typeId: t.type,
          typeName: t.name,
          shortName: t.shortName,
          number: i + 1,
          label: t.count === 1 ? t.name : `${t.shortName} ${i + 1}`,
          stereo: t.stereo,
          name: names[index] ?? "",
        });
      }
    }
    this.channels.sort((a, b) => a.index - b.index);
  }

  byIndex(index: number): ChannelInfo | undefined {
    return this.channels.find((c) => c.index === index);
  }

  /** Channels whose type matches `type` (type name, short name or alias). */
  ofType(type: string): ChannelInfo[] {
    const t = this.matchType(type);
    if (!t) throw new Error(`Unknown channel type "${type}". Types on this mixer: ${this.typeNames().join(", ")}`);
    return this.channels.filter((c) => c.typeName === t);
  }

  typeNames(): string[] {
    return this.info.channelTypes.map((t) => t.name);
  }

  private matchType(word: string): string | undefined {
    const w = norm(word);
    for (const t of this.info.channelTypes) {
      if (norm(t.name) === w || norm(t.shortName) === w) return t.name;
    }
    for (const t of this.info.channelTypes) {
      const aliases = TYPE_ALIASES[norm(t.name)] ?? [];
      if (aliases.includes(w)) return t.name;
    }
    return undefined;
  }

  /**
   * Resolve a reference to a channel:
   * - number n, or "n": Input channel n (1-based)
   * - "#n": global index n (0-based, as in data paths)
   * - "<type> <n>": e.g. "Ch 5", "Mix 3", "FX Return 2", "DCA 1", "Aux 2"
   * - "<type>" for single-channel types, e.g. "Main", "LR"
   * - a channel name as set on the console, e.g. "Lead Vox" (exact, else unique partial match)
   */
  resolve(ref: ChannelRef): ChannelInfo {
    if (typeof ref === "number") return this.inputNumber(ref);
    const r = ref.trim();

    if (/^\d+$/.test(r)) return this.inputNumber(Number(r));

    const hash = /^#(\d+)$/.exec(r);
    if (hash) {
      const c = this.byIndex(Number(hash[1]));
      if (!c) throw new Error(`No channel with global index ${hash[1]} (valid: 0–${this.channels.length - 1})`);
      return c;
    }

    const typed = /^(.*?)\s*(\d+)$/.exec(r);
    if (typed && typed[1]) {
      const typeName = this.matchType(typed[1]);
      if (typeName) {
        const list = this.channels.filter((c) => c.typeName === typeName);
        const c = list.find((x) => x.number === Number(typed[2]));
        if (!c) throw new Error(`${typeName} ${typed[2]} does not exist (this mixer has ${typeName} 1–${list.length})`);
        return c;
      }
    }

    const single = this.matchType(r);
    if (single) {
      const list = this.channels.filter((c) => c.typeName === single);
      if (list.length === 1) return list[0]!;
    }

    const n = norm(r);
    const exact = this.channels.filter((c) => c.name && norm(c.name) === n);
    if (exact.length === 1) return exact[0]!;
    if (exact.length > 1) {
      throw new Error(`"${ref}" matches several channels: ${exact.map((c) => c.label).join(", ")}. Use e.g. "${exact[0]!.label}".`);
    }
    const partial = this.channels.filter((c) => c.name && norm(c.name).includes(n));
    if (partial.length === 1) return partial[0]!;
    if (partial.length > 1) {
      throw new Error(
        `"${ref}" matches several channels: ${partial.map((c) => `${c.label} (${c.name})`).join(", ")}. Be more specific.`,
      );
    }
    throw new Error(
      `No channel matches "${ref}". Use an input number (5), "<type> <n>" (${this.typeNames().join(", ")}), "#<global index>", or a channel name.`,
    );
  }

  private inputNumber(n: number): ChannelInfo {
    const inputs = this.channels.filter((c) => c.typeId === 0);
    const c = inputs.find((x) => x.number === n);
    if (!c) throw new Error(`Input channel ${n} does not exist (this mixer has inputs 1–${inputs.length})`);
    return c;
  }

  /** Resolve a send destination (a mix bus, FX send, matrix…) to its send slot id. */
  resolveSendTarget(ref: ChannelRef, targets: MixTarget[]): { target: MixTarget; channel: ChannelInfo } {
    const sendable = targets.filter((t) => t.isChannel);
    let channel: ChannelInfo;
    if (typeof ref === "number" || /^\d+$/.test(String(ref).trim())) {
      // A bare number for a send target means "Mix n".
      const mixes = this.channels.filter((c) => c.typeId === 4);
      const n = Number(ref);
      const c = mixes.find((x) => x.number === n);
      if (!c) throw new Error(`Mix ${n} does not exist`);
      channel = c;
    } else {
      channel = this.resolve(ref);
    }
    const target = sendable.find((t) => t.channelIndex === channel.index);
    if (!target) {
      throw new Error(
        `${channel.label} is not a send destination. Valid destinations: ${sendable.map((t) => t.name).join(", ")}`,
      );
    }
    return { target, channel };
  }
}

export function describeChannel(c: ChannelInfo): string {
  return c.name ? `${c.label} "${c.name}"` : c.label;
}
