import { createHudServer } from "./app.js";
import { getLocalNetworkUrls } from "./config.js";

const server = createHudServer();
try {
  const port = await server.start();
  const network = getLocalNetworkUrls(port, "");
  console.log(`Local: ${network.localUrl}`);


  async function shutdown() {
    try { await server.close(); }
    catch { console.error("HUD shutdown failed"); process.exitCode = 1; }
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch {
  await server.close();
  console.error("HUD startup failed");
  process.exitCode = 1;
}
