/**
 * HTTP client for Mixing Station's REST API.
 *
 * The authoritative reference is the OpenAPI spec the app serves at <MS_URL>/openapi.json
 * (API version 1.2 at the time of writing). Behaviour noted here was verified against
 * Mixing Station 3.3.0 connected to an Allen & Heath SQ-6 (demo mode).
 */

export type Format = "val" | "norm";

export interface DataValue {
  format: Format;
  value: unknown;
}

export interface EnumOption {
  name: string;
  id: number;
  channel?: { offset: number; type: number };
}

export interface Definition {
  type: string; // "float" | "integer" | "boolean" | "string" | "enum" | ...
  title?: string;
  unit?: string;
  min?: number;
  max?: number;
  delta?: number;
  tap?: boolean;
  enums?: EnumOption[];
  /** Human-readable constraints, e.g. ["ASCII text", "Max length 6"] for SQ channel names. */
  constraints?: string[];
}

export interface AppState {
  msg: string;
  progress: number;
  state: string;
  topState: string;
}

export interface ChannelType {
  type: number;
  name: string;
  shortName: string;
  offset: number;
  count: number;
  stereo: boolean;
}

export interface ConsoleInfo {
  totalChannels: number;
  channelTypes: ChannelType[];
  channelColors?: { name: string; styleClass?: string }[];
  rtaFrequencies?: number[];
  dbfsOffset?: number;
}

export interface MixTarget {
  id: number;
  name: string;
  isChannel: boolean;
  channelIndex: number;
}

export interface ModelEnum {
  name: string;
  id: number;
}

export interface MixerInfo {
  consoleId: number;
  name: string;
  manufacturer: string;
  manufacturerId?: number;
  currentModel?: string;
  currentModelId?: number;
  models?: string[];
  supportedHardwareModels?: string[];
  modelEnums?: ModelEnum[];
  canSearch?: boolean;
}

export interface PathNode {
  name?: string;
  val?: string[];
  child?: Record<string, PathNode>;
}

/** A channel as the preset/IDCA endpoints address it: channel type id + zero-based offset within that type. */
export interface ChannelAddress {
  type: number;
  offset: number;
}

export interface PresetScope {
  name: string;
  bitPos: number;
}

export interface MsScene {
  data: unknown;
  globalScope: number;
  channelScopes: { src: ChannelAddress; dest: ChannelAddress; scope: number }[];
}

export interface ChannelPreset {
  data: unknown;
  scope: number;
  channel: ChannelAddress;
}

export interface Idca {
  index: number;
  members: ChannelAddress[];
}

export interface NetworkInterface {
  name: string;
  displayName: string;
  ipAddress: string;
  subnetMask: string;
  isPrimary: boolean;
  overridePrimary: boolean;
}

export interface MixerSearchResult {
  ip: string;
  name: string;
  model: string;
  modelId: number;
  version: string;
}

export interface RfConnectorGroup {
  id: number;
  name: string;
  connectors: { id: number; name: string; models: string[]; canSearch: boolean }[];
}

export interface RfDevice {
  uid: number;
  hostname: string;
  searchId?: string;
  connectorId: number;
}

export interface AuthInfo {
  roles?: string[];
  publicMixes?: { ref: ChannelAddress; sendTarget: number }[];
  token?: string;
}

/** The API answered, but with an error (bad path, bad value, permission...). */
export class MsApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "MsApiError";
  }
}

/** Mixing Station could not be reached at all. */
export class MsConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MsConnectionError";
  }
}

export interface ClientOptions {
  baseUrl: string;
  timeoutMs: number;
  user?: string;
  password?: string;
}

export class MixingStationClient {
  private token?: string;
  private loggingIn?: Promise<void>;

  constructor(readonly options: ClientOptions) {}

  get baseUrl(): string {
    return this.options.baseUrl;
  }

  get wsUrl(): string {
    return this.options.baseUrl.replace(/^http/, "ws") + "/";
  }

  get hasCredentials(): boolean {
    return this.options.password !== undefined;
  }

