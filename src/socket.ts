/**
 * WebSocket client for Mixing Station: used for value subscriptions and metering.
 *
 * Messages are JSON envelopes { path, method, body }. Subscribed value changes arrive with
 * path "/console/data/get/<dataPath>" and body { format, value }; meter frames arrive with
 * path "/console/metering2/<id>" and body { v: number[][] }.
 *
 * The socket is opened lazily and reopened on demand if it drops. Subscriptions are scoped to
 * a single tool call (subscribe → collect → unsubscribe), so nothing needs restoring after a
 * reconnect. Data subscriptions are reference-counted so overlapping calls on the same pattern
 * don't cancel each other. If credentials are configured, each new connection logs in first
 * (WebSocket connections are authenticated per connection).
 */
import { MsConnectionError, type Format } from "./client.js";

export interface Envelope {
  path: string;
  method?: string;
  body?: unknown;
  error?: unknown;
}

export interface MeterParam {
  /** 0 = channel meters, 1 = channel meters + dynamics, 10 = RTA, 11 = RF. */
  type: number;
  /** Global channel index (for types 0/1). */
  index: number;
}

/** Mixing Station allows at most 500 meter values per subscription; type 1 gives up to 6 per channel. */
const MAX_PARAMS_PER_SUBSCRIPTION = 80;
const DATA_PREFIX = "/console/data/get/";
const METER_PREFIX = "/console/metering2/";

export interface SocketOptions {
  timeoutMs: number;
  /** Credentials to log in with on every new connection. */
  credentials?: { user: string; password: string };
}

export class MsSocket {
  private ws?: WebSocket;
  private opening?: Promise<WebSocket>;
  private readonly listeners = new Set<(msg: Envelope) => void>();
  private readonly subscriptionCounts = new Map<string, number>();
  private nextMeterId = 1000;
  private readonly timeoutMs: number;

  constructor(
    private readonly url: string,
    private readonly options: SocketOptions,
  ) {
    this.timeoutMs = options.timeoutMs;
  }

  /** Register a listener for every message (e.g. "/console/onConfigChanged" events). */
  onMessage(fn: (msg: Envelope) => void): () => void {
    return this.listen(fn);
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private open(): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
    if (this.opening) return this.opening;

    this.opening = new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new MsConnectionError(`Timed out opening WebSocket to Mixing Station at ${this.url}`));
      }, this.timeoutMs);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        this.subscriptionCounts.clear();
        const creds = this.options.credentials;
        if (creds) ws.send(JSON.stringify({ path: "/auth/login", method: "POST", body: creds }));
        resolve(ws);
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new MsConnectionError(`Cannot open WebSocket to Mixing Station at ${this.url}`));
      });
      ws.addEventListener("close", () => {
        if (this.ws === ws) this.ws = undefined;
      });
      ws.addEventListener("message", (event) => {
        let msg: Envelope;
        try {
          msg = JSON.parse(String(event.data)) as Envelope;
        } catch {
          return;
        }
        for (const listener of this.listeners) listener(msg);
      });
    }).finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  private async send(path: string, method: "GET" | "POST", body: unknown): Promise<void> {
    const ws = await this.open();
    ws.send(JSON.stringify({ path, method, body }));
  }

  private listen(fn: (msg: Envelope) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close(): void {
    this.ws?.close();
    this.ws = undefined;
  }

  /**
   * Subscribe to a data path pattern for `durationMs` and return what happened.
   * The first value received for each path is its current value (Mixing Station sends the
   * current state on subscribe); any later value is reported as a change.
   */
  async watch(
    pattern: string,
    format: Format,
    durationMs: number,
  ): Promise<{ initial: Map<string, unknown>; changes: { path: string; value: unknown; atMs: number }[] }> {
    const initial = new Map<string, unknown>();
    const changes: { path: string; value: unknown; atMs: number }[] = [];
    const start = Date.now();

    const stop = this.listen((msg) => {
      if (typeof msg.path !== "string" || !msg.path.startsWith(DATA_PREFIX)) return;
      const body = msg.body as { format?: string; value?: unknown } | undefined;
      if (!body || body.format !== format) return;
      const path = msg.path.slice(DATA_PREFIX.length);
      if (!matchesPattern(pattern, path)) return;
      if (!initial.has(path)) initial.set(path, body.value);
      else changes.push({ path, value: body.value, atMs: Date.now() - start });
    });

    const key = `${format}:${pattern}`;
    try {
      this.subscriptionCounts.set(key, (this.subscriptionCounts.get(key) ?? 0) + 1);
      await this.send("/console/data/subscribe", "POST", { path: pattern, format });
      await sleep(durationMs);
    } finally {
      stop();
      const remaining = (this.subscriptionCounts.get(key) ?? 1) - 1;
      if (remaining > 0) this.subscriptionCounts.set(key, remaining);
      else {
        this.subscriptionCounts.delete(key);
        await this.send("/console/data/unsubscribe", "POST", { path: pattern, format }).catch(() => {});
      }
    }
    return { initial, changes };
  }

  /**
   * Collect meter frames for `durationMs`. Returns, per requested param, the list of frames
   * received (each frame is the array of values for that param, in dB).
   */
  async sampleMeters(params: MeterParam[], durationMs: number, intervalMs: number): Promise<number[][][]> {
    const frames: number[][][] = params.map(() => []);
    const chunks: { id: number; offset: number; params: MeterParam[] }[] = [];
    for (let i = 0; i < params.length; i += MAX_PARAMS_PER_SUBSCRIPTION) {
      chunks.push({ id: this.nextMeterId++, offset: i, params: params.slice(i, i + MAX_PARAMS_PER_SUBSCRIPTION) });
    }
    const byId = new Map(chunks.map((c) => [`${METER_PREFIX}${c.id}`, c]));

    const stop = this.listen((msg) => {
      const chunk = byId.get(msg.path);
      if (!chunk) return;
      const v = (msg.body as { v?: number[][] } | undefined)?.v;
      if (!Array.isArray(v)) return;
      v.forEach((values, i) => frames[chunk.offset + i]?.push(values));
    });

    try {
      for (const c of chunks) {
        await this.send("/console/metering2/subscribe", "POST", {
          id: c.id,
          interval: Math.min(1000, Math.max(30, Math.round(intervalMs))),
          binary: false,
          params: c.params,
        });
      }
      await sleep(durationMs);
    } finally {
      stop();
      for (const c of chunks) {
        // Re-subscribing with no params is the documented way to stop a meter subscription.
        await this.send("/console/metering2/subscribe", "POST", { id: c.id, interval: 1000, binary: false, params: [] }).catch(
          () => {},
        );
      }
    }
    return frames;
  }
}

/** Match a data path against a subscription pattern: "*" matches one segment; a trailing "*" matches the rest. */
export function matchesPattern(pattern: string, path: string): boolean {
  const p = pattern.split(".");
  const s = path.split(".");
  for (let i = 0; i < p.length; i++) {
    const seg = p[i]!;
    if (i === p.length - 1 && seg === "*") return s.length >= p.length;
    if (i >= s.length) return false;
    if (seg !== "*" && seg !== s[i]) return false;
  }
  return p.length === s.length;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
