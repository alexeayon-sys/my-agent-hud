import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHudServer } from "../src/app.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";

test("session dispatch shares launches, scopes keys and replays the original receipt", async t => {
  const home = await mkdtemp(join(tmpdir(), "hud-dispatch-"));
  const codex = new CodexAdapter();
  const antigravity = new AntigravityAdapter();
  const options = { hudHome: home, codex, antigravity, pollIntervalMs: 60_000 };
  let server = createHudServer(options);
  let port = await server.start(0, "127.0.0.1");
  let calls = 0;
  let gate: Promise<void> = Promise.resolve();
  let entered = () => {};
  let fail = false;
  const launch = async (sessionId?: string) => {
    const runId = String(++calls);
    entered();
    await gate;
    if (fail) throw new Error("CLI unavailable");
    return { runId, sessionId, spawnError: Promise.resolve(undefined) };
  };
  t.mock.method(codex, "startSession", () => launch());
  t.mock.method(codex, "sendMessage", (id: string) => launch(id));
  t.mock.method(antigravity, "sendMessage", (id: string) => launch(id));
  const post = async (path: string, body: object) => {
    const res = await fetch("http://127.0.0.1:" + port + "/api/sessions" + path, {
      method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    const start = { agent: "codex", prompt: "hello", clientRequestId: "same-key" };
    const send = { text: "hello", clientRequestId: "same-key" };
    for (const [path, payload] of [["", start], ["/codex/a/messages", send]] as const) {
      const before = calls;
      const started = new Promise<void>(resolve => { entered = resolve; });
      let release!: () => void;
      gate = new Promise<void>(resolve => { release = resolve; });
      const first = post(path, payload);
      await started;
      const duplicate = post(path, { model: undefined, ...payload });
      try {
        assert.equal((await post(path, { ...payload, model: "different" })).status, 409);
      } finally { release(); }
      const result = await first;
      assert.equal(result.status, 202);
      assert.deepEqual(await duplicate, result);
      assert.deepEqual(await post(path, payload), result);
      assert.equal((await post(path, { ...payload, model: "different" })).status, 409);
      assert.equal(calls, before + 1);
    }
    assert.equal((await post("/codex/b/messages", send)).status, 202);
    assert.equal((await post("/antigravity/a/messages", send)).status, 202);
    assert.equal(calls, 4);
    for (const clientRequestId of [undefined, "", "  ", 42]) {
      const body = { ...start, clientRequestId };
      assert.notEqual((await post("", body)).body.runId, (await post("", body)).body.runId);
    }
    fail = true;
    const retry = { ...start, clientRequestId: "retry" };
    assert.equal((await post("", retry)).status, 500);
    fail = false;
    const accepted = await post("", retry);
    assert.equal(accepted.status, 202);
    const beforeRestart = calls;
    await server.close();
    server = createHudServer(options);
    port = await server.start(0, "127.0.0.1");
    assert.deepEqual(await post("", retry), accepted);
    assert.equal(calls, beforeRestart);
  } finally {
    await server.close();
    await rm(home, { recursive: true, force: true });
  }
});