  /** Returns parsed JSON (or undefined for empty bodies) plus the raw text. */
  private async raw(method: "GET" | "POST", path: string, body?: unknown, retryAuth = true): Promise<{ json: unknown; text: string }> {
    if (this.hasCredentials && !this.token && path !== "/auth/login") await this.login();

    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.token) headers["Authorization"] = `Bearer ${this.token}`;

    let res: Response;
    try {
      res = await fetch(this.options.baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (err) {
      throw new MsConnectionError(
        `Cannot reach Mixing Station at ${this.options.baseUrl} (${describeFetchError(err)}). ` +
          `Check the app is running and "HTTP REST" is enabled in its global settings on this port.`,
      );
    }

    if ((res.status === 401 || res.status === 403) && retryAuth && this.hasCredentials && path !== "/auth/login") {
      this.token = undefined;
      await this.login();
      return this.raw(method, path, body, false);
    }

    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();

    // Unknown routes fall through to the web UI and come back as 200 text/html.
    if (!contentType.includes("json")) {
      if (!res.ok) throw new MsApiError(`${method} ${path} failed: HTTP ${res.status} ${text.slice(0, 200)}`, res.status);
      if (res.status === 204 || text === "") return { json: undefined, text };
      throw new MsApiError(`${method} ${path}: not an API endpoint in this version of Mixing Station`, 404);
    }

    let json: unknown;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch {
      throw new MsApiError(`${method} ${path}: invalid JSON response`, res.status);
    }

    if (!res.ok) {
      const msg =
        json && typeof json === "object" && "errorMsg" in json ? String((json as { errorMsg: unknown }).errorMsg) : text;
      const hint = res.status === 401 || res.status === 403 ? " (API write access may be password-protected: set MS_USER/MS_PASSWORD)" : "";
      throw new MsApiError(msg + hint, res.status);
    }
    return { json, text };
  }

  async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    return (await this.raw(method, path, body)).json as T;
  }

  /**
   * Log in to the Mixing Station API (POST /auth/login). The returned token is sent as
   * "Authorization: Bearer <token>" on every later request.
   */
  login(): Promise<void> {
    this.loggingIn ??= (async () => {
      try {
        const res = await this.raw("POST", "/auth/login", { user: this.options.user ?? "", password: this.options.password ?? "" }, false);
        const info = res.json as AuthInfo | undefined;
        if (!info?.token) throw new MsApiError("Mixing Station login returned no token", 500);
        this.token = info.token;
      } catch (err) {
        if (err instanceof MsApiError) throw new MsApiError(`Login to Mixing Station failed: ${err.message}`, err.status);
        throw err;
      } finally {
        this.loggingIn = undefined;
      }
    })();
    return this.loggingIn;
  }

  // ───────────── App ─────────────

  getAppState(): Promise<AppState> {
    return this.request("GET", "/app/state");
  }

  getAuthInfo(): Promise<AuthInfo> {
    return this.request("GET", "/auth/info");
  }

  /** The mixer Mixing Station is set up for; undefined when it isn't connected or offline (empty response). */
  async getCurrentMixer(): Promise<MixerInfo | undefined> {
    return (await this.request<MixerInfo | undefined>("GET", "/app/mixers/current")) ?? undefined;
  }

  async getAvailableMixers(): Promise<MixerInfo[]> {
    return (await this.request<{ consoles: MixerInfo[] }>("GET", "/app/mixers/available")).consoles;
  }

  connectMixer(consoleId: number, ip: string): Promise<void> {
    return this.request("POST", "/app/mixers/connect", { consoleId, ip });
  }

  disconnectMixer(): Promise<void> {
    return this.request("POST", "/app/mixers/disconnect");
  }

  startMixerSearch(consoleId: number): Promise<void> {
    return this.request("POST", "/app/mixers/search", { consoleId });
  }

  async getMixerSearchResults(): Promise<MixerSearchResult[]> {
    return (await this.request<{ results: MixerSearchResult[] }>("GET", "/app/mixers/searchResults")).results ?? [];
  }

