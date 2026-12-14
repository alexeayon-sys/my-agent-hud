import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import type { NodeTunnelFrame, RelayConfig, RpcResponseFrame } from "@my-agent-hud/shared";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { createHudServer } from "../src/app.js";
import { loadRelayConfig, relayConfigFrom, saveRelayConfig } from "../src/config.js";
import { RelayClient } from "../src/relay-client.js";
import type { OnChunk } from "../src/adapters/command.js";

async function startMockRelay() {
  const httpServer = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const frames: NodeTunnelFrame[] = [];
  const connections: { headers: Record<string, string | string[] | undefined>; ws: WebSocket }[] = [];
  const waiters: Array<(frame: NodeTunnelFrame) => boolean> = [];

  httpServer.on("upgrade", (req, socket, head) => {
    if (req.url !== "/ws/node") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      connections.push({ headers: req.headers, ws });
      ws.on("message", raw => {
        const frame = JSON.parse(raw.toString()) as NodeTunnelFrame;
        frames.push(frame);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i](frame)) waiters.splice(i, 1);
        }
      });
    });
  });

  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const address = httpServer.address();
  assert(address && typeof address !== "string");

  function waitForFrame<T extends NodeTunnelFrame["type"]>(
    type: T,
    predicate: (frame: Extract<NodeTunnelFrame, { type: T }>) => boolean = () => true,
  ): Promise<Extract<NodeTunnelFrame, { type: T }>> {
    const existing = frames.find(
      (f): f is Extract<NodeTunnelFrame, { type: T }> => f.type === type && predicate(f as Extract<NodeTunnelFrame, { type: T }>),
    );
    if (existing) return Promise.resolve(existing);
    return new Promise(resolve => {
      waiters.push(frame => {
        if (frame.type === type && predicate(frame as Extract<NodeTunnelFrame, { type: T }>)) {
          resolve(frame as Extract<NodeTunnelFrame, { type: T }>);
          return true;
        }
        return false;
      });
    });
  }

  return {
    port: address.port,
    url: `ws://127.0.0.1:${address.port}/ws/node`,
    frames,
    connections,
    waitForFrame,
    async close() {
      for (const c of connections) c.ws.terminate();
      wss.close();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
    },
  };
}

