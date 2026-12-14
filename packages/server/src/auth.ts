import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export function isLoopbackAddress(addr?: string) {
  return process.env.HUD_FORCE_REMOTE_AUTH !== "1" &&
    (addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1");
}

export function extractToken(req: IncomingMessage, url: URL): string | undefined {
  const bearer = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "");
  if (bearer) return bearer[1];
  const header = req.headers["x-hud-token"];
  if (typeof header === "string" && header) return header;
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const cookie = part.trim();
    if (cookie.startsWith("hud_token=")) {
      try { return decodeURIComponent(cookie.slice("hud_token=".length)); }
      catch { return undefined; }
    }
  }
  if (url.pathname === "/ws" || url.pathname === "/api/pair") return url.searchParams.get("token") ?? undefined;
}

export function matchesToken(token: unknown, expected: string) {
  if (typeof token !== "string" || !token || !expected) return false;
  const actual = Buffer.from(token);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

function isAllowedBrowserOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
  } catch {
    return false;
  }
}

function isAllowedLoopbackHost(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (!host) return true;
  try {
    const parsed = new URL(`http://${host}`);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
  } catch {
    return false;
  }
}

export function isAuthorized(req: IncomingMessage, url: URL, expectedToken: string) {
  if (matchesToken(extractToken(req, url), expectedToken)) return true;
  return isLoopbackAddress(req.socket.remoteAddress) && isAllowedLoopbackHost(req) && isAllowedBrowserOrigin(req);
}
