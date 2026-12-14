import { WebSocket } from "ws";
import type {
  HudSnapshot,
  NodeHelloPayload,
  NodeTunnelFrame,
  RelayCapability,
  RelayConfig,
  RpcRequestFrame,
  RpcResponseFrame,
  WsEvent,
} from "@my-agent-hud/shared";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const BACKOFF_STEPS_MS = [1000, 2000, 4000, 8000, 15_000, 30_000];
const CAPABILITIES: RelayCapability[] = ["snapshot", "protocol", "approvals", "messages", "focus"];

export interface RelayClientOptions {
  config: RelayConfig;
  appVersion: string;
  getLocalPort: () => number;
  getPairingToken: () => string;
  getSnapshot: () => Promise<HudSnapshot>;
  getRevision: () => number;
  getDirectUrls?: () => string[];
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  backoffStepsMs?: number[];
  jitterFactor?: number;
  onStatusChange?: (connected: boolean) => void;
}

function resolveNodeWsUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.pathname === "/" || parsed.pathname === "") {
    parsed.pathname = "/ws/node";
  }
  return parsed.toString();
}

function normalizePlatform(platform: NodeJS.Platform): "win32" | "darwin" | "linux" {
  if (platform === "win32" || platform === "darwin") return platform;
  return "linux";
}

/**
 * Outbound WSS tunnel client that registers this desktop node with cloud-relay,
 * maintains heartbeats, forwards incoming rpc.request frames to the local HTTP server,
 * and pushes live WsEvents upstream as event.push frames.
 */
export class RelayClient {
  private readonly options: RelayClientOptions;
  private ws: WebSocket | null = null;
  private started = false;
  private stopped = false;
  private registered = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private heartbeatTimeoutTimer: NodeJS.Timeout | undefined;

  constructor(options: RelayClientOptions) {
    this.options = options;
  }

  get isConnected(): boolean {
    return this.registered && this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    if (this.started || !this.options.config.enabled || !this.options.config.url) return;
    this.started = true;
    this.stopped = false;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.clearTimers();
    this.setRegistered(false);
    const socket = this.ws;
    this.ws = null;
    if (!socket) return;
    if (socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>(resolve => {
      const done = () => resolve();
      socket.once("close", done);
      socket.terminate();
    });
  }

  pushEvent(event: WsEvent): boolean {
    if (!this.isConnected) return false;
    return this.sendFrame({
      type: "event.push",
      deviceId: this.options.config.deviceId,
      event,
    });
  }

  private connect(): void {
    if (this.stopped) return;
    const { config } = this.options;
    const wsUrl = resolveNodeWsUrl(config.url);
    const socket = new WebSocket(wsUrl, {
      handshakeTimeout: DEFAULT_HEARTBEAT_TIMEOUT_MS,
      maxPayload: MAX_FRAME_BYTES,
      headers: {
        Authorization: `Bearer ${config.deviceSecret}`,
        "X-Device-Id": config.deviceId,
      },
    });
    this.ws = socket;

    socket.on("open", () => {
      if (this.ws !== socket || this.stopped) return;
      this.sendFrame({ type: "node.hello", payload: this.buildHelloPayload() });
      this.heartbeatTimeoutTimer = setTimeout(() => socket.terminate(), DEFAULT_HEARTBEAT_TIMEOUT_MS);
    });

    socket.on("message", data => {
      if (this.ws !== socket || this.stopped) return;
      void this.handleMessage(data.toString(), socket);
    });

    socket.on("pong", () => {
      if (this.ws !== socket || !this.registered) return;
      this.clearHeartbeatTimeout();
    });

    socket.on("close", () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearHeartbeatTimers();
      this.setRegistered(false);
      this.scheduleReconnect();
    });

    socket.on("error", () => {
      // Close event handles cleanup and backoff reconnect.
    });
  }

  private buildHelloPayload(): NodeHelloPayload {
    const { config, appVersion, getDirectUrls } = this.options;
    return {
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      platform: normalizePlatform(process.platform),
      arch: process.arch,
      appVersion,
      directUrls: getDirectUrls?.(),
      capabilities: CAPABILITIES.filter(c => c !== "focus" || config.allowRemoteFocus === true),
    };
  }