test("relay config loads defaults, persists relay.json, and validates URLs", async () => {
  const home = await mkdtemp(join(tmpdir(), "hud-relay-cfg-"));
  try {
    const initial = loadRelayConfig(home);
    assert.equal(initial.enabled, false);
    assert.ok(initial.deviceId.length > 0);
    assert.equal(loadRelayConfig(home).deviceId, initial.deviceId);
    assert.equal(initial.allowRemoteFocus, true);

    const saved: RelayConfig = {
      enabled: true,
      url: "wss://relay.example.com/ws/node",
      deviceId: "dev-123",
      deviceName: "Test-PC",
      deviceSecret: "secret-abc",
      allowRemoteFocus: false,
    };
    saveRelayConfig(saved, home);
    const reloaded = loadRelayConfig(home);
    assert.deepEqual(reloaded, saved);

    const aliased = relayConfigFrom({
      enabled: true,
      relayUrl: "ws://127.0.0.1:47891/ws/node",
      deviceId: "dev-alias",
      deviceName: "Alias-PC",
      deviceSecret: "sec",
    });
    assert.equal(aliased.url, "ws://127.0.0.1:47891/ws/node");
    assert.throws(() => relayConfigFrom({ ...saved, deviceSecret: "" }), /secret/i);
    assert.throws(() => relayConfigFrom({ ...saved, url: "ws://relay.example.com" }), /WSS/);
    assert.throws(() => relayConfigFrom({ enabled: true, url: "http://invalid.example.com" }), /protocol/i);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("RelayClient registers, pushes snapshot/events, forwards RPCs, blocks hooks, and preserves clientRequestId", async t => {
  const home = await mkdtemp(join(tmpdir(), "hud-relay-e2e-"));
  const relay = await startMockRelay();
  const codex = new CodexAdapter();
  const antigravity = new AntigravityAdapter();
  let startCalls = 0;

  t.mock.method(codex, "listSessions", async () => []);
  t.mock.method(antigravity, "listSessions", async () => []);
  t.mock.method(codex, "getQuota", async () => ({ agent: "codex" as const, updatedAt: new Date().toISOString(), windows: [] }));
  t.mock.method(antigravity, "getQuota", async () => ({ agent: "antigravity" as const, updatedAt: new Date().toISOString(), windows: [] }));
  t.mock.method(codex, "getSamples", async () => []);
  t.mock.method(antigravity, "getSamples", async () => []);
  t.mock.method(codex, "startSession", async (_request: unknown, emit: OnChunk) => {
    const runId = `run-${++startCalls}`;
    emit({ runId, sessionId: "sess-1", agent: "codex", stream: "stdout", chunk: "started", timestamp: new Date().toISOString() });
    return { runId, sessionId: "sess-1", spawnError: Promise.resolve(undefined) };
  });

  const relayConfig: RelayConfig = {
    enabled: true,
    url: relay.url,
    deviceId: "device-test-1",
    deviceName: "Win-Node",
    deviceSecret: "super-secret-token",
    allowRemoteFocus: false,
  };

  const hudServer = createHudServer({
    hudHome: home,
    codex,
    antigravity,
    pollIntervalMs: 60_000,
    relayConfig,
  });

  try {
    await hudServer.start(0, "127.0.0.1");
    const hello = await relay.waitForFrame("node.hello");
    assert.equal(hello.payload.deviceId, "device-test-1");
    assert.equal(hello.payload.deviceName, "Win-Node");
    assert.ok(!hello.payload.capabilities.includes("focus"));
    assert.equal(relay.connections[0].headers.authorization, "Bearer super-secret-token");
    assert.equal(relay.connections[0].headers["x-device-id"], "device-test-1");

    const ws = relay.connections[0].ws;
    ws.send(JSON.stringify({
      type: "node.hello_ack",
      payload: { serverTime: new Date().toISOString(), heartbeatIntervalMs: 25_000 },
    }));

    const snapshotPush = await relay.waitForFrame("event.push", f => f.event.type === "snapshot");
    assert.equal(snapshotPush.deviceId, "device-test-1");
    assert.equal(snapshotPush.event.type, "snapshot");

    // 1. Forward GET /api/snapshot
    ws.send(JSON.stringify({
      type: "rpc.request",
      correlationId: "corr-snap",
      method: "GET",
      path: "/api/snapshot",
      timeoutMs: 5000,
    }));
    const snapRes = await relay.waitForFrame("rpc.response", f => f.correlationId === "corr-snap") as RpcResponseFrame;
    assert.equal(snapRes.status, 200);
    assert.equal((snapRes.body as { version: string }).version, "0.1.0");

    // 2. Reject /api/hooks/event with 403
    ws.send(JSON.stringify({
      type: "rpc.request",
      correlationId: "corr-hook",
      method: "POST",
      path: "/api/hooks/event",
      body: { agent: "codex", event: "PreToolUse" },
      timeoutMs: 5000,
    }));
    const hookRes = await relay.waitForFrame("rpc.response", f => f.correlationId === "corr-hook") as RpcResponseFrame;
    assert.equal(hookRes.status, 403);
    ws.send(JSON.stringify({ type: "rpc.request", method: "POST", path: "/api/hooks/future", correlationId: "all-hooks" }));
    assert.equal((await relay.waitForFrame("rpc.response", f => f.correlationId === "all-hooks")).status, 403);

    // 3. Reject /api/sessions/:agent/:id/focus when allowRemoteFocus is false
    ws.send(JSON.stringify({
      type: "rpc.request",
      correlationId: "corr-focus",
      method: "POST",
      path: "/api/sessions/codex/sess-1/focus",
      timeoutMs: 5000,
    }));
    const focusRes = await relay.waitForFrame("rpc.response", f => f.correlationId === "corr-focus") as RpcResponseFrame;
    assert.equal(focusRes.status, 403);

    // 4. End-to-end clientRequestId idempotency passthrough
    const reqBody = { agent: "codex", prompt: "hello from mobile", clientRequestId: "req-uuid-1" };
    ws.send(JSON.stringify({
      type: "rpc.request",
      correlationId: "corr-start-1",
      method: "POST",
      path: "/api/sessions",
      headers: { "x-client-request-id": "req-uuid-1" },
      body: reqBody,
      timeoutMs: 5000,
    }));
    const startRes1 = await relay.waitForFrame("rpc.response", f => f.correlationId === "corr-start-1") as RpcResponseFrame;
    assert.equal(startRes1.status, 202);
    const output = await relay.waitForFrame("event.push", f => f.event.type === "command_output");
    assert.equal(output.deviceId, relayConfig.deviceId);

    ws.send(JSON.stringify({
      type: "rpc.request",
      correlationId: "corr-start-2",
      method: "POST",
      path: "/api/sessions",
      headers: { "X-Client-Request-Id": "req-uuid-1" },
      body: { agent: reqBody.agent, prompt: reqBody.prompt },
      timeoutMs: 5000,
    }));
    const startRes2 = await relay.waitForFrame("rpc.response", f => f.correlationId === "corr-start-2") as RpcResponseFrame;
    assert.equal(startRes2.status, 202);
    assert.deepEqual(startRes2.body, startRes1.body);
    assert.equal(startCalls, 1);

    ws.send(JSON.stringify({
      type: "rpc.request",
      correlationId: "corr-start-conflict",
      method: "POST",
      path: "/api/sessions",
      body: { ...reqBody, prompt: "mutated prompt" },
      timeoutMs: 5000,
    }));
    const conflictRes = await relay.waitForFrame("rpc.response", f => f.correlationId === "corr-start-conflict") as RpcResponseFrame;
    assert.equal(conflictRes.status, 409);
  } finally {
    await hudServer.close();
    await relay.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("RelayClient sends heartbeats and reconnects with backoff when heartbeat times out", async () => {
  const relay = await startMockRelay();
  const client = new RelayClient({
    config: {
      enabled: true,
      url: relay.url,
      deviceId: "device-hb-1",
      deviceName: "HB-Node",
      deviceSecret: "hb-secret",
      allowRemoteFocus: true,
    },
    appVersion: "0.1.0",
    getLocalPort: () => 47890,
    getPairingToken: () => "tok",
    getSnapshot: async () => ({
      sessions: [],
      quotas: [],
      approvals: [],
      serverTime: new Date().toISOString(),
      version: "0.1.0",
    }),
    getRevision: () => 1,
    heartbeatIntervalMs: 50,
    heartbeatTimeoutMs: 60,
    backoffStepsMs: [30, 60],
    jitterFactor: 0,
  });

  try {
    client.start();
    await relay.waitForFrame("node.hello");
    relay.connections[0].ws.send(JSON.stringify({
      type: "node.hello_ack",
      payload: { serverTime: new Date().toISOString(), heartbeatIntervalMs: 50 },
    }));

    const hb = await relay.waitForFrame("node.heartbeat");
    assert.equal(hb.payload.revision, 1);

    // Do not send node.heartbeat_ack -> client should terminate and reconnect
    const secondHello = await relay.waitForFrame("node.hello", () => relay.connections.length >= 2);
    assert.equal(secondHello.payload.deviceId, "device-hb-1");
    assert.ok(relay.connections.length >= 2);
  } finally {
    await client.stop();
    await relay.close();
  }
});
