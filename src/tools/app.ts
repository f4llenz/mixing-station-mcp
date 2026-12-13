import { z } from "zod";
import type { ChannelRef } from "../channels.js";
import type { MixerInfo } from "../client.js";
import { sleep } from "../socket.js";
import { autoSnapshot, channelRef, DESTRUCTIVE, ok, READ, safe, WRITE, type ToolContext } from "./util.js";

const mixerTypeSchema = z
  .union([z.number().int(), z.string().min(1)])
  .describe('Mixer family as listed by list_mixer_models: name ("SQ", "X32/M32", "Wing", "dLive"), a model ("SQ-6"), or its consoleId');

export function registerAppTools(ctx: ToolContext): void {
  const { server, mixer } = ctx;
  const { client } = mixer;

  async function resolveFamily(ref: number | string): Promise<{ family: MixerInfo; modelId?: number; modelName?: string }> {
    const all = await client.getAvailableMixers();
    if (typeof ref === "number" || /^\d+$/.test(String(ref))) {
      const f = all.find((m) => m.consoleId === Number(ref));
      if (!f) throw new Error(`No mixer family with consoleId ${ref}`);
      return { family: f };
    }
    const want = String(ref).trim().toLowerCase();
    const byName = all.filter((m) => m.name.toLowerCase() === want || `${m.manufacturer} ${m.name}`.toLowerCase() === want);
    if (byName.length === 1) return { family: byName[0]! };
    for (const f of all) {
      const model = f.modelEnums?.find((e) => e.name.toLowerCase() === want);
      if (model) return { family: f, modelId: model.id, modelName: model.name };
      if (f.supportedHardwareModels?.some((h) => h.toLowerCase() === want)) return { family: f };
    }
    const partial = all.filter((m) => `${m.manufacturer} ${m.name} ${(m.models ?? []).join(" ")}`.toLowerCase().includes(want));
    if (partial.length === 1) return { family: partial[0]! };
    throw new Error(
      partial.length > 1
        ? `"${ref}" matches several mixer families: ${partial.map((m) => `${m.manufacturer} ${m.name}`).join(", ")}`
        : `Unknown mixer type "${ref}". Use list_mixer_models to see what Mixing Station supports.`,
    );
  }

  async function waitForState(predicate: (top: string) => boolean, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    let state = await client.getAppState();
    while (!predicate(state.topState.toLowerCase()) && Date.now() < deadline) {
      await sleep(300);
      state = await client.getAppState();
    }
    return state;
  }

  /** "connected" is reported before the console data is ready; wait until it can be read. */
  async function waitForConsole(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await client.getConsoleInfo();
        return true;
      } catch {
        await sleep(300);
      }
    }
    return false;
  }

  /**
   * Disconnect, first saving a safety snapshot if a mixer is connected: an offline mixer's state
   * is lost on disconnect, and a real desk's state is worth having before switching away.
   */
  async function disconnect(reason: string) {
    const state = await client.getAppState();
    const snapshot = state.topState.toLowerCase() === "connected" ? await autoSnapshot(ctx, reason) : undefined;
    await client.disconnectMixer();
    await waitForState((s) => s === "idle", 10_000);
    mixer.invalidateLayout();
    return snapshot;
  }

  async function requireIdleOrDisconnect(disconnectFirst: boolean | undefined) {
    const state = await client.getAppState();
    if (state.topState.toLowerCase() === "idle") return { disconnected: false, safetySnapshot: undefined };
    if (!disconnectFirst) {
      const current = await client.getCurrentMixer().catch(() => undefined);
      throw new Error(
        `Mixing Station is currently ${state.topState.toLowerCase()}${current ? ` to ${current.manufacturer} ${current.currentModel ?? current.name}` : ""}. ` +
          `Pass disconnect_current: true to disconnect it first (the desk keeps running; Mixing Station just stops controlling it).`,
      );
    }
    return { disconnected: true, safetySnapshot: await disconnect("disconnecting to switch mixers") };
  }

  // ───────────── Reading ─────────────

  server.registerTool(
    "list_mixer_models",
    {
      title: "List mixer models",
      description: "Mixer families and models that Mixing Station supports (for find_mixers, connect_mixer and start_offline_mode).",
      inputSchema: { query: z.string().optional().describe('Filter, e.g. "Allen" or "X32"') },
      annotations: READ,
    },
    safe(async ({ query }) => {
      const all = await client.getAvailableMixers();
      const q = query?.toLowerCase();
      return ok(
        all
          .filter((m) => !q || `${m.manufacturer} ${m.name} ${(m.models ?? []).join(" ")}`.toLowerCase().includes(q))
          .map((m) => ({
            manufacturer: m.manufacturer,
            family: m.name,
            consoleId: m.consoleId,
            models: m.modelEnums?.map((e) => e.name) ?? m.models,
            hardware: m.supportedHardwareModels,
            canSearch: m.canSearch,
          })),
      );
    }),
  );

  server.registerTool(
    "list_network_interfaces",
    {
      title: "List network interfaces",
      description:
        "Network interfaces Mixing Station can use, with IP, subnet and which one is primary (used to search for and talk to mixers). Useful on a machine with separate mixer and internet networks.",
      annotations: READ,
    },
    safe(async () => ok(await client.getNetworkInterfaces())),
  );

  server.registerTool(
    "get_selected_channel",
    {
      title: "Selected channel",
      description: "The channel currently selected in Mixing Station's user interface (index is the global channel index).",
      annotations: READ,
    },
    safe(async () => ok(await client.getSelectedChannel())),
  );

  if (mixer.config.readOnly) return;

  // ───────────── Connection ─────────────

  server.registerTool(
    "find_mixers",
    {
      title: "Find mixers",
      description:
        "Search the network for mixers of one family and list them (IP, name, model, firmware). Mixing Station can only search while not connected: pass disconnect_current: true to disconnect from the current mixer first.",
      inputSchema: {
        mixer_type: mixerTypeSchema,
        duration_ms: z.number().int().min(500).max(30_000).default(4000),
        disconnect_current: z.boolean().optional(),
      },
      annotations: DESTRUCTIVE,
    },
    safe(async ({ mixer_type, duration_ms, disconnect_current }) => {
      const { family } = await resolveFamily(mixer_type);
      if (family.canSearch === false) throw new Error(`Mixing Station can't search for ${family.name} mixers; use connect_mixer with an IP`);
      const previous = await requireIdleOrDisconnect(disconnect_current);
      await client.startMixerSearch(family.consoleId);
      let results;
      try {
        await sleep(duration_ms);
        results = await client.getMixerSearchResults();
      } finally {
        // A search keeps Mixing Station in the "connecting/searching" state; disconnecting ends it.
        await client.disconnectMixer().catch(() => {});
        await waitForState((s) => s === "idle", 10_000).catch(() => undefined);
      }
      return ok({
        family: `${family.manufacturer} ${family.name}`,
        consoleId: family.consoleId,
        disconnectedPrevious: previous.disconnected,
        ...(previous.safetySnapshot ? { safetySnapshot: previous.safetySnapshot } : {}),
        results,
        next: results.length ? "connect_mixer with one of these IPs" : "Nothing found: check the network (list_network_interfaces) or connect_mixer with a known IP",
      });
    }),
  );

  server.registerTool(
    "connect_mixer",
    {
      title: "Connect to mixer",
      description:
        "Connect Mixing Station to a mixer at an IP address (find_mixers lists them). Waits until connected and synchronized. If Mixing Station is already connected, pass disconnect_current: true.",
      inputSchema: {
        mixer_type: mixerTypeSchema,
        ip: z.string().min(1).describe("Mixer IP address, e.g. 192.168.1.50"),
        disconnect_current: z.boolean().optional(),
        timeout_ms: z.number().int().min(1000).max(120_000).default(30_000),
      },
      annotations: DESTRUCTIVE,
    },
    safe(async ({ mixer_type, ip, disconnect_current, timeout_ms }) => {
      const { family } = await resolveFamily(mixer_type);
      const previous = await requireIdleOrDisconnect(disconnect_current);
      const started = Date.now();
      await client.connectMixer(family.consoleId, ip);
      const state = await waitForState((s) => s === "connected", timeout_ms);
      mixer.invalidateLayout();
      const connected = state.topState.toLowerCase() === "connected" && (await waitForConsole(Math.max(2000, timeout_ms - (Date.now() - started))));
      const current = connected ? await client.getCurrentMixer() : undefined;
      return ok({
        connected,
        appState: state,
        disconnectedPrevious: previous.disconnected,
        ...(previous.safetySnapshot ? { safetySnapshot: previous.safetySnapshot } : {}),
        ...(current ? { mixer: { manufacturer: current.manufacturer, family: current.name, model: current.currentModel } } : {}),
        ...(!connected ? { note: `Still ${state.topState}/${state.state} after ${timeout_ms} ms; check the IP and network (list_network_interfaces)` } : {}),
      });
    }),
  );

  server.registerTool(
    "start_offline_mode",
    {
      title: "Start offline mode",
      description:
        "Start Mixing Station in offline (demo) mode for a mixer model, with no hardware, e.g. to prepare a show or test. If Mixing Station is already connected, pass disconnect_current: true.",
      inputSchema: {
        mixer_type: mixerTypeSchema,
        model: z.string().optional().describe('Model within the family, e.g. "SQ-6" (default: the first model)'),
        disconnect_current: z.boolean().optional(),
      },
      annotations: DESTRUCTIVE,
    },
    safe(async ({ mixer_type, model, disconnect_current }) => {
      const resolved = await resolveFamily(mixer_type);
      const enums = resolved.family.modelEnums ?? [];
      let modelId = resolved.modelId;
      if (model) {
        const m = enums.find((e) => e.name.toLowerCase() === model.trim().toLowerCase());
        if (!m) throw new Error(`Unknown model "${model}" for ${resolved.family.name}. Models: ${enums.map((e) => e.name).join(", ")}`);
        modelId = m.id;
      }
      modelId ??= enums[0]?.id ?? 0;
      const previous = await requireIdleOrDisconnect(disconnect_current);
      await client.startOfflineMode(resolved.family.consoleId, modelId);
      const state = await waitForState((s) => s === "connected", 30_000);
      await waitForConsole(15_000);
      mixer.invalidateLayout();
      const current = await client.getCurrentMixer();
      return ok({
        appState: state,
        disconnectedPrevious: previous.disconnected,
        ...(previous.safetySnapshot ? { safetySnapshot: previous.safetySnapshot } : {}),
        note: "Offline mode starts from the model's default state. To bring back a previous setup, use restore_snapshot.",
        mixer: current ? { manufacturer: current.manufacturer, family: current.name, model: current.currentModel } : null,
      });
    }),
  );

  server.registerTool(
    "disconnect_mixer",
    {
      title: "Disconnect mixer",
      description:
        "Disconnect Mixing Station from the mixer. A real desk keeps running with its current settings; Mixing Station (and this server) just stop controlling it. An offline (demo) mixer's state is discarded. A safety snapshot is taken first, so the setup can be restored later with restore_snapshot.",
      annotations: DESTRUCTIVE,
    },
    safe(async () => {
      const snapshot = await disconnect("disconnecting");
      return ok({ appState: await client.getAppState(), ...(snapshot ? { safetySnapshot: snapshot } : {}) });
    }),
  );

  // ───────────── App settings & UI ─────────────

  server.registerTool(
    "set_primary_network_interface",
    {
      title: "Set primary network interface",
      description:
        "Choose which network interface Mixing Station uses as primary (for mixer search and connections), e.g. the Ethernet port on the mixer network. Names come from list_network_interfaces.",
      inputSchema: { name: z.string().min(1).describe('Interface name, e.g. "en7"') },
      annotations: WRITE,
    },
    safe(async ({ name }) => {
      const nics = await client.getNetworkInterfaces();
      if (!nics.some((n) => n.name === name)) {
        throw new Error(`No interface "${name}". Available: ${nics.map((n) => `${n.name} (${n.ipAddress})`).join(", ")}`);
      }
      await client.setPrimaryNetworkInterface(name);
      return ok(await client.getNetworkInterfaces());
    }),
  );

  server.registerTool(
    "select_channel",
    {
      title: "Select channel in app",
      description: "Select a channel in Mixing Station's user interface (as if tapped on screen). Doesn't change the mixer.",
      inputSchema: { channel: channelRef },
      annotations: WRITE,
    },
    safe(async ({ channel }) => {
      const map = await mixer.getChannelMap();
      const c = map.resolve(channel as ChannelRef);
      await client.selectChannel(c.index);
      return ok(await client.getSelectedChannel());
    }),
  );

  server.registerTool(
    "save_app_settings",
    {
      title: "Save app settings",
      description: "Make Mixing Station save its current app settings (layouts, IDCAs, RF devices, network choice…) to disk. Doesn't change the mixer.",
      annotations: WRITE,
    },
    safe(async () => {
      await client.saveAppSettings();
      return ok({ saved: true });
    }),
  );

  server.registerTool(
    "mixer_login",
    {
      title: "Log in to mixer",
      description:
        "Log in to the mixer itself with a user account, for desks that have user profiles/permissions (get_status lists mixer users when there are any). This is the desk's login, not Mixing Station's API password.",
      inputSchema: { user: z.string(), password: z.string() },
      annotations: WRITE,
    },
    safe(async ({ user, password }) => ok({ success: await client.consoleLogin(user, password) })),
  );
}
