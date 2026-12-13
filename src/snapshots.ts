/**
 * Mixer snapshots: the whole mixer state captured as a Mixing Station "MS Scene"
 * (POST /app/presets/scenes/create) and stored on disk, so it can be restored later in full or
 * in part (POST /app/presets/scenes/apply with chosen channels and scopes).
 *
 * Each snapshot is two files in the snapshot directory: <id>.meta.json (small, for listing) and
 * <id>.scene.json (the MS Scene, ~0.5 MB on an SQ-6).
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MsScene } from "./client.js";

export interface SnapshotMeta {
  id: string;
  name: string;
  createdAt: string;
  /** Taken automatically before a risky operation (these are pruned). */
  auto: boolean;
  /** Why an automatic snapshot was taken. */
  reason?: string;
  mixer: { consoleId: number; model?: string; manufacturer?: string };
  bytes: number;
}

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export class SnapshotStore {
  constructor(
    readonly dir: string,
    private readonly autoKeep: number,
  ) {}

  private metaPath(id: string) {
    return join(this.dir, `${id}.meta.json`);
  }

  private scenePath(id: string) {
    return join(this.dir, `${id}.scene.json`);
  }

  private static checkId(id: string): void {
    if (!ID_PATTERN.test(id)) throw new Error(`Invalid snapshot id "${id}"`);
  }

  async save(scene: MsScene, meta: Omit<SnapshotMeta, "id" | "createdAt" | "bytes">): Promise<SnapshotMeta> {
    await mkdir(this.dir, { recursive: true });
    const now = new Date();
    const id = `${now.toISOString().replace(/[-:]/g, "").replace(/\..+/, "")}-${Math.random().toString(36).slice(2, 6)}`;
    const body = JSON.stringify(scene);
    const full: SnapshotMeta = { id, createdAt: now.toISOString(), bytes: Buffer.byteLength(body), ...meta };
    await writeFile(this.scenePath(id), body);
    await writeFile(this.metaPath(id), JSON.stringify(full, null, 2));
    if (meta.auto) await this.pruneAuto();
    return full;
  }

  async list(): Promise<SnapshotMeta[]> {
    let files: string[];
    try {
      files = await readdir(this.dir);
    } catch {
      return [];
    }
    const metas: SnapshotMeta[] = [];
    for (const f of files.filter((f) => f.endsWith(".meta.json"))) {
      try {
        metas.push(JSON.parse(await readFile(join(this.dir, f), "utf8")) as SnapshotMeta);
      } catch {
        // ignore unreadable files
      }
    }
    return metas.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Find by id, or by exact name (most recent wins). */
  async find(idOrName: string): Promise<SnapshotMeta> {
    const all = await this.list();
    const hit = all.find((m) => m.id === idOrName) ?? all.find((m) => m.name.toLowerCase() === idOrName.trim().toLowerCase());
    if (!hit) throw new Error(`No snapshot "${idOrName}". Use list_snapshots to see what exists.`);
    return hit;
  }

  async load(id: string): Promise<MsScene> {
    SnapshotStore.checkId(id);
    return JSON.parse(await readFile(this.scenePath(id), "utf8")) as MsScene;
  }

  async delete(id: string): Promise<void> {
    SnapshotStore.checkId(id);
    await rm(this.metaPath(id), { force: true });
    await rm(this.scenePath(id), { force: true });
  }

  private async pruneAuto(): Promise<void> {
    const autos = (await this.list()).filter((m) => m.auto);
    for (const old of autos.slice(this.autoKeep)) await this.delete(old.id);
  }
}
