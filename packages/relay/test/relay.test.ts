import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { createRelayServer, type NodeTunnelFrame } from "../src/server.js";

function waitForMessage<T = unknown>(ws: WebSocket, predicate?: (msg: T) => boolean): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for WebSocket message")), 4000);
    function onMessage(raw: WebSocket.RawData) {
      const parsed = JSON.parse(raw.toString()) as T;
      if (!predicate || predicate(parsed)) {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(parsed);
      }
    }
    ws.on("message", onMessage);
    ws.once("error", err => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

test("cloud relay: auth, node uplink, RPC forwarding, hooks guard, idempotency, and mobile WS", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "hud-relay-test-"));
  const adminSecret = "test-admin-secret-0123456789";
  const relay = createRelayServer({ dataDir, adminSecret, rpcTimeoutMs: 2000 });
  const port = await relay.start(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  t.after(async () => {
    await relay.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. Health check
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json() as { ok: boolean; onlineDevices: number };
  assert.equal(health.ok, true);
  assert.equal(health.onlineDevices, 0);

  // 2. Unauthorized mobile / admin access rejected
  assert.equal((await fetch(`${baseUrl}/api/devices`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/relay/admin/devices`, { method: "POST" })).status, 401);

  // 3. Admin registers a desktop device & issues a one-time pair code
  const regRes = await fetch(`${baseUrl}/api/relay/admin/devices`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminSecret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ deviceName: "Workstation-Win", platform: "win32", directUrls: ["http://192.0.2.12:47890"] }),
  });
  assert.equal(regRes.status, 201);
  const { deviceId, deviceSecret } = await regRes.json() as { deviceId: string; deviceSecret: string };
  assert.ok(deviceId);
  assert.ok(deviceSecret);

  const codeRes = await fetch(`${baseUrl}/api/relay/admin/pair-codes`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminSecret}` },
  });
  assert.equal(codeRes.status, 201);
  const { code } = await codeRes.json() as { code: string };

  const pairRes = await fetch(`${baseUrl}/api/relay/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  assert.equal(pairRes.status, 200);
  const { token: mobileToken } = await pairRes.json() as { token: string };
  assert.ok(mobileToken);

  // One-time code cannot be reused
  const reuseRes = await fetch(`${baseUrl}/api/relay/pair?code=${encodeURIComponent(code)}`);
  assert.equal(reuseRes.status, 401);

  // Offline device returns 503
  const offlineRes = await fetch(`${baseUrl}/api/devices/${deviceId}/snapshot`, {
    headers: { Authorization: `Bearer ${mobileToken}` },
  });
  assert.equal(offlineRes.status, 503);

  // 4. Mobile WebSocket connects
  const mobileWs = new WebSocket(`${wsBase}/ws/mobile?deviceId=${encodeURIComponent(deviceId)}`, {
    headers: { Authorization: `Bearer ${mobileToken}` },
  });
  await new Promise<void>((resolve, reject) => {
    mobileWs.once("open", resolve);
    mobileWs.once("error", reject);
  });
  t.after(() => mobileWs.close());

  // 5. Desktop node connects with invalid secret -> rejected
  const badNodeWs = new WebSocket(`${wsBase}/ws/node`, {
    headers: { Authorization: "Bearer wrong-secret", "X-Device-Id": deviceId },
  });
  await new Promise<void>(resolve => {
    badNodeWs.once("unexpected-response", (_req, res) => {
      assert.equal(res.statusCode, 401);
      resolve();
    });
    badNodeWs.once("error", () => resolve());
  });

  // 6. Desktop node connects with valid deviceSecret & sends node.hello
  const nodeWs = new WebSocket(`${wsBase}/ws/node`, {
    headers: { Authorization: `Bearer ${deviceSecret}`, "X-Device-Id": deviceId },
  });
  await new Promise<void>((resolve, reject) => {
    nodeWs.once("open", resolve);
    nodeWs.once("error", reject);
  });

  const helloAckPromise = waitForMessage<{ type: string; payload: { heartbeatIntervalMs: number } }>(
    nodeWs,
    m => m.type === "node.hello_ack",
  );
  const onlineEventPromise = waitForMessage<{ type: string; data: { deviceId: string; status: string } }>(
    mobileWs,
    m => m.type === "device_status" && m.data.status === "online",
  );

  nodeWs.send(JSON.stringify({
    type: "node.hello",
    payload: {
      deviceId,
      deviceName: "Workstation-Win",
      platform: "win32",
      arch: "x64",
      appVersion: "0.1.0",
      capabilities: ["snapshot", "approvals", "messages", "focus"],
    },
  }));

  const helloAck = await helloAckPromise;
  assert.equal(helloAck.payload.heartbeatIntervalMs, 25_000);
  const onlineEvent = await onlineEventPromise;
  assert.equal(onlineEvent.data.deviceId, deviceId);

  // Heartbeat
  const hbAckPromise = waitForMessage<{ type: string }>(nodeWs, m => m.type === "node.heartbeat_ack");
  nodeWs.send(JSON.stringify({ type: "node.heartbeat", payload: { time: new Date().toISOString() } }));
  await hbAckPromise;

  // Device list shows online
  const devListRes = await fetch(`${baseUrl}/api/devices`, {
    headers: { Authorization: `Bearer ${mobileToken}` },
  });
  assert.equal(devListRes.status, 200);
  const devList = await devListRes.json() as { devices: Array<{ deviceId: string; status: string }> };
  assert.equal(devList.devices[0]?.status, "online");

  // 7. Wire node RPC handler
  let messageSendCount = 0;
  nodeWs.on("message", raw => {
    const frame = JSON.parse(raw.toString()) as NodeTunnelFrame;
    if (frame.type !== "rpc.request") return;
    if (frame.path === "/api/snapshot") {
      nodeWs.send(JSON.stringify({
        type: "rpc.response",
        correlationId: frame.correlationId,
        status: 200,
        body: { sessions: [], quotas: [], approvals: [], version: "0.1.0" },
      }));
      return;
    }
    if (frame.path === "/api/sessions/codex/s1/messages") {
      messageSendCount++;
      const body = frame.body as { clientRequestId?: string; text?: string };
      nodeWs.send(JSON.stringify({
        type: "rpc.response",
        correlationId: frame.correlationId,
        status: 202,
        body: { runId: `run-${messageSendCount}`, sessionId: "s1", echoedClientRequestId: body.clientRequestId },
      }));
    }
  });

  // Forwarded snapshot
  const snapRes = await fetch(`${baseUrl}/api/devices/${deviceId}/snapshot`, {
    headers: { Authorization: `Bearer ${mobileToken}` },
  });
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json() as { version: string };
  assert.equal(snap.version, "0.1.0");

  // 8. Hooks endpoint must be blocked with 403
  const hookRes = await fetch(`${baseUrl}/api/devices/${deviceId}/hooks/event`, {
    method: "POST",
    headers: { Authorization: `Bearer ${mobileToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ agent: "codex", event: "PreToolUse" }),
  });
  assert.equal(hookRes.status, 403);

  // 9. Idempotent clientRequestId passthrough & conflict detection
  const msgPayload = { text: "continue", clientRequestId: "req-idem-123" };
  const send1 = await fetch(`${baseUrl}/api/devices/${deviceId}/sessions/codex/s1/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${mobileToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(msgPayload),
  });
  assert.equal(send1.status, 202);
  const send1Body = await send1.json() as { runId: string; echoedClientRequestId: string };
  assert.equal(send1Body.runId, "run-1");
  assert.equal(send1Body.echoedClientRequestId, "req-idem-123");

  // Duplicate with same clientRequestId & payload -> returns cached result, node not invoked again
  const send2 = await fetch(`${baseUrl}/api/devices/${deviceId}/sessions/codex/s1/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${mobileToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(msgPayload),
  });
  assert.equal(send2.status, 202);
  const send2Body = await send2.json() as { runId: string };
  assert.equal(send2Body.runId, "run-1");
  assert.equal(messageSendCount, 1);

  // Same clientRequestId with different payload -> 409 Conflict
  const conflictRes = await fetch(`${baseUrl}/api/devices/${deviceId}/sessions/codex/s1/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${mobileToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "different prompt", clientRequestId: "req-idem-123" }),
  });
  assert.equal(conflictRes.status, 409);

  // 10. Event push from node reaches mobile WS, and node disconnect triggers offline event
  const pushPromise = waitForMessage<{ type: string; deviceId: string; data: { id: string } }>(
    mobileWs,
    m => m.type === "approval_created",
  );
  nodeWs.send(JSON.stringify({
    type: "event.push",
    event: { type: "approval_created", data: { id: "appr-1" } },
  }));
  const pushed = await pushPromise;
  assert.equal(pushed.deviceId, deviceId);
  assert.equal(pushed.data.id, "appr-1");

  const offlineEventPromise = waitForMessage<{ type: string; data: { status: string } }>(
    mobileWs,
    m => m.type === "device_status" && m.data.status === "offline",
  );
  nodeWs.close();
  const offlineEvent = await offlineEventPromise;
  assert.equal(offlineEvent.data.status, "offline");
});
