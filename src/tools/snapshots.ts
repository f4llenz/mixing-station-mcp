import { z } from "zod";
import { describeChannel, type ChannelRef } from "../channels.js";
import { Mixer } from "../mixer.js";
import { verifyAndFixRestore } from "../verify.js";
import {
  allScopesMask,
  autoSnapshot,
  channelRef,
  DESTRUCTIVE,
  ok,
  READ,
  safe,
  scopeMask,
  takeSnapshot,
  WRITE,
  type ToolContext,
} from "./util.js";

export function registerSnapshotTools(ctx: ToolContext): void {
  const { server, mixer, snapshots } = ctx;

  server.registerTool(
    "list_snapshots",
    {
      title: "List snapshots",
      description:
        "List saved mixer snapshots (newest first): id, name, when, which mixer, and whether it was taken automatically before a risky change. Also lists the sections that can be restored selectively on this mixer.",
      annotations: READ,
    },
    safe(async () => {
      const [list, scopes] = await Promise.all([snapshots.list(), mixer.client.getPresetScopes().catch(() => undefined)]);
      return ok({
        directory: snapshots.dir,
        snapshots: list.map(({ bytes: _b, ...m }) => m),
        ...(scopes ? { channelSections: scopes.channel.map((s) => s.name), globalSections: scopes.global.map((s) => s.name) } : {}),
      });
    }),
  );

  if (mixer.config.readOnly) return;

  server.registerTool(
    "snapshot_mixer",
    {
      title: "Snapshot mixer",
      description:
        "Save the complete current mixer state (every channel, FX, routing, preamps, setup) to disk as a Mixing Station scene, so it can be restored later with restore_snapshot, in full or in part. Does not change the mixer.",
      inputSchema: { name: z.string().min(1).max(100).describe('A label, e.g. "Soundcheck done"') },
      annotations: { ...WRITE, idempotentHint: false },
    },
    safe(async ({ name }) => {
      const meta = await takeSnapshot(ctx, name, false);
      return ok({ saved: meta });
    }),
  );

  server.registerTool(
    "restore_snapshot",
    {
      title: "Restore snapshot",
      description:
        "Restore a saved snapshot onto the mixer. By default restores everything. To restore part of it, give `channels` (only those strips) and/or `channel_sections` (e.g. [\"EQ\", \"Dyn\"]) and/or `global_sections` (e.g. [\"FX\", \"Output routing\"]); list_snapshots shows the section names. A safety snapshot of the current state is taken first, so a restore can itself be undone.",
      inputSchema: {
        snapshot: z.string().min(1).describe("Snapshot id or exact name"),
        channels: z.array(channelRef).optional().describe("Only restore these channels (default: all)"),
        channel_sections: z.array(z.string()).optional().describe("Only these per-channel sections (default: all)"),
        global_sections: z
          .array(z.string())
          .optional()
          .describe("Global sections to restore (default: all for a full restore, none when `channels` is given)"),
      },
      annotations: DESTRUCTIVE,
    },
    safe(async ({ snapshot, channels, channel_sections, global_sections }) => {
      mixer.assertWritable();
      await mixer.assertConnected();
      const meta = await snapshots.find(snapshot);
      const current = await mixer.client.getCurrentMixer();
      if (!current) throw new Error("Mixing Station has no mixer selected");
      if (meta.mixer.consoleId !== current.consoleId || (meta.mixer.model && meta.mixer.model !== current.currentModel)) {
        throw new Error(
          `Snapshot "${meta.name}" was taken on ${meta.mixer.manufacturer ?? ""} ${meta.mixer.model ?? meta.mixer.consoleId}, but Mixing Station is connected to ${current.manufacturer} ${current.currentModel}. Refusing to restore it.`,
        );
      }
      const [scene, scopes, map] = await Promise.all([snapshots.load(meta.id), mixer.client.getPresetScopes(), mixer.getChannelMap()]);
      const targets = channels ? channels.map((c) => map.resolve(c as ChannelRef)) : map.channels;
      const channelMask = channel_sections ? scopeMask(channel_sections, scopes.channel, "channel") : allScopesMask(scopes.channel);
      const globalMask = global_sections
        ? scopeMask(global_sections, scopes.global, "global")
        : channels
          ? 0
          : allScopesMask(scopes.global);
      if (channelMask === 0 && globalMask === 0) throw new Error("Nothing to restore: no sections selected");

      const safety = await autoSnapshot(ctx, `restoring snapshot "${meta.name}"`);
      await mixer.client.applyScene({
        data: scene.data,
        globalScope: globalMask,
        channelScopes: channelMask
          ? targets.map((c) => ({ src: Mixer.address(c), dest: Mixer.address(c), scope: channelMask }))
          : [],
      });
      const result = await mixer.waitForPresetRecall();
      mixer.invalidateLayout();
      const fxScope = scopes.global.find((s) => s.name.toLowerCase() === "fx");
      // Scene apply doesn't restore everything (e.g. insert on-switches on the SQ): check and fix.
      const verification = await verifyAndFixRestore(mixer, scene, {
        channelIndexes: new Set(channelMask ? targets.map((c) => c.index) : []),
        channelScopes: channel_sections ? new Set(channel_sections.map((s) => s.trim().toLowerCase())) : "all",
        fx: fxScope !== undefined && (globalMask & (1 << fxScope.bitPos)) !== 0,
      }).catch((err) => ({ error: err instanceof Error ? err.message : String(err) }));
      return ok({
        restored: { id: meta.id, name: meta.name, createdAt: meta.createdAt },
        channels: channels ? targets.map(describeChannel) : `all ${targets.length}`,
        channelSections: channel_sections ?? "all",
        globalSections: global_sections ?? (channels ? "none" : "all"),
        finished: result.finished,
        ...(Object.keys(result.errors).length ? { errors: result.errors } : {}),
        verification:
          "error" in verification
            ? verification
            : {
                valuesChecked: verification.checked,
                fixedDirectly: verification.fixed.length,
                ...(verification.fixed.length ? { fixedExamples: verification.fixed.slice(0, 10) } : {}),
                unrestored: verification.unrestored.slice(0, 30),
                ...(verification.unrestored.length > 30 ? { unrestoredTotal: verification.unrestored.length } : {}),
              },
        ...(safety ? { safetySnapshot: safety } : {}),
      });
    }),
  );

  server.registerTool(
    "delete_snapshot",
    {
      title: "Delete snapshot",
      description: "Delete a saved snapshot from disk. Does not change the mixer.",
      inputSchema: { snapshot: z.string().min(1).describe("Snapshot id or exact name") },
      annotations: { ...WRITE, destructiveHint: true },
    },
    safe(async ({ snapshot }) => {
      const meta = await snapshots.find(snapshot);
      await snapshots.delete(meta.id);
      return ok({ deleted: { id: meta.id, name: meta.name } });
    }),
  );

  server.registerTool(
    "copy_channel_settings",
    {
      title: "Copy channel settings",
      description:
        'Copy selected sections of one channel\'s settings onto one or more other channels, e.g. EQ and dynamics from "Ch 1" to "Ch 2". `sections` is required, chosen from this mixer\'s channel sections (list_snapshots shows them; on the SQ: Routing, Insert (FX), Insert Routing, Headamp, Config, Delay, Name, Gate, EQ, Dyn, Sends, Main). Be careful with "Headamp" (copies gain and phantom power) and "Name". A safety snapshot is taken first.',
      inputSchema: {
        from: channelRef,
        to: z.array(channelRef).min(1),
        sections: z.array(z.string()).min(1),
      },
      annotations: DESTRUCTIVE,
    },
    safe(async ({ from, to, sections }) => {
      mixer.assertWritable();
      await mixer.assertConnected();
      const [map, scopes] = await Promise.all([mixer.getChannelMap(), mixer.client.getPresetScopes()]);
      const src = map.resolve(from as ChannelRef);
      const dests = to.map((c) => map.resolve(c as ChannelRef));
      if (dests.some((d) => d.index === src.index)) throw new Error("A channel can't be copied onto itself");
      const mask = scopeMask(sections, scopes.channel, "channel");

      const safety = await autoSnapshot(ctx, `copying ${src.label} to ${dests.map((d) => d.label).join(", ")}`);
      const preset = await mixer.client.createChannelPreset(Mixer.address(src), mask);
      const errors: Record<string, unknown> = {};
      for (const d of dests) {
        await mixer.client.applyChannelPreset({ data: preset.data, scope: mask, channel: Mixer.address(d) });
        const r = await mixer.waitForPresetRecall();
        if (Object.keys(r.errors).length) errors[d.label] = r.errors;
      }
      return ok({
        from: describeChannel(src),
        to: dests.map(describeChannel),
        sections,
        ...(Object.keys(errors).length ? { errors } : {}),
        ...(safety ? { safetySnapshot: safety } : {}),
      });
    }),
  );
}
