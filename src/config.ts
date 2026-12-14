import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  /** Base URL of Mixing Station's HTTP REST API, without trailing slash. */
  baseUrl: string;
  /** Optional API credentials (only needed if write access is password-protected in Mixing Station). */
  user?: string;
  password?: string;
  /** When true (the default), no tool that changes the mixer is registered. */
  readOnly: boolean;
  /** When set, any single write may move a dB parameter by at most this many dB. */
  maxDeltaDb?: number;
  /** Per-request HTTP timeout. */
  timeoutMs: number;
  /** Where mixer snapshots are stored. */
  snapshotDir: string;
  /** Take a snapshot automatically before scene recalls, snapshot restores and channel copies. */
  autoSnapshot: boolean;
  /** How many automatic snapshots to keep (oldest are deleted). */
  autoSnapshotKeep: number;
}

const TRUE = new Set(["1", "true", "yes", "on"]);
const FALSE = new Set(["0", "false", "no", "off"]);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const baseUrl = (env.MS_URL ?? "http://localhost:8080").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(baseUrl)) {
    throw new Error(`MS_URL must start with http:// or https:// (got "${baseUrl}")`);
  }

  let maxDeltaDb: number | undefined;
  if (env.MS_MAX_DELTA_DB !== undefined && env.MS_MAX_DELTA_DB.trim() !== "") {
    maxDeltaDb = Number(env.MS_MAX_DELTA_DB);
    if (!Number.isFinite(maxDeltaDb) || maxDeltaDb <= 0) {
      throw new Error(`MS_MAX_DELTA_DB must be a positive number (got "${env.MS_MAX_DELTA_DB}")`);
    }
  }

  const timeoutMs = env.MS_TIMEOUT_MS ? Number(env.MS_TIMEOUT_MS) : 5000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`MS_TIMEOUT_MS must be a positive number (got "${env.MS_TIMEOUT_MS}")`);
  }

  const readOnlyRaw = (env.MS_READONLY ?? "").trim().toLowerCase();
  if (readOnlyRaw !== "" && !TRUE.has(readOnlyRaw) && !FALSE.has(readOnlyRaw)) {
    throw new Error(`MS_READONLY must be 1/true/yes/on or 0/false/no/off (got "${env.MS_READONLY}")`);
  }

  const keep = env.MS_AUTO_SNAPSHOT_KEEP ? Number(env.MS_AUTO_SNAPSHOT_KEEP) : 20;
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error(`MS_AUTO_SNAPSHOT_KEEP must be a positive whole number (got "${env.MS_AUTO_SNAPSHOT_KEEP}")`);
  }

  return {
    baseUrl,
    user: env.MS_USER || undefined,
    password: env.MS_PASSWORD || undefined,
    // Read-only unless explicitly turned off: an unconfigured server can't change a live desk.
    readOnly: !FALSE.has(readOnlyRaw),
    maxDeltaDb,
    timeoutMs,
    snapshotDir: env.MS_SNAPSHOT_DIR?.trim() || join(homedir(), ".mixing-station-mcp", "snapshots"),
    autoSnapshot: !FALSE.has((env.MS_AUTO_SNAPSHOT ?? "").trim().toLowerCase()),
    autoSnapshotKeep: keep,
  };
}
