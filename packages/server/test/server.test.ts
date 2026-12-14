import assert from "node:assert/strict";
import childProcess, { ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import WebSocket from "ws";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { createHudServer } from "../src/app.js";

test("HTTP + WebSocket end-to-end flow: snapshot, pairing auth, settings, static PWA, and hook approval", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hud-e2e-"));
  const hudHome = join(dir, "hud");
  const brainDir = join(dir, "brain");
  const codexSessions = join(dir, "codex-sessions");
  const webDist = join(dir, "web-dist");

  await mkdir(join(brainDir, "demo-agy", ".system_generated", "logs"), { recursive: true });
  await writeFile(
    join(brainDir, "demo-agy", ".system_generated", "logs", "transcript.jsonl"),
    [ { step_index: 1, type: "USER_INPUT", content: "Hello HUD" },
      { step_index: 2, type: "PLANNER_RESPONSE", total_tokens: 17 } ]
      .map(row => JSON.stringify({ ...row, created_at: new Date().toISOString() })).join("\n") + "\n",
    "utf8"
  );
  await mkdir(codexSessions, { recursive: true });
  await writeFile(join(codexSessions, "rollout-folder.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id: "folder", cwd: dir } }) + "\n");
  await mkdir(webDist, { recursive: true });
  await writeFile(join(webDist, "index.html"), "<!doctype html><html><body>HUD PWA</body></html>", "utf8");

  const server = createHudServer({
    hudHome,
    antigravity: new AntigravityAdapter({ daemonDir: join(dir, "daemon"), brainDir }),
    codex: new CodexAdapter({ sessionsDir: codexSessions }),
    webDistDir: webDist,
    pollIntervalMs: 5000,
  });

  const port = await server.start(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health & Pairing (loopback)
    const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const pairing = await fetch(`${baseUrl}/api/pairing`).then((r) => r.json());
    assert.ok(typeof pairing.token === "string" && pairing.token.length >= 32);

    // 2. Snapshot & Static PWA
    const snap = await fetch(`${baseUrl}/api/snapshot`).then((r) => r.json());
    assert.equal(snap.sessions.length, 2);
    assert.ok(snap.sessions.some((s: { id: string }) => s.id === "demo-agy"));
    const analytics = await fetch(`${baseUrl}/api/analytics`);
    assert.equal(analytics.status, 200);
    for (const value of [snap.analytics, await analytics.json()]) {
      assert.equal(value.buckets.length, 96);
      assert.equal(value.total24h, 17);
      assert.equal(value.agy24h, 17);
      assert.equal(value.burnRatePerHour, 17);
    }
    const missingFocus = await fetch(`${baseUrl}/api/sessions/codex/demo-agy/focus`, { method: "POST" });
    assert.equal(missingFocus.status, 404);
    // Exercise both dispatch paths without changing the user's active window.
    const launches = mock.method(childProcess, "spawn", () => {
      const child = new ChildProcess();
      process.nextTick(() => { child.emit("spawn"); child.emit("close", 0); });
      return child;
    });
    syncBuiltinESMExports();
    try {
      for (const [session, action] of [["codex/folder", "opened_folder"], ["antigravity/demo-agy", "focused_app"]]) {
        const response = await fetch(`${baseUrl}/api/sessions/${session}/focus`, { method: "POST" });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), process.platform === "win32"
          ? { ok: true, action } : { ok: false, action: "unsupported_platform" });
      }
      if (process.platform === "win32") {
        const [folder, app] = launches.mock.calls;
        assert.deepEqual(folder.arguments, ["explorer.exe", [dir], { shell: false, windowsHide: true, detached: true, stdio: "ignore" }]);
        assert.equal(app.arguments[0], "powershell.exe");
        assert.match(app.arguments[1].at(-1), /AppActivate\('Antigravity'\)/);
      } else assert.equal(launches.mock.callCount(), 0);
    } finally {
      launches.mock.restore();
      syncBuiltinESMExports();
    }

    const html = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.ok(html.includes("HUD PWA"));

    // 3. Remote auth check using HUD_FORCE_REMOTE_AUTH=1
    process.env.HUD_FORCE_REMOTE_AUTH = "1";
    try {
      const unauth = await fetch(`${baseUrl}/api/snapshot`);
      assert.equal(unauth.status, 401);

      const auth = await fetch(`${baseUrl}/api/snapshot`, {
        headers: { Authorization: `Bearer ${pairing.token}` },
      });
      assert.equal(auth.status, 200);
      const remoteFocus = await fetch(`${baseUrl}/api/sessions/antigravity/demo-agy/focus`, {
        method: "POST", headers: { Authorization: `Bearer ${pairing.token}` },
      });
      assert.equal(remoteFocus.status, 403);
    } finally {
      delete process.env.HUD_FORCE_REMOTE_AUTH;
    }

    // 4. WebSocket snapshot + Hook approval roundtrip
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(pairing.token)}`);
    const received: string[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on("message", (raw) => {
        const evt = JSON.parse(String(raw));
        received.push(evt.type);
        if (evt.type === "snapshot") resolve();
      });
      ws.on("error", reject);
    });
    assert.ok(received.includes("snapshot"));

    // Start waiting hook request from local hook script
    const hookPromise = fetch(`${baseUrl}/api/hooks/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent: "antigravity",
        event: "PreToolUse",
        waitForDecision: true,
        sessionId: "demo-agy",
        toolName: "run_command",
        summary: "echo ok",
      }),
    }).then((r) => r.json());

    // Wait briefly until pending approval appears, then approve
    let pendingId = "";
    for (let i = 0; i < 20; i += 1) {
      const { approvals } = await fetch(`${baseUrl}/api/approvals?pendingOnly=true`).then((r) => r.json());
      if (approvals.length > 0) {
        pendingId = approvals[0].id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(pendingId);

    const decided = await fetch(`${baseUrl}/api/approvals/${pendingId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve", reason: "verified" }),
    }).then((r) => r.json());
    assert.equal(decided.status, "approved");

    const hookReply = await hookPromise;
    assert.equal(hookReply.decision, "approve");
    ws.close();
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
