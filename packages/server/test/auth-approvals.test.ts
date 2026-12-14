import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import test from "node:test";
import { join } from "node:path";
import type { WsEvent } from "@my-agent-hud/shared";
import { ApprovalQueue } from "../src/approvals.js";
import { isAuthorized, isLoopbackAddress } from "../src/auth.js";
import { loadConfig, settingsFrom } from "../src/config.js";
import { Notifier } from "../src/notifier.js";
import { Store } from "../src/store.js";

test("new installations only listen on the local machine", () => {
  assert.equal(settingsFrom({}).host, "127.0.0.1");
});

function fakeReq(remoteAddress: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    headers,
    socket: { remoteAddress },
  } as unknown as IncomingMessage;
}

test("auth enforces loopback vs pairing token and never trusts X-Forwarded-For", () => {
  const token = "secret-pairing-token";
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("100.64.0.2"), false);

  const remoteUnauth = fakeReq("192.168.1.50", { "x-forwarded-for": "127.0.0.1" });
  assert.equal(isAuthorized(remoteUnauth, new URL("http://host/api/snapshot"), token), false);

  // Query token only accepted on /ws and /api/pair
  assert.equal(isAuthorized(remoteUnauth, new URL(`http://host/api/snapshot?token=${token}`), token), false);
  assert.equal(isAuthorized(remoteUnauth, new URL(`http://host/ws?token=${token}`), token), true);

  const remoteBearer = fakeReq("100.64.0.8", { authorization: `Bearer ${token}` });
  assert.equal(isAuthorized(remoteBearer, new URL("http://host/api/snapshot"), token), true);

  const remoteCookie = fakeReq("100.64.0.8", { cookie: `hud_token=${encodeURIComponent(token)}` });
  assert.equal(isAuthorized(remoteCookie, new URL("http://host/api/snapshot"), token), true);

  const evilOrigin = fakeReq("127.0.0.1", { origin: "https://evil.example" });
  assert.equal(isAuthorized(evilOrigin, new URL("http://127.0.0.1/api/snapshot"), token), false);

  const localOrigin = fakeReq("127.0.0.1", { origin: "http://127.0.0.1:47890" });
  assert.equal(isAuthorized(localOrigin, new URL("http://127.0.0.1/api/snapshot"), token), true);

  const withBark = settingsFrom({ notifications: { enabled: true, barkUrl: "https://api.day.app/abc" } });
  const cleared = settingsFrom({ notifications: { barkUrl: "" } }, withBark);
  assert.equal(cleared.notifications.barkUrl, undefined);
});

test("ApprovalQueue resolves pending decision and falls back to ask on timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hud-approvals-"));
  const store = new Store(dir);
  try {
    const config = loadConfig(dir);
    config.approvalTimeoutMs = 60;
    const events: WsEvent[] = [];
    const notifier = new Notifier(() => config.notifications);
    const queue = new ApprovalQueue(store, notifier, () => config, (e) => events.push(e));

    const pendingPromise = queue.handleHookEvent({
      agent: "antigravity",
      event: "PreToolUse",
      waitForDecision: true,
      sessionId: "s-1",
      toolName: "run_command",
      summary: "npm test",
    });

    const pendingList = queue.list(true);
    assert.equal(pendingList.length, 1);
    const decided = queue.decide(pendingList[0].id, { decision: "approve", reason: "Looks safe" });
    assert.equal(decided.status, "approved");

    const decision = await pendingPromise;
    assert.deepEqual(decision, { id: pendingList[0].id, decision: "approve", reason: "Looks safe" });
    assert.equal(events.some((e) => e.type === "approval_created"), true);
    assert.equal(events.some((e) => e.type === "approval_resolved"), true);

    assert.equal(queue.decide(decided.id, { decision: "approve" }).decidedAt, decided.decidedAt);
    assert.throws(() => queue.decide(decided.id, { decision: "deny" }), { statusCode: 409 });
    assert.equal(events.filter(event => event.type === "approval_resolved").length, 1);

    // Timeout case
    const timeoutDecision = await queue.handleHookEvent({
      agent: "antigravity",
      event: "PreToolUse",
      waitForDecision: true,
      sessionId: "s-1",
      toolName: "run_command",
      summary: "rm -rf build",
    });
    assert.equal((timeoutDecision as { decision: string }).decision, "ask");
    const all = queue.list(false);
    assert.equal(all[0].status, "timeout");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
