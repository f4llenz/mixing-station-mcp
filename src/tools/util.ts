import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ChannelInfo } from "../channels.js";
import type { Mixer } from "../mixer.js";
import type { SnapshotMeta, SnapshotStore } from "../snapshots.js";

export interface ToolContext {
  server: McpServer;
  mixer: Mixer;
  snapshots: SnapshotStore;
}

export const channelRef = z
  .union([z.number().int(), z.string().min(1)])
  .describe(
    'A channel: input number (5), "<type> <n>" ("Ch 5", "Mix 3", "FX Return 2", "Group 1", "Matrix 2", "DCA 1"), "Main", "#<global index>" (as in data paths), or its name on the console ("Lead Vox").',
  );

export const formatSchema = z
  .enum(["val", "norm"])
  .default("val")
  .describe('"val" = real units (dB, Hz, enum ids, booleans); "norm" = normalized 0–1 as the control position');

export const fadeSchema = z
  .number()
  .int()
  .min(0)
  .max(60_000)
  .optional()
  .describe(
    "Move to the new value gradually over this many milliseconds (e.g. 2000 for a 2 s fade). Omit for an instant change. A running fade can't be interrupted: the same parameter can't be changed again until it finishes (mutes still work instantly).",
  );

export const READ = { readOnlyHint: true, openWorldHint: false } as const;
export const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

export function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

export function fail(err: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] };
}

/** Wrap a handler so any thrown error becomes a readable tool error. */
export function safe<A>(fn: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (err) {
      return fail(err);
    }
  };
}

export const round = (n: number, places = 1) => Math.round(n * 10 ** places) / 10 ** places;

export function range(list: ChannelInfo[], key: (c: ChannelInfo) => number): string {
  if (list.length === 0) return "";
  const a = key(list[0]!);
  const b = key(list[list.length - 1]!);
  return a === b ? String(a) : `${a}–${b}`;
}

/**
 * Take an automatic snapshot before a risky operation (unless MS_AUTO_SNAPSHOT=0).
 * Returns a short description for the tool result so the change can be undone.
 */
export async function autoSnapshot(ctx: ToolContext, reason: string): Promise<{ id: string; undo: string } | undefined> {
  if (!ctx.mixer.config.autoSnapshot) return undefined;
  let meta: SnapshotMeta;
  try {
    meta = await takeSnapshot(ctx, `Before ${reason}`, true, reason);
  } catch (err) {
    throw new Error(
      `Could not take the automatic safety snapshot before ${reason}, so nothing was changed: ${err instanceof Error ? err.message : String(err)}. ` +
        `(Set MS_AUTO_SNAPSHOT=0 to skip automatic snapshots.)`,
    );
  }
  return { id: meta.id, undo: `restore_snapshot with snapshot "${meta.id}" undoes this` };
}

export async function takeSnapshot(ctx: ToolContext, name: string, auto: boolean, reason?: string): Promise<SnapshotMeta> {
  await ctx.mixer.assertConnected();
  const [scene, mixerInfo] = await Promise.all([ctx.mixer.client.createScene(), ctx.mixer.client.getCurrentMixer()]);
  if (!mixerInfo) throw new Error("Mixing Station has no mixer selected");
  return ctx.snapshots.save(scene, {
    name,
    auto,
    reason,
    mixer: { consoleId: mixerInfo.consoleId, model: mixerInfo.currentModel, manufacturer: mixerInfo.manufacturer },
  });
}

/** Turn scope names into a bitmask, validating against the scopes this mixer offers. */
export function scopeMask(names: string[], available: { name: string; bitPos: number }[], kind: string): number {
  let mask = 0;
  for (const n of names) {
    const s = available.find((a) => a.name.toLowerCase() === n.trim().toLowerCase());
    if (!s) throw new Error(`Unknown ${kind} section "${n}". Available: ${available.map((a) => a.name).join(", ")}`);
    mask |= 1 << s.bitPos;
  }
  return mask;
}

export function allScopesMask(available: { bitPos: number }[]): number {
  return available.reduce((m, s) => m | (1 << s.bitPos), 0);
}