  startOfflineMode(consoleId: number, modelId: number): Promise<void> {
    return this.request("POST", "/app/mixers/offline", { consoleId, modelId });
  }

  async getNetworkInterfaces(): Promise<NetworkInterface[]> {
    return (await this.request<{ interfaces: NetworkInterface[] }>("GET", "/app/network/interfaces")).interfaces ?? [];
  }

  async setPrimaryNetworkInterface(name: string): Promise<NetworkInterface[]> {
    return (await this.request<{ interfaces?: NetworkInterface[] }>("POST", "/app/network/interfaces/primary", { name }))?.interfaces ?? [];
  }

  saveAppSettings(): Promise<void> {
    return this.request("POST", "/app/save");
  }

  getSelectedChannel(): Promise<{ genericName: string; name: string; index: number }> {
    return this.request("GET", "/app/ui/selectedChannel");
  }

  /** Note: this is a GET that changes the app's selected channel. */
  selectChannel(nameOrIndex: string | number): Promise<unknown> {
    return this.request("GET", `/app/ui/selectedChannel/${encodeURIComponent(String(nameOrIndex))}`);
  }

  // ───────────── MS presets & scenes ─────────────

  getPresetScopes(): Promise<{ channel: PresetScope[]; global: PresetScope[] }> {
    return this.request("GET", "/app/presets/scopes");
  }

  /** Returns the whole current mixer state as an MS Scene (read-only; nothing is stored in the app). */
  createScene(): Promise<MsScene> {
    return this.request("POST", "/app/presets/scenes/create");
  }

  applyScene(scene: MsScene): Promise<void> {
    return this.request("POST", "/app/presets/scenes/apply", scene);
  }

  createChannelPreset(src: ChannelAddress, scope: number): Promise<ChannelPreset> {
    return this.request("POST", "/app/presets/channel/create", { src, scope });
  }

  applyChannelPreset(preset: ChannelPreset): Promise<void> {
    return this.request("POST", "/app/presets/channel/apply", preset);
  }

  getPresetState(): Promise<{ progress?: number; state?: string }> {
    return this.request("GET", "/app/presets/state");
  }

  getPresetLastError(): Promise<Record<string, unknown>> {
    return this.request("GET", "/app/presets/lastError");
  }

  // ───────────── IDCAs ─────────────

  async listIdcas(): Promise<Idca[]> {
    return (await this.request<{ dcas: Idca[] }>("GET", "/app/idcas")).dcas ?? [];
  }

  createIdca(members: ChannelAddress[]): Promise<Idca> {
    return this.request("POST", "/app/idcas", { members });
  }

  updateIdca(index: number, members: ChannelAddress[]): Promise<unknown> {
    return this.request("POST", `/app/idcas/${index}`, { members });
  }

  deleteIdca(index: number): Promise<void> {
    return this.request("POST", `/app/idcas/${index}/delete`);
  }

  rearrangeIdcas(newIndices: number[]): Promise<unknown> {
    return this.request("POST", "/app/idcas/rearrange", { newIndices });
  }

  // ───────────── Mixer (console) auth ─────────────

  async getConsoleUsers(): Promise<unknown[]> {
    return (await this.request<{ users?: unknown[] }>("GET", "/console/auth/info")).users ?? [];
  }

  async consoleLogin(user: string, password: string): Promise<boolean> {
    return (await this.request<{ success?: boolean }>("POST", "/console/auth/login", { user, password })).success === true;
  }

  // ───────────── RF ─────────────

  async getRfConnectors(): Promise<RfConnectorGroup[]> {
    return (await this.request<{ items: RfConnectorGroup[] }>("GET", "/rf/connectors")).items ?? [];
  }

  async getRfDevices(): Promise<RfDevice[]> {
    return (await this.request<{ devices: RfDevice[] }>("GET", "/rf/devices")).devices ?? [];
  }

  startRfSearch(connectorId: number): Promise<void> {
    return this.request("POST", "/rf/search/start", { connectorId });
  }

