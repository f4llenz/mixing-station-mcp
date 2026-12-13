/**
 * Parameter discovery over Mixing Station's data path tree (GET /console/data/paths).
 *
 * The tree is ~600 KB and ~19,000 paths on an SQ-6, far too big to hand to a model, so it is
 * flattened and searched here. Paths that differ only in numeric segments (channel 0..98, EQ
 * band 0..3) are grouped into templates such as "ch.{n}.peq.bands.{n}.gain".
 */
import type { PathNode } from "./client.js";

export interface ParamEntry {
  path: string;
  /** Display names of the tree nodes along the path (e.g. "Config", "Headamp"), if any. */
  labels: string[];
}

export function flattenPathTree(root: PathNode): ParamEntry[] {
  const out: ParamEntry[] = [];
  const walk = (node: PathNode, prefix: string, labels: string[]) => {
    const here = node.name ? [...labels, node.name] : labels;
    for (const leaf of node.val ?? []) out.push({ path: prefix + leaf, labels: here });
    for (const [key, child] of Object.entries(node.child ?? {})) walk(child, `${prefix}${key}.`, here);
  };
  walk(root, "", []);
  return out;
}

const NUMERIC = /^-?\d+$/;

export function templateOf(path: string): string {
  return path
    .split(".")
    .map((s) => (NUMERIC.test(s) ? "{n}" : s))
    .join(".");
}

/**
 * Glob match: "*" matches exactly one segment, "**" matches any number of segments (including none).
 */
export function globMatch(pattern: string, path: string): boolean {
  const p = pattern.split(".");
  const s = path.split(".");
  const rec = (i: number, j: number): boolean => {
    if (i === p.length) return j === s.length;
    if (p[i] === "**") {
      for (let k = j; k <= s.length; k++) if (rec(i + 1, k)) return true;
      return false;
    }
    if (j === s.length) return false;
    return (p[i] === "*" || p[i] === s[j]) && rec(i + 1, j + 1);
  };
  return rec(0, 0);
}

/** Everyday mixing words → the abbreviations Mixing Station uses in paths. */
const SYNONYMS: Record<string, string[]> = {
  fader: ["lvl"],
  level: ["lvl", "level"],
  volume: ["lvl"],
  mute: ["on", "mute"],
  eq: ["peq", "eq"],
  equaliser: ["peq"],
  equalizer: ["peq"],
  compressor: ["dyn"],
  comp: ["dyn"],
  dynamics: ["dyn"],
  phantom: ["+48v"],
  "48v": ["+48v"],
  preamp: ["headamp", "preamp"],
  gain: ["gain", "trim"],
  channel: ["ch"],
  scene: ["show"],
  scenes: ["show"],
  send: ["sends"],
  aux: ["sends"],
  colour: ["color"],
  frequency: ["freq"],
  threshold: ["thr"],
  delay: ["dly", "delay"],
  reverb: ["fx"],
  effect: ["fx"],
  effects: ["fx"],
  hpf: ["lc", "locut", "hpf"],
  stereo: ["st"],
};

export interface SearchResult {
  /** Path template, numeric segments replaced by {n}. */
  template: string;
  labels: string[];
  /** Number of concrete paths matching this template. */
  count: number;
  /** A few concrete example paths. */
  examples: string[];
}

export class ParameterIndex {
  readonly entries: ParamEntry[];
  private readonly pathSet: Set<string>;

  constructor(root: PathNode) {
    this.entries = flattenPathTree(root);
    this.pathSet = new Set(this.entries.map((e) => e.path));
  }

  get size(): number {
    return this.entries.length;
  }

  has(path: string): boolean {
    return this.pathSet.has(path);
  }

  /** Expand a glob pattern into concrete paths. */
  expand(pattern: string, limit = 1000): string[] {
    if (!pattern.includes("*")) return [pattern];
    const out: string[] = [];
    for (const e of this.entries) {
      if (globMatch(pattern, e.path)) {
        out.push(e.path);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  /**
   * Search by path (if the query looks like a path or glob: returns concrete paths) or by keywords
   * (returns grouped templates). Keywords must all match a path segment or a node label.
   */
  search(query: string, limit = 40): { mode: "path"; paths: string[]; truncated: boolean } | { mode: "keyword"; results: SearchResult[]; truncated: boolean } {
    const q = query.trim();
    if (q.includes(".") || q.includes("*")) {
      const pattern = q.includes("*") ? q : `${q.replace(/\.$/, "")}.**`;
      const exact = this.entries.find((e) => e.path === q);
      const paths: string[] = exact ? [exact.path] : [];
      for (const e of this.entries) {
        if (e.path !== q && globMatch(pattern, e.path)) paths.push(e.path);
        if (paths.length > limit) break;
      }
      return { mode: "path", paths: paths.slice(0, limit), truncated: paths.length > limit };
    }

    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return { mode: "keyword", results: [], truncated: false };
    const alternatives = words.map((w) => [w, ...(SYNONYMS[w] ?? [])]);

    const groups = new Map<string, SearchResult & { score: number }>();
    for (const e of this.entries) {
      const segs = e.path.toLowerCase().split(".");
      const labels = e.labels.map((l) => l.toLowerCase());
      let score = 0;
      let ok = true;
      for (const alts of alternatives) {
        let best = 0;
        for (const a of alts) {
          if (segs.includes(a)) best = Math.max(best, 3);
          else if (labels.some((l) => l === a)) best = Math.max(best, 2);
          else if (segs.some((s) => s.includes(a)) || labels.some((l) => l.includes(a))) best = Math.max(best, 1);
        }
        if (best === 0) {
          ok = false;
          break;
        }
        score += best;
      }
      if (!ok) continue;
      const template = templateOf(e.path);
      const g = groups.get(template);
      if (g) {
        g.count++;
        if (g.examples.length < 3) g.examples.push(e.path);
      } else {
        // Prefer shorter templates on ties: they are usually the "main" parameter.
        groups.set(template, { template, labels: e.labels, count: 1, examples: [e.path], score: score - template.length / 1000 });
      }
    }
    const sorted = [...groups.values()].sort((a, b) => b.score - a.score);
    return {
      mode: "keyword",
      results: sorted.slice(0, limit).map(({ score: _score, ...r }) => r),
      truncated: sorted.length > limit,
    };
  }
}
