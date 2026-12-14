import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";

export const RELAY_VERSION = "0.1.0";
const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const HEARTBEAT_INTERVAL_MS = 25_000;
const PAIR_CODE_TTL_MS = 5 * 60_000;
const IDEMPOTENCY_TTL_MS = 5 * 60_000;

export type DevicePlatform = "win32" | "darwin" | "linux";
export type DeviceCapability = "snapshot" | "protocol" | "approvals" | "messages" | "focus";

export interface RelayDeviceInfo {
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  arch: string;
  appVersion: string;
  status: "online" | "offline";
  connectedAt?: string;
  lastSeenAt: string;
  directUrls?: string[];
  capabilities: DeviceCapability[];
}

export type NodeTunnelFrame =
  | {
      type: "node.hello";
      payload: Omit<RelayDeviceInfo, "status" | "lastSeenAt" | "connectedAt">;
    }
  | { type: "node.hello_ack"; payload: { serverTime: string; heartbeatIntervalMs: number } }
  | { type: "node.heartbeat"; payload: { time: string; revision?: number } }
  | { type: "node.heartbeat_ack"; payload: { time: string } }
  | {
      type: "rpc.request";
      correlationId: string;
      method: "GET" | "POST" | "PUT" | "DELETE";
      path: string;
      query?: string;
      headers?: Record<string, string>;
      body?: unknown;
      timeoutMs: number;
    }
  | {
      type: "rpc.response";
      correlationId: string;
      status: number;
      headers?: Record<string, string>;
      body?: unknown;
    }
  | {
      type: "event.push";
      deviceId?: string;
      event: { type: string; data: unknown };
    };

export interface RelayServerOptions {
  dataDir?: string;
  adminSecret?: string;
  mobileTokens?: string[];
  rpcTimeoutMs?: number;
}

interface StoredDevice {
  deviceId: string;
  deviceSecretHash: string;
  deviceName: string;
  platform: DevicePlatform;
  arch: string;
  appVersion: string;
  lastSeenAt: string;
  directUrls?: string[];
  capabilities: DeviceCapability[];
}

interface PersistedState {
  devices: StoredDevice[];
  mobileTokenHashes: string[];
}

interface PendingRpc {
  resolve: (res: { status: number; headers?: Record<string, string>; body?: unknown }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  socket: WebSocket;
}

interface ActiveNode {
  socket: WebSocket;
  connectedAt: string;
}

interface MobileClient {
  socket: WebSocket;
  subscribedDeviceId: string | null;
}

interface IdempotencyEntry {
  fingerprint: string;
  status: number;
  headers?: Record<string, string>;
  body: unknown;
  expiresAt: number;
}

function failure(statusCode: number, message: string, code?: string) {
  return Object.assign(new Error(message), { statusCode, code });
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeEqual(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function sendJson(res: ServerResponse, status: number, value: unknown, extraHeaders?: Record<string, string>) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(value));
}

async function readJsonBody(req: IncomingMessage): Promise<{ raw: string; parsed: Record<string, unknown> }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      throw failure(413, "Request body too large");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return { raw: "", parsed: {} };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { raw, parsed: parsed as Record<string, unknown> };
    }
  } catch {
    // Handled below with uniform 400 error.
  }
  throw failure(400, "Expected a JSON object");
}

function extractBearerOrHeader(req: IncomingMessage, headerName: string): string | undefined {
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(req.headers.authorization ?? "");
  if (bearer) return bearer[1];
  const custom = req.headers[headerName];
  return typeof custom === "string" && custom.trim() ? custom.trim() : undefined;
}

