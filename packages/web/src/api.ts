import type {
  AgentKind,
  ApprovalRequest,
  DecideApprovalRequest,
  HudSettings,
  HudSnapshot,
  ProviderQuota,
  RelayConnectionMode,
  RelayDeviceInfo,
  RelayWsEvent,
  SendMessageRequest,
  ServerNetworkInfo,
  StartSessionRequest,
  TranscriptMessage,
  UsageAnalytics,
} from "@my-agent-hud/shared";

const TOKEN_KEY = "my_agent_hud_token";
const CONN_KEY = "my_agent_hud_conn_v1";

export type ConnectionPreference = "auto" | RelayConnectionMode;

export interface ConnectionConfig {
  preference: ConnectionPreference;
  relayUrl: string;
  lanUrl: string;
  activeDeviceId: string | null;
}

const DEFAULT_CONN: ConnectionConfig = {
  preference: "auto",
  relayUrl: "",
  lanUrl: "",
  activeDeviceId: null,
};

let resolvedRouteCache: {
  deviceId: string | null;
  mode: RelayConnectionMode;
  baseOrigin: string;
  checkedAt: number;
} | null = null;

export function getConnectionConfig(): ConnectionConfig {
  try {
    const raw = localStorage.getItem(CONN_KEY);
    if (!raw) return { ...DEFAULT_CONN };
    const parsed = JSON.parse(raw) as Partial<ConnectionConfig>;
    return {
      preference:
        parsed.preference === "lan_direct" || parsed.preference === "cloud_relay"
          ? parsed.preference
          : "auto",
      relayUrl: typeof parsed.relayUrl === "string" ? parsed.relayUrl.replace(/\/+$/, "") : "",
      lanUrl: typeof parsed.lanUrl === "string" ? parsed.lanUrl.replace(/\/+$/, "") : "",
      activeDeviceId: typeof parsed.activeDeviceId === "string" ? parsed.activeDeviceId : null,
    };
  } catch {
    return { ...DEFAULT_CONN };
  }
}

export function setConnectionConfig(next: Partial<ConnectionConfig>): ConnectionConfig {
  const merged = { ...getConnectionConfig(), ...next };
  merged.relayUrl = merged.relayUrl.replace(/\/+$/, "");
  merged.lanUrl = merged.lanUrl.replace(/\/+$/, "");
  try {
    localStorage.setItem(CONN_KEY, JSON.stringify(merged));
  } catch {
    // ignore storage errors
  }
  resolvedRouteCache = null;
  return merged;
}

export function getStoredToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

export function setStoredToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore storage errors
  }
}

export function absorbTokenFromUrl(): string | null {
  const url = new URL(window.location.href);
  const token = url.searchParams.get("token");
  const relayUrl = url.searchParams.get("relayUrl");
  const deviceId = url.searchParams.get("deviceId");
  let changed = false;

  if (token) {
    setStoredToken(token);
    url.searchParams.delete("token");
    changed = true;
  }
  if (relayUrl) {
    setConnectionConfig({ relayUrl });
    url.searchParams.delete("relayUrl");
    changed = true;
  }
  if (deviceId) {
    setConnectionConfig({ activeDeviceId: deviceId });
    url.searchParams.delete("deviceId");
    changed = true;
  }
  if (changed) {
    window.history.replaceState({}, "", url.pathname + url.search + url.hash);
  }
  return token;
}

export class UnauthorizedError extends Error {
  constructor() {
    super("Unauthorized");
  }
}

