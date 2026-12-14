import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import type { CommandOutputPayload, RelayConfig, WsEvent } from "@my-agent-hud/shared";
import { AntigravityAdapter } from "./adapters/antigravity.js";
import { CodexAdapter } from "./adapters/codex.js";
import { buildAnalytics } from "./adapters/files.js";
import { killActiveCommands } from "./adapters/command.js";
import { ApprovalQueue, type HookEvent } from "./approvals.js";
import { isAuthorized, isLoopbackAddress, matchesToken } from "./auth.js";
import { getLocalNetworkUrls, hudHome, loadConfig, loadRelayConfig, relayConfigFrom, saveConfig, settingsFrom } from "./config.js";
import { Notifier } from "./notifier.js";
import { buildProtocolSnapshot, handleProtocolQuery } from "./protocol-mapper.js";
import { RelayClient } from "./relay-client.js";
import { Store } from "./store.js";

const version = "0.1.0";
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json",
  ".webmanifest": "application/manifest+json", ".png": "image/png", ".ico": "image/x-icon",
};

function failure(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      req.resume();
      throw failure(413, "Request body too large");
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch { /* Report all malformed bodies consistently. */ }
  throw failure(400, "Expected a JSON object");
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

function decode(value: string) {
  try { return decodeURIComponent(value); }
  catch { throw failure(400, "Invalid URL encoding"); }
}

function agentKind(value: unknown) {
  if (value !== "codex" && value !== "antigravity") throw failure(400, "Invalid agent");
  return value;
}

function optionalText(value: unknown) {
  if (value === undefined || typeof value === "string") return value;
  throw failure(400, "Expected a string");
}

function inside(root: string, file: string) {
  const path = relative(root, file);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

async function staticFile(root: string, pathname: string) {
  const path = decode(pathname);
  if (/[\\:\0]/.test(path) || path.split("/").includes("..")) throw failure(403, "Forbidden");
  const candidate = resolve(root, "." + path);
  if (!inside(root, candidate)) throw failure(403, "Forbidden");
  for (const file of [candidate, resolve(root, "index.html")]) {
    try {
      const [base, target] = await Promise.all([realpath(root), realpath(file)]);
      if (!inside(base, target)) throw failure(403, "Forbidden");
      if ((await stat(target)).isFile()) return { type: mime[extname(target)] ?? "application/octet-stream", data: await readFile(target) };
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  throw failure(404, "Not found");
}

interface ServerOptions {
  hudHome?: string;
  antigravity?: AntigravityAdapter;
  codex?: CodexAdapter;
  webDistDir?: string;
  pollIntervalMs?: number;
  relayConfig?: RelayConfig;
}

export function createHudServer(options: ServerOptions = {}) {
  const home = options.hudHome ?? hudHome();
  let config = loadConfig(home);
  const relayConfig = options.relayConfig ? relayConfigFrom(options.relayConfig) : loadRelayConfig(home);
  const store = new Store(home);
  const notifier = new Notifier(() => config.notifications);
  const codex = options.codex ?? new CodexAdapter();
  const antigravity = options.antigravity ?? new AntigravityAdapter();
  const adapters = { codex, antigravity };
  type DispatchResult = { runId: string; sessionId?: string };
  const launching = new Map<string, { fingerprint: string; result: Promise<DispatchResult> }>();
  const webRoot = resolve(options.webDistDir ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist"));
  const ws = new WebSocketServer({ noServer: true });
  let closing = false;
  let revision = 1;
  let relayClient: RelayClient | undefined;
  function broadcast(event: WsEvent) {
    const message = JSON.stringify(event);
    for (const client of ws.clients) if (client.readyState === WebSocket.OPEN) client.send(message);
    relayClient?.pushEvent(event);
  }
  const approvals = new ApprovalQueue(store, notifier, () => config, event => {
    revision++;
    broadcast(event);
  });
  async function sessions() {
    const lists = await Promise.all([codex.listSessions(), antigravity.listSessions()]);
    return lists.flat().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }
  function quotas() {
    return Promise.all([codex.getQuota(), antigravity.getQuota(config.externalQuotaSnapshotPath)]);
  }
  async function analytics() {
    const [agySamples, codexSamples] = await Promise.all([antigravity.getSamples(), codex.getSamples()]);
    return buildAnalytics(agySamples, codexSamples);
  }
  async function queryContext() {
    const [items, usage, activity] = await Promise.all([sessions(), quotas(), analytics()]);
    return { sessions: items, quotas: usage, analytics: activity, revision };
  }
  async function snapshot() {
    const { sessions, quotas, analytics } = await queryContext();
    return { sessions, quotas, analytics, approvals: approvals.list(false), serverTime: new Date().toISOString(), version };
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const { pathname, searchParams } = url;
    const method = req.method;
    if (closing) throw failure(503, "Server shutting down");
    if (method === "GET" && pathname === "/api/health") return json(res, 200, { ok: true, version });
    if (method === "GET" && pathname === "/api/pairing") {
      if (!isLoopbackAddress(req.socket.remoteAddress) || !isAuthorized(req, url, config.pairingToken)) {
        throw failure(403, "Forbidden");
      }
      return json(res, 200, { token: config.pairingToken, urls: getLocalNetworkUrls(actualPort(), config.pairingToken) });
    }
    if ((method === "GET" || method === "POST") && pathname === "/api/pair") {
      const token = method === "GET" ? searchParams.get("token") : (await readJsonBody(req)).token;
      if (!matchesToken(token, config.pairingToken)) throw failure(401, "Unauthorized");
      res.setHeader("Set-Cookie", `hud_token=${encodeURIComponent(config.pairingToken)}; HttpOnly; SameSite=Lax; Path=/`);
      if (method === "POST") return json(res, 200, { ok: true });
      res.writeHead(302, { Location: "/", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      res.end();
      return;
    }
    if (!pathname.startsWith("/api/")) {
      if (method !== "GET") throw failure(404, "Not found");
      const file = await staticFile(webRoot, pathname);
      res.writeHead(200, { "Content-Type": file.type });
      res.end(file.data);
      return;
    }
    const focus = method === "POST" && /^\/api\/sessions\/([^/]+)\/([^/]+)\/focus$/.exec(pathname);
    if (method === "POST" && (pathname === "/api/hooks/event" || focus) && !isLoopbackAddress(req.socket.remoteAddress)) {
      throw failure(403, "Forbidden");
    }
    if (!isAuthorized(req, url, config.pairingToken)) throw failure(401, "Unauthorized");

    if (method === "GET") {
      switch (pathname) {
        case "/api/protocol/snapshot":
          return json(res, 200, buildProtocolSnapshot({
            ...await queryContext(), approvals: approvals.list(true), settings: settingsFrom(config),
          }));
        case "/api/snapshot": return json(res, 200, await snapshot());
        case "/api/analytics": return json(res, 200, await analytics());
        case "/api/sessions": return json(res, 200, { sessions: await sessions() });
        case "/api/quotas": return json(res, 200, { quotas: await quotas() });
        case "/api/approvals": return json(res, 200, { approvals: approvals.list(searchParams.get("pendingOnly") === "true") });
        case "/api/settings": return json(res, 200, settingsFrom(config));
      }
    }
    if (focus) {
      const agent = agentKind(focus[1]);
      const id = decode(focus[2]);
      const session = (await sessions()).find(s => s.agent === agent && s.id === id);
      if (!session) throw failure(404, "Session not found");
      if (process.platform === "darwin") {
        const folder = session.cwd && (await stat(session.cwd).catch(() => undefined))?.isDirectory();
        const args = folder ? [resolve(session.cwd!)] : ["-a", agent === "codex" ? "Codex" : "Antigravity"];
        const child = spawn("/usr/bin/open", args, { shell: false, stdio: "ignore", timeout: 5000 });
        const [code] = await once(child, "close");
        if (code !== 0) throw failure(409, "Could not open the session folder or agent application");
        return json(res, 200, { ok: true, action: folder ? "opened_folder" : "focused_app" });
      }
      if (process.platform !== "win32") return json(res, 200, { ok: false, action: "unsupported_platform" });
      if (session.cwd && (await stat(session.cwd).catch(() => undefined))?.isDirectory()) {
        const explorer = spawn("explorer.exe", [session.cwd], { shell: false, windowsHide: true, detached: true, stdio: "ignore" });
        await once(explorer, "spawn");
        explorer.unref();
        return json(res, 200, { ok: true, action: "opened_folder" });
      }
      const script = agent === "codex"
        ? "if (-not (New-Object -ComObject WScript.Shell).AppActivate('Codex')) { exit 1 }"
        : "if (-not (New-Object -ComObject WScript.Shell).AppActivate('Antigravity')) { exit 1 }";
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
        { shell: false, windowsHide: true, stdio: "ignore", timeout: 5000 });
      const [code] = await once(child, "close");
      if (code !== 0) throw failure(409, "Agent window could not be activated");
      return json(res, 200, { ok: true, action: "focused_app" });
    }
    const match = /^\/api\/sessions\/([^/]+)\/([^/]+)\/messages$/.exec(pathname);
    if (method === "GET" && match) {
      const adapter = adapters[agentKind(match[1])];
      const limit = Number(searchParams.get("limit") ?? 100);
      if (!Number.isSafeInteger(limit) || limit < 1) throw failure(400, "Invalid message limit");
      const messages = await adapter.getTranscript(decode(match[2]), limit, searchParams.get("includeSystem") === "true");
      return json(res, 200, { messages });
    }
    if (method === "POST" && (pathname === "/api/sessions" || match)) {
      const body = await readJsonBody(req);
      const agent = agentKind(match ? match[1] : body.agent);
      const adapter = adapters[agent];
      const model = optionalText(body.model);
      const text = match ? body.text : body.prompt;
      if (typeof text !== "string" || !text.trim()) throw failure(400, "Expected a nonempty message");
      const sessionId = match ? decode(match[2]) : null;
      const cwd = match ? undefined : optionalText(body.cwd);
      const title = match ? undefined : optionalText(body.title);
      const clientRequestId = body.clientRequestId ?? req.headers["x-client-request-id"];
      const key = typeof clientRequestId === "string" && clientRequestId.trim()
        ? JSON.stringify([match ? "send" : "start", agent, sessionId, clientRequestId]) : undefined;
      const fingerprint = key ? createHash("sha256").update(JSON.stringify([text, model, cwd, title])).digest("hex") : "";
      if (key) {
        const existing = launching.get(key) ?? store.dispatchReceipt(key);
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw failure(409, "clientRequestId already used with a different payload");
          return json(res, 202, await existing.result);
        }
      }
      let registered = false;
      const early: CommandOutputPayload[] = [];
      function onChunk(data: CommandOutputPayload) {
        if (closing) return;
        if (!registered) { early.push(data); return; }
        store.recordOutput(data);
        broadcast({ type: "command_output", data });
      }
      const launch = async (): Promise<DispatchResult> => {
        let run;
        try {
          run = sessionId !== null
            ? await adapter.sendMessage(sessionId, { text, model }, onChunk)
            : await adapter.startSession({ prompt: text, model, cwd, title }, onChunk);
          const error = key && await run.spawnError;
          if (error) throw error;
        } catch (error) {
          if (key) launching.delete(key);
          throw error;
        }
        const result = { runId: run.runId, sessionId: run.sessionId };
        if (key) store.saveDispatchReceipt(key, fingerprint, result);
        store.startRun(run.runId, agent, run.sessionId);
        registered = true;
        for (const chunk of early) onChunk(chunk);
        if (key) launching.delete(key);
        return result;
      };
      // Reserve synchronously, before the microtask can enter either adapter.
      const result = Promise.resolve().then(launch);
      if (key) launching.set(key, { fingerprint, result });
      return json(res, 202, await result);
    }
    if (method === "POST") {
      if (pathname === "/api/protocol/query") {
        const { method: queryMethod, params } = await readJsonBody(req);
        if (typeof queryMethod !== "string" || !params || typeof params !== "object" || Array.isArray(params)) {
          throw failure(400, "Expected a method string and params object");
        }
        return json(res, 200, handleProtocolQuery(queryMethod, params as Record<string, unknown>, await queryContext()));
      }
      const decide = /^\/api\/approvals\/([^/]+)\/decide$/.exec(pathname);
      if (decide) {
        const { decision, reason } = await readJsonBody(req);
        if (decision !== "approve" && decision !== "deny") throw failure(400, "Invalid decision");
        return json(res, 200, approvals.decide(decode(decide[1]), { decision, reason: optionalText(reason) }));
      }
      if (pathname === "/api/hooks/event") {
        const body = await readJsonBody(req);
        if (typeof body.event !== "string") throw failure(400, "Expected hook event");
        const event: HookEvent = { ...body, agent: agentKind(body.agent), event: body.event };
        if (closing) throw failure(503, "Server shutting down");
        return json(res, 200, await approvals.handleHookEvent(event));
      }
      if (pathname === "/api/notifications/test") return json(res, 200, await notifier.test(await readJsonBody(req)));
    }
    if (method === "PUT" && pathname === "/api/settings") {
      const body = await readJsonBody(req);
      let settings;
      try { settings = settingsFrom(body, config); }
      catch { throw failure(400, "Invalid settings"); }
      const next = { ...settings, pairingToken: config.pairingToken };
      saveConfig(next, home);
      config = next;
      return json(res, 200, settingsFrom(config));
    }
    throw failure(404, "Not found");
  }

  const httpServer = createServer((req, res) => {
    void route(req, res).catch(error => {
      const status = error?.statusCode ?? 500;
      json(res, status, { error: status === 500 ? "Internal server error" : error.message });
    });
  });
  function actualPort() {
    const address = httpServer.address();
    if (!address || typeof address === "string") throw new Error("Server is not listening on TCP");
    return address.port;
  }
  httpServer.on("upgrade", (req, socket, head) => {
    const url = URL.parse(req.url ?? "/", "http://localhost");
    if (closing || url?.pathname !== "/ws" || !isAuthorized(req, url, config.pairingToken)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    ws.handleUpgrade(req, socket, head, client => {
      client.on("error", () => client.terminate());
      void snapshot().then(data => {
        if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "snapshot", data }));
      }).catch(() => client.close(1011, "Snapshot unavailable"));
    });
  });

  relayClient = relayConfig.enabled && relayConfig.url
    ? new RelayClient({
        config: relayConfig,
        appVersion: version,
        getLocalPort: actualPort,
        getPairingToken: () => config.pairingToken,
        getSnapshot: snapshot,
        getRevision: () => revision,
        getDirectUrls: () => {
          const info = getLocalNetworkUrls(actualPort(), "");
          return [...info.lanUrls, ...info.tailscaleUrls].map(u => new URL(u).origin);
        },
      })
    : undefined;

  let previousSessions: string | undefined;
  let previousQuotas: string | undefined;
  let polling = false;
  async function poll() {
    if (polling || closing) return;
    polling = true;
    try {
      const [items, usage] = await Promise.all([sessions(), quotas()]);
      const sessionKey = JSON.stringify(items);
      const quotaKey = JSON.stringify(usage.map(({ updatedAt: _, ...rest }) => rest));
      if (sessionKey !== previousSessions || quotaKey !== previousQuotas) revision++;
      if (sessionKey !== previousSessions) broadcast({ type: "session_update", data: { sessions: items } });
      if (quotaKey !== previousQuotas) broadcast({ type: "quota_update", data: { quotas: usage } });
      previousSessions = sessionKey;
      previousQuotas = quotaKey;
    } catch { /* Retry transient adapter failures on the next tick. */ }
    finally { polling = false; }
  }
  let timer: NodeJS.Timeout | undefined;
  let shutdown: Promise<void> | undefined;
  async function start(port = config.port, host = config.host) {
    if (closing) throw new Error("Server is closed");
    await new Promise<void>((ready, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(port, host, () => {
        httpServer.off("error", reject);
        ready();
      });
    });
    timer = setInterval(() => void poll(), options.pollIntervalMs ?? 2000);
    relayClient?.start();
    return actualPort();
  }
  async function stop() {
    closing = true;
    clearInterval(timer);
    await relayClient?.stop();
    approvals.close();
    for (const client of ws.clients) client.terminate();
    ws.close();
    if (httpServer.listening) await new Promise<void>((done, reject) => {
      httpServer.close(error => error ? reject(error) : done());
    });
    // Requests already starting an agent have finished registering their children.
    await killActiveCommands();
    store.close();
  }
  return { httpServer, start, close: () => shutdown ??= stop(), relayClient };
}