function extractCookie(req: IncomingMessage, name: string): string | undefined {
  const prefix = `${name}=`;
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      try {
        return decodeURIComponent(trimmed.slice(prefix.length));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function extractMobileToken(req: IncomingMessage, url: URL): string | undefined {
  return (
    extractBearerOrHeader(req, "x-relay-token") ??
    extractCookie(req, "hud_relay_token") ??
    (url.pathname === "/ws/mobile" ? url.searchParams.get("token") ?? undefined : undefined)
  );
}

function loadState(dataDir?: string): PersistedState {
  if (!dataDir) return { devices: [], mobileTokenHashes: [] };
  try {
    const raw = readFileSync(join(dataDir, "relay-state.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    return {
      devices: Array.isArray(parsed.devices) ? parsed.devices : [],
      mobileTokenHashes: Array.isArray(parsed.mobileTokenHashes) ? parsed.mobileTokenHashes : [],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { devices: [], mobileTokenHashes: [] };
    }
    throw error;
  }
}

function saveState(dataDir: string | undefined, state: PersistedState) {
  if (!dataDir) return;
  mkdirSync(dataDir, { recursive: true });
  const temp = join(dataDir, `${randomUUID()}.tmp`);
  const target = join(dataDir, "relay-state.json");
  try {
    writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

function toPublicDeviceInfo(device: StoredDevice, active?: ActiveNode): RelayDeviceInfo {
  return {
    deviceId: device.deviceId,
    deviceName: device.deviceName,
    platform: device.platform,
    arch: device.arch,
    appVersion: device.appVersion,
    status: active && active.socket.readyState === WebSocket.OPEN ? "online" : "offline",
    connectedAt: active?.connectedAt,
    lastSeenAt: device.lastSeenAt,
    directUrls: device.directUrls,
    capabilities: device.capabilities,
  };
}

function isBlockedHookPath(forwardedPath: string): boolean {
  const normalized = forwardedPath.toLowerCase();
  return (
    normalized === "/api/hooks/event" ||
    normalized.startsWith("/api/hooks/") ||
    normalized.startsWith("/api/api/hooks/")
  );
}

/**
 * Creates the cloud relay HTTP + WebSocket server for desktop node uplinks and mobile clients.
 */
export function createRelayServer(options: RelayServerOptions = {}) {
  const adminSecret = options.adminSecret ?? process.env.RELAY_ADMIN_SECRET ?? randomBytes(32).toString("hex");
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const state = loadState(options.dataDir);
  const devices = new Map<string, StoredDevice>(state.devices.map(d => [d.deviceId, d]));
  const mobileTokenHashes = new Set<string>(state.mobileTokenHashes);
  for (const token of options.mobileTokens ?? []) {
    if (token.trim()) mobileTokenHashes.add(sha256Hex(token.trim()));
  }

  const activeNodes = new Map<string, ActiveNode>();
  const pendingRpcs = new Map<string, PendingRpc>();
  const mobileClients = new Set<MobileClient>();
  const pairCodes = new Map<string, { expiresAt: number }>();
  const idempotencyCache = new Map<string, IdempotencyEntry>();

  const nodeWss = new WebSocketServer({ noServer: true });
  const mobileWss = new WebSocketServer({ noServer: true });
  let closing = false;

  function persist() {
    saveState(options.dataDir, {
      devices: [...devices.values()],
      mobileTokenHashes: [...mobileTokenHashes],
    });
  }

  function isMobileAuthorized(req: IncomingMessage, url: URL): boolean {
    const token = extractMobileToken(req, url);
    if (!token) return false;
    const hash = sha256Hex(token);
    for (const expected of mobileTokenHashes) {
      if (safeEqual(hash, expected)) return true;
    }
    return false;
  }

  function isAdminAuthorized(req: IncomingMessage): boolean {
    const token = extractBearerOrHeader(req, "x-relay-admin-secret");
    return safeEqual(token, adminSecret);
  }

  function broadcastToMobile(deviceId: string, payload: unknown) {
    const text = JSON.stringify(payload);
    for (const client of mobileClients) {
      if (client.socket.readyState !== WebSocket.OPEN) continue;
      if (client.subscribedDeviceId === null || client.subscribedDeviceId === deviceId) {
        client.socket.send(text);
      }
    }
  }

  function rejectPendingForSocket(socket: WebSocket, reason: string) {
    for (const [correlationId, pending] of pendingRpcs) {
      if (pending.socket !== socket) continue;
      clearTimeout(pending.timer);
      pendingRpcs.delete(correlationId);
      pending.reject(failure(502, reason, "NODE_DISCONNECTED"));
    }
  }

  function pruneExpired() {
    const now = Date.now();
    for (const [code, entry] of pairCodes) {
      if (entry.expiresAt <= now) pairCodes.delete(code);
    }
    for (const [key, entry] of idempotencyCache) {
      if (entry.expiresAt <= now) idempotencyCache.delete(key);
    }
  }

  async function forwardRpc(
    deviceId: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    forwardedPath: string,
    query: string,
    headers: Record<string, string>,
    body: unknown,
  ) {
    if (!devices.has(deviceId)) throw failure(404, "Device not found", "DEVICE_NOT_FOUND");
    const node = activeNodes.get(deviceId);
    if (!node || node.socket.readyState !== WebSocket.OPEN) {
      throw failure(503, "Device offline", "DEVICE_OFFLINE");
    }

    const correlationId = randomUUID();
    const frame: NodeTunnelFrame = {
      type: "rpc.request",
      correlationId,
      method,
      path: forwardedPath,
      query: query || undefined,
      headers,
      body,
      timeoutMs: rpcTimeoutMs,
    };

    return await new Promise<{ status: number; headers?: Record<string, string>; body?: unknown }>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpcs.delete(correlationId);
        reject(failure(504, "Device RPC timed out", "GATEWAY_TIMEOUT"));
      }, rpcTimeoutMs);
      pendingRpcs.set(correlationId, { resolve, reject, timer, socket: node.socket });
      node.socket.send(JSON.stringify(frame), err => {
        if (!err) return;
        clearTimeout(timer);
        pendingRpcs.delete(correlationId);
        reject(failure(502, "Failed to send RPC to device", "NODE_SEND_FAILED"));
      });
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    if (closing) throw failure(503, "Relay shutting down");
    pruneExpired();
    const url = new URL(req.url ?? "/", "http://localhost");
    const { pathname, searchParams } = url;
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "GET" && (pathname === "/health" || pathname === "/api/relay/health")) {
      return sendJson(res, 200, {
        ok: true,
        version: RELAY_VERSION,
        onlineDevices: activeNodes.size,
        totalDevices: devices.size,
      });
    }

    if ((method === "GET" || method === "POST") && pathname === "/api/relay/pair") {
      let submittedCode = method === "GET" ? searchParams.get("code")?.trim() || undefined : undefined;
      if (method === "POST") {
        const { parsed } = await readJsonBody(req);
        submittedCode = typeof parsed.code === "string" ? parsed.code.trim() : undefined;
      }
      if (!submittedCode) throw failure(400, "Missing pairing code");
      const entry = pairCodes.get(submittedCode);
      if (!entry || entry.expiresAt <= Date.now()) {
        pairCodes.delete(submittedCode);
        throw failure(401, "Invalid or expired pairing code");
      }
      pairCodes.delete(submittedCode);
      const token = randomBytes(32).toString("hex");
      mobileTokenHashes.add(sha256Hex(token));
      persist();
      const list = [...devices.values()].map(d => toPublicDeviceInfo(d, activeNodes.get(d.deviceId)));
      return sendJson(
        res,
        200,
        { ok: true, token, devices: list },
        { "Set-Cookie": `hud_relay_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/` },
      );
    }

    if (pathname.startsWith("/api/relay/admin/")) {
      if (!isAdminAuthorized(req)) throw failure(401, "Unauthorized");

      if (method === "POST" && pathname === "/api/relay/admin/devices") {
        const { parsed } = await readJsonBody(req);
        const deviceId = typeof parsed.deviceId === "string" && parsed.deviceId.trim() ? parsed.deviceId.trim() : randomUUID();
        const deviceName = typeof parsed.deviceName === "string" && parsed.deviceName.trim() ? parsed.deviceName.trim() : deviceId;
        const platform =
          parsed.platform === "win32" || parsed.platform === "darwin" || parsed.platform === "linux"
            ? parsed.platform
            : "win32";
        const arch = typeof parsed.arch === "string" && parsed.arch.trim() ? parsed.arch.trim() : "x64";
        const deviceSecret = randomBytes(32).toString("hex");
        const stored: StoredDevice = {
          deviceId,
          deviceSecretHash: sha256Hex(deviceSecret),
          deviceName,
          platform,
          arch,
          appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : RELAY_VERSION,
          lastSeenAt: new Date().toISOString(),
          directUrls: Array.isArray(parsed.directUrls) ? parsed.directUrls.filter((u): u is string => typeof u === "string") : undefined,
          capabilities: ["snapshot", "protocol", "approvals", "messages", "focus"],
        };
        devices.set(deviceId, stored);
        persist();
        return sendJson(res, 201, { deviceId, deviceSecret, deviceName, platform });
      }

      const deleteMatch = /^\/api\/relay\/admin\/devices\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && deleteMatch) {
        const deviceId = decodeURIComponent(deleteMatch[1]);
        if (!devices.delete(deviceId)) throw failure(404, "Device not found");
        const active = activeNodes.get(deviceId);
        if (active) {
          activeNodes.delete(deviceId);
          rejectPendingForSocket(active.socket, "Device revoked");
          active.socket.close(4003, "Device revoked");
        }
        persist();
        return sendJson(res, 200, { ok: true, deviceId });
      }

      if (method === "POST" && pathname === "/api/relay/admin/pair-codes") {
        const code = randomBytes(12).toString("hex");
        const expiresAt = new Date(Date.now() + PAIR_CODE_TTL_MS).toISOString();
        pairCodes.set(code, { expiresAt: Date.now() + PAIR_CODE_TTL_MS });
        return sendJson(res, 201, {
          code,
          expiresAt,
          pairPath: `/api/relay/pair?code=${encodeURIComponent(code)}`,
        });
      }
      throw failure(404, "Not found");
    }

    if (!isMobileAuthorized(req, url)) throw failure(401, "Unauthorized");

    if (method === "GET" && (pathname === "/api/devices" || pathname === "/api/relay/devices")) {
      const list = [...devices.values()].map(d => toPublicDeviceInfo(d, activeNodes.get(d.deviceId)));
      return sendJson(res, 200, { devices: list });
    }

    const deviceRoute = /^\/api\/devices\/([^/]+)\/(.+)$/.exec(pathname);
    if (deviceRoute) {
      if (method !== "GET" && method !== "POST" && method !== "PUT" && method !== "DELETE") {
        throw failure(405, "Method not allowed");
      }
      const deviceId = decodeURIComponent(deviceRoute[1]);
      const subpath = deviceRoute[2];
      const forwardedPath = `/api/${subpath}`;
      if (isBlockedHookPath(forwardedPath)) {
        throw failure(403, "Forbidden: hooks endpoint is loopback-only", "HOOKS_FORBIDDEN");
      }

      let rawBody = "";
      let parsedBody: Record<string, unknown> | undefined;
      if (method === "POST" || method === "PUT") {
        const read = await readJsonBody(req);
        rawBody = read.raw;
        parsedBody = read.parsed;
      }

      const headerReqId = typeof req.headers["x-client-request-id"] === "string" ? req.headers["x-client-request-id"].trim() : "";
      const bodyReqId = typeof parsedBody?.clientRequestId === "string" ? parsedBody.clientRequestId.trim() : "";
      const clientRequestId = bodyReqId || headerReqId;
      const cacheKey = clientRequestId ? `${deviceId}:${method}:${forwardedPath}:${clientRequestId}` : "";
      const fingerprint = cacheKey ? sha256Hex(rawBody || "{}") : "";

      if (cacheKey) {
        const cached = idempotencyCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          if (cached.fingerprint !== fingerprint) {
            throw failure(409, "clientRequestId already used with a different payload", "IDEMPOTENCY_CONFLICT");
          }
          return sendJson(res, cached.status, cached.body, cached.headers);
        }
      }

      const forwardHeaders: Record<string, string> = {};
      if (clientRequestId) forwardHeaders["x-client-request-id"] = clientRequestId;

      const rpcRes = await forwardRpc(
        deviceId,
        method,
        forwardedPath,
        url.search ? url.search.slice(1) : "",
        forwardHeaders,
        parsedBody,
      );

      if (cacheKey && rpcRes.status < 500) {
        idempotencyCache.set(cacheKey, {
          fingerprint,
          status: rpcRes.status,
          headers: rpcRes.headers,
          body: rpcRes.body,
          expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
        });
      }
      return sendJson(res, rpcRes.status, rpcRes.body ?? {}, rpcRes.headers);
    }

    throw failure(404, "Not found");
  }

  const httpServer = createServer((req, res) => {
    void route(req, res).catch(error => {
      const status = (error as { statusCode?: number })?.statusCode ?? 500;
      const code = (error as { code?: string })?.code;
      const message = status === 500 ? "Internal server error" : (error as Error).message;
      sendJson(res, status, code ? { error: message, code } : { error: message });
    });
  });

  httpServer.on("upgrade", (req, socket, head) => {
    if (closing) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      socket.destroy();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname === "/ws/node") {
      const deviceId =
        (typeof req.headers["x-device-id"] === "string" ? req.headers["x-device-id"].trim() : undefined) ??
        url.searchParams.get("deviceId") ??
        undefined;
      const secret =
        extractBearerOrHeader(req, "x-device-secret") ?? url.searchParams.get("token") ?? undefined;
      const stored = deviceId ? devices.get(deviceId) : undefined;
      if (!deviceId || !stored || !secret || !safeEqual(sha256Hex(secret), stored.deviceSecretHash)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      nodeWss.handleUpgrade(req, socket, head, ws => {
        const previous = activeNodes.get(deviceId);
        if (previous) {
          activeNodes.delete(deviceId);
          rejectPendingForSocket(previous.socket, "Replaced by new connection");
          previous.socket.close(4001, "Replaced by new connection");
        }

        const connectedAt = new Date().toISOString();
        activeNodes.set(deviceId, { socket: ws, connectedAt });
        stored.lastSeenAt = connectedAt;
        persist();

        ws.on("error", () => ws.terminate());
        ws.on("message", raw => {
          let frame: NodeTunnelFrame;
          try {
            frame = JSON.parse(raw.toString()) as NodeTunnelFrame;
          } catch {
            return;
          }
          if (!frame || typeof frame !== "object") return;

          if (frame.type === "node.hello") {
            const p = frame.payload;
            if (p && typeof p === "object") {
              if (typeof p.deviceName === "string" && p.deviceName.trim()) stored.deviceName = p.deviceName.trim();
              if (p.platform === "win32" || p.platform === "darwin" || p.platform === "linux") stored.platform = p.platform;
              if (typeof p.arch === "string" && p.arch.trim()) stored.arch = p.arch.trim();
              if (typeof p.appVersion === "string" && p.appVersion.trim()) stored.appVersion = p.appVersion.trim();
              if (Array.isArray(p.directUrls)) stored.directUrls = p.directUrls.filter((u): u is string => typeof u === "string");
              if (Array.isArray(p.capabilities)) stored.capabilities = p.capabilities;
              stored.lastSeenAt = new Date().toISOString();
              persist();
            }
            ws.send(JSON.stringify({
              type: "node.hello_ack",
              payload: { serverTime: new Date().toISOString(), heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS },
            }));
            broadcastToMobile(deviceId, {
              type: "device_status",
              data: toPublicDeviceInfo(stored, activeNodes.get(deviceId)),
            });
            return;
          }

          if (frame.type === "node.heartbeat") {
            stored.lastSeenAt = new Date().toISOString();
            ws.send(JSON.stringify({ type: "node.heartbeat_ack", payload: { time: new Date().toISOString() } }));
            return;
          }

          if (frame.type === "rpc.response") {
            const pending = pendingRpcs.get(frame.correlationId);
            if (!pending) return;
            clearTimeout(pending.timer);
            pendingRpcs.delete(frame.correlationId);
            pending.resolve({ status: frame.status, headers: frame.headers, body: frame.body });
            return;
          }

          if (frame.type === "event.push" && frame.event) {
            broadcastToMobile(deviceId, { ...frame.event, deviceId });
          }
        });

        ws.on("close", () => {
          rejectPendingForSocket(ws, "Device disconnected");
          const current = activeNodes.get(deviceId);
          if (current?.socket === ws) {
            activeNodes.delete(deviceId);
            stored.lastSeenAt = new Date().toISOString();
            persist();
            broadcastToMobile(deviceId, {
              type: "device_status",
              data: toPublicDeviceInfo(stored, undefined),
            });
          }
        });
      });
      return;
    }

    if (url.pathname === "/ws/mobile") {
      if (!isMobileAuthorized(req, url)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      mobileWss.handleUpgrade(req, socket, head, ws => {
        const client: MobileClient = {
          socket: ws,
          subscribedDeviceId: url.searchParams.get("deviceId") || null,
        };
        mobileClients.add(client);
        ws.on("error", () => ws.terminate());
        ws.on("message", raw => {
          try {
            const msg = JSON.parse(raw.toString()) as { type?: string; deviceId?: string | null };
            if (msg.type === "subscribe") {
              client.subscribedDeviceId = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : null;
            } else if (msg.type === "ping") {
              ws.send(JSON.stringify({ type: "pong", data: { time: new Date().toISOString() } }));
            }
          } catch {
            // Ignore malformed client control frames.
          }
        });
        ws.on("close", () => {
          mobileClients.delete(client);
        });
      });
      return;
    }

    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
  });

  function actualPort() {
    const address = httpServer.address();
    if (!address || typeof address === "string") throw new Error("Relay server is not listening on TCP");
    return address.port;
  }

  let shutdown: Promise<void> | undefined;
  async function start(port = 47891, host = "0.0.0.0") {
    if (closing) throw new Error("Relay server is closed");
    await new Promise<void>((ready, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(port, host, () => {
        httpServer.off("error", reject);
        ready();
      });
    });
    return actualPort();
  }

  async function stop() {
    closing = true;
    for (const [, pending] of pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(failure(503, "Relay shutting down"));
    }
    pendingRpcs.clear();
    for (const client of nodeWss.clients) client.terminate();
    for (const client of mobileWss.clients) client.terminate();
    nodeWss.close();
    mobileWss.close();
    if (httpServer.listening) {
      await new Promise<void>((done, reject) => {
        httpServer.close(err => (err ? reject(err) : done()));
      });
    }
  }

  return {
    httpServer,
    adminSecret,
    start,
    close: () => (shutdown ??= stop()),
  };
}
