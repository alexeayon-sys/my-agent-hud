import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { createHudServer } from "../src/app.js";
import { buildProtocolSnapshot, handleProtocolQuery } from "../src/protocol-mapper.js";

test("buildProtocolSnapshot and handleProtocolQuery map sessions, quotas, approvals, and statistics", () => {
  const now = new Date().toISOString();
  const snapshot = buildProtocolSnapshot({
    revision: 7,
    settings: {
      host: "0.0.0.0",
      port: 47890,
      approvalTimeoutMs: 120000,
      externalQuotaSnapshotPath: null,
      notifications: { enabled: false, onStop: true, onApproval: true },
    },
    sessions: [
      {
        id: "cdx-1",
        agent: "codex",
        title: "Refactor protocol mapper",
        cwd: "C:\\proj",
        model: "gpt-6.2-astra",
        state: "running",
        updatedAt: now,
        messageCount: 4,
        tokenUsage: { input: 500, output: 200, cached: 100, total: 700 },
      },
    ],
    quotas: [
      {
        agent: "codex",
        plan: "plus",
        updatedAt: now,
        windows: [
          { id: "primary", label: "5h", shortLabel: "5h", usedPercent: 72, windowMinutes: 300, resetAt: now, source: "official_log" },
        ],
      },
      {
        agent: "antigravity",
        updatedAt: now,
        windows: [
          { id: "local_5h", label: "Local 5h", shortLabel: "5h", usedPercent: null, usedTokens: 1500, windowMinutes: 300, source: "local_ledger" },
        ],
      },
    ],
    approvals: [
      {
        id: "app-1",
        agent: "antigravity",
        sessionId: "agy-1",
        toolName: "run_command",
        summary: "npm test",
        status: "pending",
        createdAt: now,
      },
    ],
    analytics: {
      buckets: [{ start: now, antigravity: 1500, codex: 700, total: 2200 }],
      agy24h: 1500,
      codex24h: 700,
      total24h: 2200,
      burnRatePerHour: 2200,
    },
  });

  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.statisticsRevision, 7);
  assert.equal(snapshot.quotas[0].status, "warning");
  assert.equal(snapshot.sessions[0].state, "running");
  assert.equal(snapshot.approvals.length, 1);
  assert.equal(snapshot.providers.length, 2);

  const stats = handleProtocolQuery(
    "statistics",
    {},
    {
      revision: 7,
      sessions: [
        {
          id: "cdx-1",
          agent: "codex",
          title: "Refactor",
          state: "running",
          updatedAt: now,
          messageCount: 1,
        },
      ],
      quotas: [],
      analytics: {
        buckets: [{ start: now, antigravity: 1500, codex: 700, total: 2200 }],
        agy24h: 1500,
        codex24h: 700,
        total24h: 2200,
        burnRatePerHour: 2200,
      },
    }
  );
  assert.equal(stats.kind, "statistics");
  assert.equal((stats as { totals: { selectedTokens: number } }).totals.selectedTokens, 2200);

  const sess = handleProtocolQuery(
    "sessions",
    { source: "codex" },
    {
      revision: 7,
      sessions: [
        { id: "cdx-1", agent: "codex", title: "Alpha", state: "idle", updatedAt: now, messageCount: 1 },
        { id: "agy-1", agent: "antigravity", title: "Beta", state: "idle", updatedAt: now, messageCount: 1 },
      ],
      quotas: [],
      analytics: { buckets: [], agy24h: 0, codex24h: 0, total24h: 0, burnRatePerHour: 0 },
    }
  );
  assert.equal(sess.kind, "sessions");
  assert.equal((sess as { items: unknown[] }).items.length, 1);
});

test("HTTP /api/protocol/snapshot and /api/protocol/query return mapped protocol responses", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hud-proto-"));
  const hudHome = join(dir, "hud");
  const brainDir = join(dir, "brain");
  const codexSessions = join(dir, "codex");
  await mkdir(brainDir, { recursive: true });
  await mkdir(codexSessions, { recursive: true });

  const server = createHudServer({
    hudHome,
    antigravity: new AntigravityAdapter({ daemonDir: join(dir, "daemon"), brainDir }),
    codex: new CodexAdapter({ sessionsDir: codexSessions }),
    pollIntervalMs: 5000,
  });
  const port = await server.start(0, "127.0.0.1");

  try {
    const snap = await fetch(`http://127.0.0.1:${port}/api/protocol/snapshot`).then((r) => r.json());
    assert.equal(snap.schemaVersion, 1);
    assert.equal(snap.providers.length, 2);

    const q = await fetch(`http://127.0.0.1:${port}/api/protocol/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "quota_history", params: {} }),
    }).then((r) => r.json());
    assert.equal(q.kind, "quota_history");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
