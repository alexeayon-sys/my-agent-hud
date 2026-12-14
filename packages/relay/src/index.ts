import { createRelayServer } from "./server.js";

const host = process.env.RELAY_HOST || "127.0.0.1";
const port = Number(process.env.RELAY_PORT || 47891);
const dataDir = process.env.RELAY_DATA_DIR || undefined;
const mobileTokens = (process.env.RELAY_MOBILE_TOKENS || "")
  .split(",")
  .map(t => t.trim())
  .filter(Boolean);

const relay = createRelayServer({
  dataDir,
  adminSecret: process.env.RELAY_ADMIN_SECRET || undefined,
  mobileTokens,
});

try {
  const boundPort = await relay.start(port, host);
  console.log(`my-agent-hud relay listening on http://${host}:${boundPort}`);
  if (!process.env.RELAY_ADMIN_SECRET) {
    console.warn("No RELAY_ADMIN_SECRET set. Configure one to enable admin access after restart.");
  }

  async function shutdown() {
    try {
      await relay.close();
    } catch {
      console.error("Relay shutdown failed");
      process.exitCode = 1;
    }
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch {
  await relay.close();
  console.error("Relay startup failed");
  process.exitCode = 1;
}
