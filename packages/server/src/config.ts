import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, linkSync, rmSync } from "node:fs";
import { homedir, hostname, networkInterfaces } from "node:os";
import { validateHeaderValue } from "node:http";
import { join } from "node:path";
import type { HudSettings, NotificationConfig, RelayConfig, ServerNetworkInfo } from "@my-agent-hud/shared";

export interface HudConfig extends HudSettings { pairingToken: string }

export const hudHome = () => process.env.MY_AGENT_HUD_HOME || join(process.env.USERPROFILE || homedir(), ".my-agent-hud");

const defaults: HudSettings = {
  host: "127.0.0.1", port: 47890, approvalTimeoutMs: 120000, externalQuotaSnapshotPath: null,
  notifications: { enabled: false, onStop: true, onApproval: true }
};

export function settingsFrom(input: unknown, base = defaults): HudSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected settings object");
  const raw = input as Record<string, unknown>;
  const value = { ...base, ...raw };
  if (typeof value.host !== "string" || !value.host.trim() ||
      !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 ||
      !Number.isInteger(value.approvalTimeoutMs) || value.approvalTimeoutMs < 1 ||
      value.approvalTimeoutMs > 2147483647 ||
      (value.externalQuotaSnapshotPath !== null && typeof value.externalQuotaSnapshotPath !== "string")) {
    throw new Error("Invalid server settings");
  }
  if ("notifications" in raw && (!raw.notifications || typeof raw.notifications !== "object" || Array.isArray(raw.notifications))) {
    throw new Error("Invalid notifications");
  }
  const n = { ...base.notifications, ...value.notifications };
  const notifications: NotificationConfig = { enabled: n.enabled, onStop: n.onStop, onApproval: n.onApproval };
  if (Object.values(notifications).some(v => typeof v !== "boolean")) throw new Error("Invalid notification switches");
  for (const key of ["barkUrl", "ntfyUrl", "webhookUrl"] as const) {
    const url = n[key];
    if (url === undefined || url === "") {
      delete notifications[key];
      continue;
    }
    if (typeof url !== "string" || !["http:", "https:"].includes(new URL(url).protocol)) throw new Error("Invalid notification URL");
    notifications[key] = url;
  }
  return { host: value.host, port: value.port, approvalTimeoutMs: value.approvalTimeoutMs,
    externalQuotaSnapshotPath: value.externalQuotaSnapshotPath, notifications };
}

function persistJson(fileName: string, data: unknown, home: string, create: boolean) {
  mkdirSync(home, { recursive: true });
  const temp = join(home, randomUUID() + ".tmp");
  const destination = join(home, fileName);
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    if (create) linkSync(temp, destination);
    else renameSync(temp, destination);
  } finally { rmSync(temp, { force: true }); }
}

export function saveConfig(config: HudConfig, home = hudHome()) { persistJson("config.json", config, home, false); }

export function loadConfig(home = hudHome()): HudConfig {
  let contents: string;
  try { contents = readFileSync(join(home, "config.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const initial = { ...settingsFrom({}), pairingToken: randomBytes(32).toString("hex") };
    try { persistJson("config.json", initial, home, true); return initial; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    contents = readFileSync(join(home, "config.json"), "utf8");
  }
  const raw = JSON.parse(contents);
  if (typeof raw?.pairingToken !== "string" || !raw.pairingToken.length) throw new Error("Invalid config pairing token");
  return { ...settingsFrom(raw), pairingToken: raw.pairingToken };
}

export function relayDefaults(): RelayConfig {
  return {
    enabled: false,
    url: "",
    deviceId: randomUUID(),
    deviceName: hostname() || "desktop-node",
    deviceSecret: "",
    allowRemoteFocus: true,
  };
}

export function relayConfigFrom(input: unknown, base = relayDefaults()): RelayConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected relay config object");
  const raw = input as Record<string, unknown>;
  const rawUrl = raw.url ?? raw.relayUrl;
  const value = {
    enabled: raw.enabled ?? base.enabled,
    url: rawUrl ?? base.url,
    deviceId: raw.deviceId ?? base.deviceId,
    deviceName: raw.deviceName ?? base.deviceName,
    deviceSecret: raw.deviceSecret ?? base.deviceSecret,
    allowRemoteFocus: raw.allowRemoteFocus ?? base.allowRemoteFocus ?? true,
  };
  if (typeof value.enabled !== "boolean" ||
      typeof value.url !== "string" ||
      typeof value.deviceId !== "string" || !value.deviceId.trim() ||
      typeof value.deviceName !== "string" || !value.deviceName.trim() ||
      typeof value.deviceSecret !== "string" ||
      typeof value.allowRemoteFocus !== "boolean") {
    throw new Error("Invalid relay config");
  }
  const trimmedUrl = value.url.trim();
  if (trimmedUrl) {
    const parsed = new URL(trimmedUrl);
    if (!["ws:", "wss:"].includes(parsed.protocol)) throw new Error("Invalid relay URL protocol");
    if (parsed.username || parsed.password || parsed.search || parsed.hash ||
        !["/", "/ws/node"].includes(parsed.pathname)) throw new Error("Invalid relay endpoint");
    // The spec also supports the loopback test server and the private WireGuard entry.
    if (parsed.protocol === "ws:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) &&
        !/^10\.10\.0\.\d+$/.test(parsed.hostname)) throw new Error("Public relay requires WSS");
  } else if (value.enabled) {
    throw new Error("Relay URL is required when relay is enabled");
  }
  if (value.enabled && !value.deviceSecret.trim()) throw new Error("Missing relay device secret");
  try {
    validateHeaderValue("X-Device-Id", value.deviceId);
    validateHeaderValue("Authorization", value.deviceSecret);
  } catch { throw new Error("Invalid relay credentials"); }
  return {
    enabled: value.enabled,
    url: trimmedUrl,
    deviceId: value.deviceId.trim(),
    deviceName: value.deviceName.trim(),
    deviceSecret: value.deviceSecret,
    allowRemoteFocus: value.allowRemoteFocus,
  };
}

export function saveRelayConfig(config: RelayConfig, home = hudHome()) {
  persistJson("relay.json", relayConfigFrom(config), home, false);
}

export function loadRelayConfig(home = hudHome()): RelayConfig {
  try {
    const contents = readFileSync(join(home, "relay.json"), "utf8");
    return relayConfigFrom(JSON.parse(contents));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const initial = relayDefaults();
    try { persistJson("relay.json", initial, home, true); return initial; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    return relayConfigFrom(JSON.parse(readFileSync(join(home, "relay.json"), "utf8")));
  }
}

export function getLocalNetworkUrls(port: number, token: string): ServerNetworkInfo {
  const link = (ip: string) => `http://${ip}:${port}/api/pair?token=${encodeURIComponent(token)}`;
  const lan = new Set<string>(), tailscale = new Set<string>();
  for (const addresses of Object.values(networkInterfaces())) {
    for (const entry of addresses ?? []) {
      if (entry.internal || entry.family !== "IPv4") continue;
      const [a, b] = entry.address.split(".").map(Number);
      (a === 100 && b >= 64 && b <= 127 ? tailscale : lan).add(link(entry.address));
    }
  }
  return { port, localUrl: `http://127.0.0.1:${port}`, lanUrls: [...lan], tailscaleUrls: [...tailscale] };
}
