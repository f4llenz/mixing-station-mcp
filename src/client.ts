/**
 * HTTP client for Mixing Station's REST API.
 *
 * Endpoints were taken from the API explorer bundled with the app (served at the API port)
 * and verified against Mixing Station connected to an Allen & Heath SQ-6.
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

export interface MixerInfo {
  consoleId: number;
  name: string;
  manufacturer: string;
  currentModel?: string;
  models?: string[];
}

export interface PathNode {
  name?: string;
  val?: string[];
  child?: Record<string, PathNode>;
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
  private cookie?: string;

  constructor(readonly options: ClientOptions) {}

  get baseUrl(): string {
    return this.options.baseUrl;
  }

  get wsUrl(): string {
    return this.options.baseUrl.replace(/^http/, "ws") + "/";
  }

  async request<T>(method: "GET" | "POST", path: string, body?: unknown, retryAuth = true): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.cookie) headers["Cookie"] = this.cookie;

    let res: Response;
    try {
      res = await fetch(this.options.baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (err) {
      const cause = describeFetchError(err);
      throw new MsConnectionError(
        `Cannot reach Mixing Station at ${this.options.baseUrl} (${cause}). ` +
          `Check the app is running and "HTTP REST" is enabled in its global settings on this port.`,
      );
    }

    if ((res.status === 401 || res.status === 403) && retryAuth && this.options.password !== undefined) {
      await this.login();
      return this.request<T>(method, path, body, false);
    }

    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();

    // Unknown routes fall through to the web UI and come back as 200 text/html.
    if (!contentType.includes("json")) {
      if (!res.ok) throw new MsApiError(`${method} ${path} failed: HTTP ${res.status} ${text.slice(0, 200)}`, res.status);
      if (res.status === 204 || text === "") return undefined as T;
      throw new MsApiError(`${method} ${path}: not an API endpoint in this version of Mixing Station`, 404);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new MsApiError(`${method} ${path}: invalid JSON response`, res.status);
    }

    if (!res.ok) {
      const msg =
        json && typeof json === "object" && "errorMsg" in json ? String((json as { errorMsg: unknown }).errorMsg) : text;
      throw new MsApiError(msg, res.status);
    }
    return json as T;
  }

  /**
   * Best-effort login for password-protected write access. The exact auth scheme is not
   * documented publicly; this posts credentials and keeps any session cookie that comes back.
   */
  async login(): Promise<void> {
    const res = await fetch(this.options.baseUrl + "/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user: this.options.user ?? "", password: this.options.password ?? "" }),
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });
    if (!res.ok) {
      throw new MsApiError(`Login to Mixing Station failed: HTTP ${res.status} ${await res.text()}`, res.status);
    }
    const cookies = res.headers.getSetCookie?.() ?? [];
    if (cookies.length > 0) this.cookie = cookies.map((c) => c.split(";")[0]).join("; ");
  }

  getAppState(): Promise<AppState> {
    return this.request("GET", "/app/state");
  }

  getAuthInfo(): Promise<{ roles?: string[] }> {
    return this.request("GET", "/auth/info");
  }

  getCurrentMixer(): Promise<MixerInfo> {
    return this.request("GET", "/app/mixers/current");
  }

  getAvailableMixers(): Promise<{ consoles: MixerInfo[] }> {
    return this.request("GET", "/app/mixers/available");
  }

  getConsoleInfo(): Promise<ConsoleInfo> {
    return this.request("GET", "/console/information");
  }

  async getMixTargets(): Promise<MixTarget[]> {
    const res = await this.request<{ targets: MixTarget[] }>("GET", "/console/mixTargets");
    return res.targets;
  }

  getPathTree(): Promise<PathNode> {
    return this.request("GET", "/console/data/paths");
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
    const res = await this.request<DataValue>("GET", `/console/data/get/${encodeURIComponent(path)}/${format}`);
    return res.value;
  }

  async setValue(path: string, value: unknown, format: Format = "val"): Promise<unknown> {
    const res = await this.request<DataValue>("POST", `/console/data/set/${encodeURIComponent(path)}/${format}`, {
      format,
      value,
    });
    return res.value;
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

function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.name === "TimeoutError") return "timed out";
  const cause = err.cause as { code?: string; message?: string } | undefined;
  return cause?.code ?? (cause?.message || err.message || "network error");
}