  async getRfSearchResults(): Promise<{ hostname: string; name: string; id: string }[]> {
    return (await this.request<{ results: { hostname: string; name: string; id: string }[] }>("GET", "/rf/search/results")).results ?? [];
  }

  stopRfSearch(): Promise<void> {
    return this.request("POST", "/rf/search/stop");
  }

  addRfDevice(device: { hostname: string; connectorId: number; searchId?: string }): Promise<void> {
    return this.request("POST", "/rf/devices/add", device);
  }

  removeRfDevice(uid: number): Promise<void> {
    return this.request("POST", `/rf/devices/remove/${uid}`);
  }

  // ───────────── Console data ─────────────

  getConsoleInfo(): Promise<ConsoleInfo> {
    return this.request("GET", "/console/information");
  }

  async getMixTargets(): Promise<MixTarget[]> {
    return (await this.request<{ targets: MixTarget[] }>("GET", "/console/mixTargets")).targets;
  }

  getPathTree(): Promise<PathNode> {
    return this.request("GET", "/console/data/paths");
  }

  getSubPaths(path: string): Promise<PathNode> {
    return this.request("GET", `/console/data/paths/${encodeURIComponent(path)}`);
  }

  async getCategories(): Promise<Category[]> {
    return (await this.request<{ categories: Category[] }>("GET", "/console/data/categories")).categories ?? [];
  }

  async getDefinition(path: string): Promise<Definition> {
    const res = await this.request<{ value?: Definition; node?: unknown }>(
      "GET",
      `/console/data/definitions2/${encodeURIComponent(path)}`,
    );
    if (!res.value) throw new MsApiError(`"${path}" is a group of parameters, not a single parameter`, 400);
    return res.value;
  }

  async getValue(path: string, format: Format = "val"): Promise<unknown> {
    return (await this.getValueInfo(path, format)).value;
  }

  /**
   * Value plus whether the server serialized it as a decimal ("4.0" vs "4"). Mixing Station
   * sends literal-valued parameters as floats even when they are defined as enums.
   */
  async getValueInfo(path: string, format: Format = "val"): Promise<{ value: unknown; decimal: boolean }> {
    const { json, text } = await this.raw("GET", `/console/data/get/${encodeURIComponent(path)}/${format}`);
    return { value: (json as DataValue).value, decimal: /"value"\s*:\s*-?\d+\.\d+/.test(text) };
  }

  /** Set a value. `fadeMs` makes Mixing Station move to the value gradually over that time. */
  async setValue(path: string, value: unknown, format: Format = "val", fadeMs?: number): Promise<unknown> {
    const body: Record<string, unknown> = { format, value };
    if (fadeMs !== undefined && fadeMs > 0) body.fade = fadeMs;
    const res = await this.request<DataValue>("POST", `/console/data/set/${encodeURIComponent(path)}/${format}`, body);
    return res.value;
  }

  /** Convert between real units and normalized 0–1 for a parameter. */
  async convert(path: string, direction: "vton" | "ntov", value: number): Promise<number> {
    const res = await this.request<DataValue>("GET", `/convert/${encodeURIComponent(path)}/${direction}/${value}`);
    return Number(res.value);
  }

  /** Read many values in parallel (bounded). Never throws for individual paths. */
  async getValues(
    paths: string[],
    format: Format = "val",
    concurrency = 32,
  ): Promise<Map<string, { value?: unknown; error?: string }>> {
    const out = new Map<string, { value?: unknown; error?: string }>();
    let next = 0;
    const worker = async () => {
      while (next < paths.length) {
        const path = paths[next++]!;
        try {
          out.set(path, { value: await this.getValue(path, format) });
        } catch (err) {
          if (err instanceof MsConnectionError) throw err;
          out.set(path, { error: err instanceof Error ? err.message : String(err) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, paths.length) }, worker));
    return out;
  }
}

export interface Category {
  id: number;
  name: string;
  description: string;
  children: Category[];
}

function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.name === "TimeoutError") return "timed out";
  const cause = err.cause as { code?: string; message?: string } | undefined;
  return cause?.code ?? (cause?.message || err.message || "network error");
}