  private async handleMessage(raw: string, socket: WebSocket): Promise<void> {
    let frame: NodeTunnelFrame;
    try {
      frame = JSON.parse(raw) as NodeTunnelFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;

    switch (frame.type) {
      case "node.hello_ack": {
        if (this.registered) return;
        this.reconnectAttempt = 0;
        this.setRegistered(true);
        const intervalMs = this.options.heartbeatIntervalMs
          ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
        this.startHeartbeat(intervalMs);
        try {
          const data = await this.options.getSnapshot();
          if (this.ws === socket) this.pushEvent({ type: "snapshot", data });
        } catch {
          // A reconnect retries the full snapshot, including approvals missed offline.
          if (this.ws === socket) socket.terminate();
        }
        break;
      }
      case "node.heartbeat_ack":
        if (this.registered) this.clearHeartbeatTimeout();
        break;
      case "rpc.request": {
        if (typeof frame.correlationId !== "string") return;
        if (!this.registered) {
          this.sendFrame({ type: "rpc.response", correlationId: frame.correlationId, status: 503, body: { error: "Node registering" } });
          return;
        }
        const response = await this.forwardRpc(frame);
        if (this.ws === socket) this.sendFrame(response);
        break;
      }
    }
  }

  private async forwardRpc(frame: RpcRequestFrame): Promise<RpcResponseFrame> {
    let pathname: string;
    let search = "";
    try {
      if (typeof frame.path !== "string" || !frame.path.startsWith("/api/") ||
          (frame.query !== undefined && typeof frame.query !== "string")) throw new Error();
      const parsed = new URL(frame.path, "http://127.0.0.1");
      pathname = parsed.pathname;
      search = parsed.search;
    } catch {
      return {
        type: "rpc.response",
        correlationId: frame.correlationId,
        status: 400,
        body: { error: "Invalid RPC path" },
      };
    }

    if (
      /^\/api\/hooks(?:\/|$)/i.test(pathname)
      || pathname === "/api/pairing"
      || pathname === "/api/pair"
      || !pathname.startsWith("/api/")
      || !["GET", "POST", "PUT", "DELETE"].includes(frame.method)
    ) {
      return {
        type: "rpc.response",
        correlationId: frame.correlationId,
        status: 403,
        body: { error: "Forbidden over cloud relay" },
      };
    }

    if (
      frame.method === "POST"
      && /^\/api\/sessions\/[^/]+\/[^/]+\/focus$/.test(pathname)
      && this.options.config.allowRemoteFocus !== true
    ) {
      return {
        type: "rpc.response",
        correlationId: frame.correlationId,
        status: 403,
        body: { error: "Remote focus is disabled" },
      };
    }

    const querySuffix = frame.query
      ? (frame.query.startsWith("?") ? frame.query : `?${frame.query}`)
      : search;
    const targetUrl = `http://127.0.0.1:${this.options.getLocalPort()}${pathname}${querySuffix}`;

    const headers: Record<string, string> = {};
    const requestId = Object.entries(frame.headers ?? {}).find(([key]) => key.toLowerCase() === "x-client-request-id")?.[1];
    if (typeof requestId === "string") headers["x-client-request-id"] = requestId;
    headers["Authorization"] = `Bearer ${this.options.getPairingToken()}`;
    if (frame.body !== undefined && frame.method !== "GET" && !headers["Content-Type"] && !headers["content-type"]) {
      headers["Content-Type"] = "application/json";
    }

    const timeoutMs = Number.isSafeInteger(frame.timeoutMs) && frame.timeoutMs > 0
      ? Math.min(frame.timeoutMs, 2_147_483_647) : DEFAULT_RPC_TIMEOUT_MS;
    try {
      const res = await fetch(targetUrl, {
        method: frame.method,
        redirect: "error",
        headers,
        body: frame.body !== undefined && frame.method !== "GET" ? JSON.stringify(frame.body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const contentType = res.headers.get("content-type") ?? "";
      const text = await res.text();
      let body: unknown = text;
      if (contentType.includes("application/json")) {
        try {
          body = text ? JSON.parse(text) : {};
        } catch {
          body = text;
        }
      }
      const responseHeaders: Record<string, string> = {};
      if (contentType) responseHeaders["content-type"] = contentType;
      return {
        type: "rpc.response",
        correlationId: frame.correlationId,
        status: res.status,
        headers: responseHeaders,
        body,
      };
    } catch (error) {
      const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return {
        type: "rpc.response",
        correlationId: frame.correlationId,
        status: isTimeout ? 504 : 502,
        body: { error: isTimeout ? "Local request timed out" : "Local request failed" },
      };
    }
  }

  private sendFrame(frame: NodeTunnelFrame): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const message = JSON.stringify(frame);
    if (Buffer.byteLength(message) > MAX_FRAME_BYTES) {
      if (frame.type === "rpc.response") {
        this.ws.send(JSON.stringify({ type: "rpc.response", correlationId: frame.correlationId, status: 502, body: { error: "Response exceeds relay frame limit" } }));
      }
      return false;
    }
    if (this.ws.bufferedAmount > MAX_FRAME_BYTES) {
      this.ws.terminate();
      return false;
    }
    this.ws.send(message);
    return true;
  }

  private startHeartbeat(intervalMs: number): void {
    this.clearHeartbeatTimers();
    const timeoutMs = this.options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.heartbeatTimer = setInterval(() => {
      if (!this.isConnected) return;
      if (this.heartbeatTimeoutTimer) return;
      this.sendFrame({
        type: "node.heartbeat",
        payload: {
          time: new Date().toISOString(),
          revision: this.options.getRevision(),
        },
      });
      this.clearHeartbeatTimeout();
      this.heartbeatTimeoutTimer = setTimeout(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.terminate();
        }
      }, timeoutMs);
    }, intervalMs);
  }

  private scheduleReconnect(): void {
    if (this.stopped || !this.options.config.enabled) return;
    const steps = this.options.backoffStepsMs ?? BACKOFF_STEPS_MS;
    const baseDelay = steps[Math.min(this.reconnectAttempt, steps.length - 1)] ?? 30_000;
    this.reconnectAttempt++;
    const jitterFactor = this.options.jitterFactor ?? 0.2;
    const jitter = jitterFactor > 0 ? 1 + (Math.random() * 2 - 1) * jitterFactor : 1;
    const delayMs = Math.max(10, Math.round(baseDelay * jitter));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delayMs);
  }

  private setRegistered(value: boolean): void {
    if (this.registered === value) return;
    this.registered = value;
    this.options.onStatusChange?.(value);
  }

  private clearHeartbeatTimeout(): void {
    if (this.heartbeatTimeoutTimer) {
      clearTimeout(this.heartbeatTimeoutTimer);
      this.heartbeatTimeoutTimer = undefined;
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.clearHeartbeatTimeout();
  }

  private clearTimers(): void {
    this.clearHeartbeatTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }
}