export function createClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function probeDirectHealth(origin: string, timeoutMs = 1400): Promise<boolean> {
  if (!origin) return false;
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${origin}/api/health`, {
      method: "GET",
      signal: ctrl.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function resolveActiveRoute(
  activeDevice?: RelayDeviceInfo | null
): Promise<{ mode: RelayConnectionMode; baseOrigin: string; deviceId: string | null }> {
  const cfg = getConnectionConfig();
  const deviceId = activeDevice?.deviceId ?? cfg.activeDeviceId;

  if (
    resolvedRouteCache &&
    resolvedRouteCache.deviceId === deviceId &&
    Date.now() - resolvedRouteCache.checkedAt < 15_000
  ) {
    return {
      mode: resolvedRouteCache.mode,
      baseOrigin: resolvedRouteCache.baseOrigin,
      deviceId,
    };
  }

  // No deviceId selected and no relayUrl configured -> direct local / current origin
  if (!deviceId && !cfg.relayUrl && cfg.preference !== "cloud_relay") {
    const res = { mode: "lan_direct" as const, baseOrigin: cfg.lanUrl || "", deviceId: null };
    resolvedRouteCache = { ...res, checkedAt: Date.now() };
    return res;
  }

  if (cfg.preference === "lan_direct") {
    const candidate = cfg.lanUrl || activeDevice?.directUrls?.[0] || "";
    const res = { mode: "lan_direct" as const, baseOrigin: candidate, deviceId };
    resolvedRouteCache = { ...res, checkedAt: Date.now() };
    return res;
  }

  if (cfg.preference === "auto") {
    const candidates = [
      ...(cfg.lanUrl ? [cfg.lanUrl] : []),
      ...(activeDevice?.directUrls ?? []),
    ].filter(Boolean);

    for (const origin of candidates) {
      if (await probeDirectHealth(origin)) {
        const res = { mode: "lan_direct" as const, baseOrigin: origin, deviceId };
        resolvedRouteCache = { ...res, checkedAt: Date.now() };
        return res;
      }
    }
  }

  const res = {
    mode: "cloud_relay" as const,
    baseOrigin: cfg.relayUrl || "",
    deviceId,
  };
  resolvedRouteCache = { ...res, checkedAt: Date.now() };
  return res;
}

export function getResolvedRouteSync(): { mode: RelayConnectionMode; baseOrigin: string; deviceId: string | null } {
  const cfg = getConnectionConfig();
  if (resolvedRouteCache) {
    return {
      mode: resolvedRouteCache.mode,
      baseOrigin: resolvedRouteCache.baseOrigin,
      deviceId: resolvedRouteCache.deviceId,
    };
  }
  if (cfg.activeDeviceId || cfg.preference === "cloud_relay" || cfg.relayUrl) {
    return {
      mode: "cloud_relay",
      baseOrigin: cfg.relayUrl || "",
      deviceId: cfg.activeDeviceId,
    };
  }
  return {
    mode: "lan_direct",
    baseOrigin: cfg.lanUrl || "",
    deviceId: null,
  };
}

function buildDeviceApiPath(apiSubPath: string): { url: string; sameOrigin: boolean } {
  const route = getResolvedRouteSync();
  const normalizedSub = apiSubPath.startsWith("/api/") ? apiSubPath.slice(4) : apiSubPath;
  let path = apiSubPath;
  if (route.mode === "cloud_relay" && route.deviceId) {
    path = `/api/devices/${encodeURIComponent(route.deviceId)}${normalizedSub}`;
  }
  const base = route.baseOrigin;
  return {
    url: base ? `${base}${path}` : path,
    sameOrigin: !base || base === window.location.origin,
  };
}

async function rawFetch<T>(url: string, init: RequestInit = {}, sameOrigin = true): Promise<T> {
  const headers = new Headers(init.headers);
  const token = getStoredToken();
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(url, {
    ...init,
    headers,
    credentials: sameOrigin ? "same-origin" : "omit",
  });
  if (res.status === 401 || res.status === 403) {
    throw new UnauthorizedError();
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(err?.error || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { url, sameOrigin } = buildDeviceApiPath(path);
  return rawFetch<T>(url, init, sameOrigin);
}

async function relayFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const cfg = getConnectionConfig();
  const base = cfg.relayUrl || "";
  const url = base ? `${base}${path}` : path;
  return rawFetch<T>(url, init, !base || base === window.location.origin);
}

export const api = {
  getDevices: async (): Promise<RelayDeviceInfo[]> => {
    try {
      const res = await relayFetch<{ devices?: RelayDeviceInfo[] } | RelayDeviceInfo[]>("/api/devices");
      if (Array.isArray(res)) return res;
      return Array.isArray(res?.devices) ? res.devices : [];
    } catch (err) {
      if (err instanceof UnauthorizedError) throw err;
      return [];
    }
  },
  getSnapshot: () => apiFetch<HudSnapshot>("/api/snapshot"),
  getPairing: () => apiFetch<{ token: string; urls: ServerNetworkInfo }>("/api/pairing"),
  pairWithToken: async (token: string) => {
    setStoredToken(token);
    const cfg = getConnectionConfig();
    if (cfg.relayUrl || cfg.activeDeviceId || cfg.preference === "cloud_relay") {
      return { ok: true };
    }
    return apiFetch<{ ok: boolean }>("/api/pair", {
      method: "POST",
      body: JSON.stringify({ token }),
    });
  },
  getMessages: (agent: AgentKind, id: string, limit = 120, includeSystem = false) =>
    apiFetch<{ messages: TranscriptMessage[] }>(
      `/api/sessions/${encodeURIComponent(agent)}/${encodeURIComponent(id)}/messages?limit=${limit}&includeSystem=${includeSystem}`
    ),
  startSession: (payload: StartSessionRequest) =>
    apiFetch<{ runId: string; sessionId?: string }>("/api/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  sendMessage: (agent: AgentKind, id: string, payload: SendMessageRequest) =>
    apiFetch<{ runId: string; sessionId?: string }>(
      `/api/sessions/${encodeURIComponent(agent)}/${encodeURIComponent(id)}/messages`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),
  getQuotas: () => apiFetch<{ quotas: ProviderQuota[] }>("/api/quotas"),
  getAnalytics: () => apiFetch<UsageAnalytics>("/api/analytics"),
  getProtocolSnapshot: () => apiFetch<Record<string, unknown>>("/api/protocol/snapshot"),
  queryProtocol: (method: string, params: Record<string, unknown>) =>
    apiFetch<Record<string, unknown>>("/api/protocol/query", {
      method: "POST",
      body: JSON.stringify({ method, params }),
    }),
  focusSession: (agent: AgentKind, id: string) =>
    apiFetch<{ ok: boolean; action?: string }>(
      `/api/sessions/${encodeURIComponent(agent)}/${encodeURIComponent(id)}/focus`,
      { method: "POST" }
    ),
  getApprovals: () => apiFetch<{ approvals: ApprovalRequest[] }>("/api/approvals"),
  decideApproval: (id: string, payload: DecideApprovalRequest) =>
    apiFetch<ApprovalRequest>(`/api/approvals/${encodeURIComponent(id)}/decide`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getSettings: () => apiFetch<HudSettings>("/api/settings"),
  updateSettings: (settings: HudSettings) =>
    apiFetch<HudSettings>("/api/settings", {
      method: "PUT",
      body: JSON.stringify(settings),
    }),
  testNotifications: (override?: Partial<HudSettings["notifications"]>) =>
    apiFetch<{ results: Array<{ channel: string; ok: boolean; error?: string }> }>(
      "/api/notifications/test",
      {
        method: "POST",
        body: JSON.stringify(override ?? {}),
      }
    ),
};

export function connectHudWs<T extends RelayWsEvent = RelayWsEvent>(
  onEvent: (event: T) => void,
  onStatus: (connected: boolean) => void,
  routeOverride?: { mode: RelayConnectionMode; baseOrigin: string; deviceId: string | null }
): () => void {
  let closed = false;
  let ws: WebSocket | null = null;
  let retryTimer: number | undefined;

  const connect = () => {
    if (closed) return;
    const route = routeOverride ?? getResolvedRouteSync();
    const token = getStoredToken();
    const params = new URLSearchParams();
    if (token) params.set("token", token);
    if (route.mode === "cloud_relay" && route.deviceId) {
      params.set("deviceId", route.deviceId);
    }
    const qs = params.toString() ? `?${params.toString()}` : "";

    let wsBase: string;
    if (route.baseOrigin) {
      wsBase = route.baseOrigin.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    } else {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      wsBase = `${proto}//${window.location.host}`;
    }

    const wsPath = route.mode === "cloud_relay" ? "/ws/mobile" : "/ws";
    ws = new WebSocket(`${wsBase}${wsPath}${qs}`);
    ws.onopen = () => onStatus(true);
    ws.onclose = () => {
      onStatus(false);
      if (!closed) {
        retryTimer = window.setTimeout(connect, 2500);
      }
    };
    ws.onerror = () => {
      onStatus(false);
    };
    ws.onmessage = (msg) => {
      try {
        const parsed = JSON.parse(String(msg.data)) as T;
        onEvent(parsed);
      } catch {
        // ignore malformed frames
      }
    };
  };

  connect();
  return () => {
    closed = true;
    if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    ws?.close();
  };
}
