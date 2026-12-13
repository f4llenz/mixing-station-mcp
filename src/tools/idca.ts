/**
 * IDCAs: Mixing Station's own "intelligent DCAs". They live in the app, not the desk. Each has
 * members and appears as data paths idca.<n>.* : cfg.name, cfg.color, and per-mix level/on at
 * levelData.<mix target id>.lvl/.on (-1 = the main mix). Moving an IDCA level moves its members
 * relatively, keeping their balance.
 */
import { z } from "zod";
import { describeChannel, type ChannelRef } from "../channels.js";
import type { Idca } from "../client.js";
import { Mixer } from "../mixer.js";
import { channelRef, fadeSchema, ok, READ, round, safe, WRITE, type ToolContext } from "./util.js";

const idcaRef = z
  .union([z.number().int().min(1), z.string().min(1)])
  .describe("IDCA number (1-based, as list_idcas shows) or its name");

export function registerIdcaTools(ctx: ToolContext): void {
  const { server, mixer } = ctx;
  const { client } = mixer;

  async function describeAll() {
    const [list, map] = await Promise.all([client.listIdcas(), mixer.getChannelMap()]);
    const paths = list.flatMap((d) => [`idca.${d.index}.cfg.name`, `idca.${d.index}.levelData.-1.lvl`, `idca.${d.index}.levelData.-1.on`]);
    const values = await client.getValues(paths);
    const v = (p: string) => values.get(p)?.value;
    return list.map((d) => {
      const lvl = v(`idca.${d.index}.levelData.-1.lvl`);
      return {
        number: d.index + 1,
        index: d.index,
        name: v(`idca.${d.index}.cfg.name`),
        level_db: typeof lvl === "number" ? round(lvl) : lvl,
        on: v(`idca.${d.index}.levelData.-1.on`),
        members: d.members.map((a) => {
          const c = Mixer.fromAddress(map, a);
          return c ? describeChannel(c) : `type ${a.type} #${a.offset + 1}`;
        }),
      };
    });
  }

  async function resolveIdca(ref: number | string): Promise<Idca> {
    const list = await client.listIdcas();
    if (typeof ref === "number" || /^\d+$/.test(String(ref))) {
      const d = list.find((x) => x.index === Number(ref) - 1);
      if (!d) throw new Error(`IDCA ${ref} does not exist (there are ${list.length})`);
      return d;
    }
    const names = await client.getValues(list.map((d) => `idca.${d.index}.cfg.name`));
    const want = String(ref).trim().toLowerCase();
    const hits = list.filter((d) => String(names.get(`idca.${d.index}.cfg.name`)?.value ?? "").toLowerCase() === want);
    if (hits.length !== 1) throw new Error(hits.length ? `Several IDCAs are named "${ref}"; use the number` : `No IDCA named "${ref}"`);
    return hits[0]!;
  }

  async function addresses(refs: (number | string)[]) {
    const map = await mixer.getChannelMap();
    return refs.map((r) => Mixer.address(map.resolve(r as ChannelRef)));
  }

  server.registerTool(
    "list_idcas",
    {
      title: "List IDCAs",
      description:
        "List Mixing Station's IDCAs (app-side DCAs that move their member channels relatively): number, name, main level, on-state and members.",
      annotations: READ,
    },
    safe(async () => ok(await describeAll())),
  );

  if (mixer.config.readOnly) return;

  server.registerTool(
    "create_idca",
    {
      title: "Create IDCA",
      description: "Create an IDCA (an app-side DCA) controlling the given channels, optionally naming it.",
      inputSchema: { members: z.array(channelRef).min(1), name: z.string().optional() },
      annotations: { ...WRITE, idempotentHint: false },
    },
    safe(async ({ members, name }) => {
      mixer.assertWritable();
      const before = new Set((await client.listIdcas()).map((d) => d.index));
      await client.createIdca(await addresses(members));
      mixer.invalidateParameters();
      const created = (await client.listIdcas()).find((d) => !before.has(d.index));
      if (created && name) await mixer.write([{ path: `idca.${created.index}.cfg.name`, value: name }]);
      const all = await describeAll();
      return ok(created ? all.find((d) => d.index === created.index) : all);
    }),
  );

  server.registerTool(
    "update_idca",
    {
      title: "Update IDCA",
      description:
        "Change an IDCA: its members, name, level (db or delta_db, optionally as a fade) and/or on-state. Moving the level moves all members relatively.",
      inputSchema: {
        idca: idcaRef,
        members: z.array(channelRef).min(1).optional(),
        name: z.string().optional(),
        db: z.number().optional(),
        delta_db: z.number().optional(),
        on: z.boolean().optional(),
        fade_ms: fadeSchema,
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    safe(async ({ idca, members, name, db, delta_db, on, fade_ms }) => {
      mixer.assertWritable();
      if (db !== undefined && delta_db !== undefined) throw new Error("Give db or delta_db, not both");
      const d = await resolveIdca(idca);
      if (members) {
        await client.updateIdca(d.index, await addresses(members));
        mixer.invalidateParameters();
      }
      const base = `idca.${d.index}`;
      const writes: { path: string; value: unknown }[] = [];
      if (name !== undefined) writes.push({ path: `${base}.cfg.name`, value: name });
      if (on !== undefined) writes.push({ path: `${base}.levelData.-1.on`, value: on });
      if (db !== undefined || delta_db !== undefined) {
        const path = `${base}.levelData.-1.lvl`;
        const def = await mixer.getDefinition(path);
        let target = db ?? ((await client.getValue(path)) as number) + delta_db!;
        if (def.min !== undefined) target = Math.max(def.min, target);
        if (def.max !== undefined) target = Math.min(def.max, target);
        writes.push({ path, value: target });
      }
      const results = writes.length ? await mixer.write(writes, { fadeMs: fade_ms }) : [];
      const now = (await describeAll()).find((x) => x.index === d.index);
      return ok({ idca: now, changes: results });
    }),
  );

  server.registerTool(
    "delete_idca",
    {
      title: "Delete IDCA",
      description: "Delete an IDCA. Its member channels keep their current levels.",
      inputSchema: { idca: idcaRef },
      annotations: { ...WRITE, destructiveHint: true },
    },
    safe(async ({ idca }) => {
      mixer.assertWritable();
      const d = await resolveIdca(idca);
      await client.deleteIdca(d.index);
      mixer.invalidateParameters();
      return ok({ deleted: d.index + 1, remaining: await describeAll() });
    }),
  );

  server.registerTool(
    "reorder_idcas",
    {
      title: "Reorder IDCAs",
      description: "Put the IDCAs in a new order. `order` lists the current IDCA numbers in the order you want, e.g. [3, 1, 2].",
      inputSchema: { order: z.array(z.number().int().min(1)).min(1) },
      annotations: WRITE,
    },
    safe(async ({ order }) => {
      mixer.assertWritable();
      const list = await client.listIdcas();
      const want = order.map((n) => n - 1);
      const sorted = [...want].sort((a, b) => a - b);
      const have = list.map((d) => d.index).sort((a, b) => a - b);
      if (JSON.stringify(sorted) !== JSON.stringify(have)) {
        throw new Error(`order must list every IDCA number exactly once: ${have.map((i) => i + 1).join(", ")}`);
      }
      await client.rearrangeIdcas(want);
      mixer.invalidateParameters();
      return ok(await describeAll());
    }),
  );
}
