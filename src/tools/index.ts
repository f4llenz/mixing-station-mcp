import { registerAppTools } from "./app.js";
import { registerCoreTools } from "./core.js";
import { registerIdcaTools } from "./idca.js";
import { registerRfTools } from "./rf.js";
import { registerSnapshotTools } from "./snapshots.js";
import type { ToolContext } from "./util.js";

export type { ToolContext } from "./util.js";

export function registerTools(ctx: ToolContext): void {
  registerCoreTools(ctx);
  registerSnapshotTools(ctx);
  registerIdcaTools(ctx);
  registerAppTools(ctx);
  registerRfTools(ctx);
}

export const SERVER_INSTRUCTIONS = `Controls a live audio mixer through the Mixing Station app.

- Call get_status first to see which mixer is connected and its channel layout.
- Channels can be named by input number (5), "<type> <n>" ("Mix 3", "DCA 1"), "Main", or their console name.
  In raw data paths channels use a zero-based global index: ch.0 is Input 1; get_status shows each type's index range.
- Levels are in dB; the minimum (e.g. -90 dB) means off. Mute is the channel's "on" switch (mix.on=false means muted);
  prefer set_mute over writing mix.on directly.
- Use the convenience tools (set_fader, set_mute, set_send, recall_scene, copy_channel_settings) where they fit; use
  search_parameters + describe_parameter + set_parameters for everything else (EQ, dynamics, gate, preamp, FX, routing,
  names, colours…). Check describe_parameter before writing an enum: some enums are "literal" (e.g. compressor ratio: write
  4 for 4:1, not the option id).
- This may be a live show. Make the smallest change that does what was asked, prefer relative changes for level
  adjustments, use fade_ms for audible level moves, and say what you changed (tools return the previous values).
- Before a big or risky set of changes, take a snapshot_mixer; restore_snapshot can undo it, in full or per channel/section.
  Scene recalls, restores and channel copies take a safety snapshot automatically.
- Connecting, disconnecting or starting offline mode changes what Mixing Station controls: only do it when asked.`;
