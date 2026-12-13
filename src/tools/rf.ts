/**
 * RF: networked wireless receivers (Shure, Sennheiser, …) that Mixing Station monitors
 * alongside the mixer. Devices are managed under /rf/*; their meters are meter type 11 with
 * index = (deviceId << 8) | channel, each frame being [audio dBFS, RF dBm, antenna flags].
 */
import { z } from "zod";
import { sleep } from "../socket.js";
import { DESTRUCTIVE, ok, READ, round, safe, WRITE, type ToolContext } from "./util.js";

/** Receivers with more channels than this are not metered. */
const MAX_RF_CHANNELS = 8;

const ANTENNA_STATES = ["unused", "in use", "interference", "unknown"];

export function registerRfTools(ctx: ToolContext): void {
  const { server, mixer } = ctx;
  const { client } = mixer;

  async function resolveConnector(ref: number | string) {
    const groups = await client.getRfConnectors();
    const all = groups.flatMap((g) => g.connectors.map((c) => ({ ...c, manufacturer: g.name })));
    if (typeof ref === "number" || /^\d+$/.test(String(ref))) {
      const c = all.find((x) => x.id === Number(ref));
      if (c) return c;
    }
    const want = String(ref).trim().toLowerCase();
    const hits = all.filter(
      (c) => c.name.toLowerCase().includes(want) || c.models.some((m) => m.toLowerCase() === want) || `${c.manufacturer} ${c.name}`.toLowerCase().includes(want),
    );
    if (hits.length !== 1) {
      throw new Error(
        `${hits.length ? "Ambiguous" : "Unknown"} RF connector "${ref}". Connectors: ${all.map((c) => `${c.id} = ${c.manufacturer} ${c.name}`).join("; ")}`,
      );
    }
    return hits[0]!;
  }

  server.registerTool(
    "list_rf_devices",
    {
      title: "List RF devices",
      description:
        "Wireless receivers configured in Mixing Station, and the receiver types (connectors) it can talk to, e.g. Shure ULX-D, Sennheiser EW-DX.",
      annotations: READ,
    },
    safe(async () => {
      const [devices, connectors] = await Promise.all([client.getRfDevices(), client.getRfConnectors()]);
      return ok({
        devices,
        connectors: connectors.flatMap((g) => g.connectors.map((c) => ({ id: c.id, manufacturer: g.name, name: c.name, models: c.models, canSearch: c.canSearch }))),
      });
    }),
  );

  server.registerTool(
    "get_rf_meters",
    {
      title: "Read RF meters",
      description:
        "Sample wireless receivers for a short time: per receiver channel, audio level (dBFS), RF signal (dBm, min and average) and antenna status. Use to check for dropouts, weak signal or interference.",
      inputSchema: { duration_ms: z.number().int().min(200).max(10_000).default(1500) },
      annotations: READ,
    },
    safe(async ({ duration_ms }) => {
      const devices = await client.getRfDevices();
      if (devices.length === 0) return ok({ devices: [], note: "No RF devices are configured in Mixing Station" });
      const params = devices.flatMap((d) => Array.from({ length: MAX_RF_CHANNELS }, (_, ch) => ({ type: 11, index: (d.uid << 8) | ch, d, ch })));
      const frames = await mixer.socket.sampleMeters(
        params.map(({ type, index }) => ({ type, index })),
        duration_ms,
        100,
      );
      const rows = params.flatMap((p, i) => {
        const fs = (frames[i] ?? []).filter((f) => f.length >= 2);
        if (fs.length === 0) return [];
        const rf = fs.map((f) => f[1]!);
        const flags = fs[fs.length - 1]![2] ?? 0;
        const antennas = [0, 1, 2, 3]
          .map((a) => (flags >> (a * 2)) & 3)
          .map((s, a) => ({ antenna: a + 1, state: ANTENNA_STATES[s] }))
          .filter((a) => a.state !== "unused");
        return [
          {
            device: p.d.hostname,
            uid: p.d.uid,
            channel: p.ch + 1,
            audio_peak_dbfs: round(Math.max(...fs.map((f) => f[0]!))),
            rf_min_dbm: round(Math.min(...rf)),
            rf_avg_dbm: round(rf.reduce((a, b) => a + b, 0) / rf.length),
            antennas,
          },
        ];
      });
      return ok({ durationMs: duration_ms, channels: rows });
    }),
  );

  if (mixer.config.readOnly) return;

  server.registerTool(
    "find_rf_devices",
    {
      title: "Find RF devices",
      description: "Search the network for wireless receivers of one type (connector id or name from list_rf_devices) and list them.",
      inputSchema: {
        connector: z.union([z.number().int(), z.string().min(1)]).describe('Connector id or name, e.g. "ULX-D" or 2'),
        duration_ms: z.number().int().min(500).max(30_000).default(4000),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    safe(async ({ connector, duration_ms }) => {
      const c = await resolveConnector(connector);
      if (!c.canSearch) throw new Error(`${c.manufacturer} ${c.name} receivers can't be searched for; add them with add_rf_device and a hostname`);
      await client.startRfSearch(c.id);
      try {
        await sleep(duration_ms);
        return ok({ connector: `${c.manufacturer} ${c.name}`, results: await client.getRfSearchResults() });
      } finally {
        await client.stopRfSearch().catch(() => {});
      }
    }),
  );

  server.registerTool(
    "add_rf_device",
    {
      title: "Add RF device",
      description: "Add a wireless receiver to Mixing Station by hostname/IP (find_rf_devices lists them, including the search id).",
      inputSchema: {
        connector: z.union([z.number().int(), z.string().min(1)]),
        hostname: z.string().min(1),
        search_id: z.string().optional().describe("The id from find_rf_devices, if it was found by search"),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    safe(async ({ connector, hostname, search_id }) => {
      const c = await resolveConnector(connector);
      await client.addRfDevice({ hostname, connectorId: c.id, ...(search_id ? { searchId: search_id } : {}) });
      return ok({ devices: await client.getRfDevices() });
    }),
  );

  server.registerTool(
    "remove_rf_device",
    {
      title: "Remove RF device",
      description: "Remove a wireless receiver from Mixing Station (by uid from list_rf_devices). Doesn't affect the receiver itself.",
      inputSchema: { uid: z.number().int() },
      annotations: DESTRUCTIVE,
    },
    safe(async ({ uid }) => {
      await client.removeRfDevice(uid);
      return ok({ devices: await client.getRfDevices() });
    }),
  );
}
