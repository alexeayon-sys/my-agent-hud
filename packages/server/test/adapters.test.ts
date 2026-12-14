import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { cleanTitle, buildAnalytics } from "../src/adapters/files.js";
import { command, killActiveCommands } from "../src/adapters/command.js";
import type { CommandOutputPayload } from "@my-agent-hud/shared";

test("cleanTitle extracts and normalizes the user heading", () => {
  assert.equal(cleanTitle("context <USER_REQUEST>\n# Review   <b>this</b>\nchange</USER_REQUEST>"), "Review this change");
  assert.equal(cleanTitle("   # Another heading"), "Another heading");
  assert.equal(cleanTitle(), "");
  assert.equal(cleanTitle("a".repeat(89) + "😀"), "a".repeat(89));
});

test("analytics covers exactly 24 hours and counts both endpoints of the last hour", () => {
  const now = Date.parse("2026-11-29T12:34:56Z");
  const minute = 60_000, start = now - 1440 * minute;
  const result = buildAnalytics(
    [[{ time: start - 1, tokens: 99 }, { time: start, tokens: 2 }, { time: start + 15 * minute, tokens: 3 }]],
    [[{ time: now - 60 * minute - 1, tokens: 5 }, { time: now - 60 * minute, tokens: 7 }],
     [{ time: now, tokens: 11 }, { time: now + 1, tokens: 99 }]], now);
  assert.equal(result.buckets.length, 96);
  for (const [i, bucket] of result.buckets.entries()) {
    assert.equal(Date.parse(bucket.start), start + i * 15 * minute);
    assert.equal(bucket.total, bucket.antigravity + bucket.codex);
  }
  assert.equal(result.buckets[0].antigravity, 2);
  assert.equal(result.buckets[1].antigravity, 3);
  assert.equal(result.buckets[95].codex, 11);
  assert.equal(result.agy24h, 5);
  assert.equal(result.codex24h, 23);
  assert.equal(result.total24h, 28);
  assert.equal(result.burnRatePerHour, 18);
});

test("commands capture a split NDJSON session ID and keep it through close", async () => {
  for (const key of ["thread_id", "session_id", "conversationId"]) {
    const chunks: CommandOutputPayload[] = [];
    const script = `process.stdout.write('diagnostic\\n{"' + process.argv[1]);
      setTimeout(() => {
        process.stdout.write('":"first-id"}\\r\\n{"session_id":"later-id"}\\n');
        setTimeout(() => process.stdout.write('finished\\n'), 20);
      }, 20);`;
    await new Promise<void>(done => {
      command("codex", process.execPath, ["-e", script, key], undefined, chunk => {
        chunks.push(chunk);
        if (chunk.done) done();
      });
    });
    assert.equal(chunks.at(-1)?.exitCode, 0);
    assert.equal(chunks.at(-1)?.sessionId, "first-id");
    assert.equal(chunks.find(c => c.chunk.includes("finished"))?.sessionId, "first-id");
  }
});

test("killActiveCommands terminates a running agent", async () => {
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const finished = new Promise<void>(resolve => {
    command("codex", process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], undefined, chunk => {
      if (chunk.stream === "stdout") ready();
      if (chunk.done) resolve();
    });
  });
  await started;
  await killActiveCommands();
  await finished;
});

test("AntigravityAdapter parses transcripts, aggregates 5h/7d token ledger, and guards session IDs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hud-agy-"));
  try {
    const brainDir = join(dir, "brain");
    const convDir = join(brainDir, "conv-123", ".system_generated", "logs");
    await mkdir(convDir, { recursive: true });

    const now = Date.now();
    const recentIso = new Date(now - 60 * 60 * 1000).toISOString(); // 1h ago (inside 5h & 7d)
    const old2dIso = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString(); // 2d ago (only 7d)
    const old10dIso = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString(); // 10d ago (outside 7d)

    const lines = [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: old10dIso, content: "Initial question" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: old10dIso,
        model: "gemini-4-neon",
        input_tokens: 1000,
        output_tokens: 500,
        cache_read_tokens: 0,
        content: "Old answer",
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        created_at: old2dIso,
        model: "gemini-4-neon",
        input_tokens: 2000,
        output_tokens: 300,
        cache_read_tokens: 200,
        content: "2d answer",
      }),
      "{broken-json-line",
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        created_at: recentIso,
        model: "gemini-4-neon",
        input_tokens: 500,
        output_tokens: 100,
        cache_read_tokens: 50,
        thinking: "Checking files",
        tool_calls: [{ name: "read_file", args: { Path: "a.ts" } }],
        content: "Recent answer",
      }),
    ];
    await writeFile(join(convDir, "transcript.jsonl"), lines.join("\n") + "\n", "utf8");

    const adapter = new AntigravityAdapter({ daemonDir: join(dir, "daemon"), brainDir });
    const sessions = await adapter.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, "conv-123");
    assert.equal(sessions[0].title, "Initial question");
    assert.equal(sessions[0].messageCount, 4);
    assert.equal(sessions[0].tokenUsage?.total, 4650);

    const transcript = await adapter.getTranscript("conv-123", 10);
    assert.equal(transcript.length, 4);
    assert.equal(transcript[3].thinking, "Checking files");
    assert.equal(transcript[3].toolCalls?.[0].name, "read_file");

    const quota = await adapter.getQuota();
    const w5h = quota.windows.find((w) => w.shortLabel === "5h");
    const w7d = quota.windows.find((w) => w.shortLabel === "7d");
    assert.equal(w5h?.usedTokens, 650);
    assert.equal(w7d?.usedTokens, 650 + 2500);

    await assert.rejects(() => adapter.getTranscript("../escape"), /Invalid session ID/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CodexAdapter parses rollout logs, hides developer system prompts by default, and converts resets_at * 1000", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hud-codex-"));
  try {
    const dayDir = join(dir, "sessions", "2026", "11", "30");
    await mkdir(dayDir, { recursive: true });
    const resetSec = 1795987219;
    const weeklyResetSec = 1795971663;
    const nowIso = new Date().toISOString();

    const lines = [
      JSON.stringify({
        timestamp: nowIso,
        type: "session_meta",
        payload: { id: "12345678-1234-4123-8123-123456789abc", cwd: "C:\\proj", title: "Test Codex" },
      }),
      JSON.stringify({ timestamp: nowIso, type: "turn_context", payload: { model: "gpt-6.2-astra" } }),
      JSON.stringify({
        timestamp: nowIso,
        type: "response_item",
        payload: { type: "message", id: "m0", role: "developer", content: [{ type: "input_text", text: "HIDDEN SYSTEM" }] },
      }),
      JSON.stringify({
        timestamp: nowIso,
        type: "response_item",
        payload: { type: "message", id: "m1", role: "user", content: [{ type: "input_text", text: "Hello Codex" }] },
      }),
      JSON.stringify({
        timestamp: nowIso,
        type: "response_item",
        payload: { type: "message", id: "m2", role: "assistant", content: [{ type: "output_text", text: "Done!" }] },
      }),
      JSON.stringify({ timestamp: nowIso, type: "event_msg", payload: { type: "task_started" } }),
      JSON.stringify({ timestamp: nowIso, type: "event_msg", payload: { type: "task_complete" } }),
      JSON.stringify({
        timestamp: nowIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, total_tokens: 1100 },
            last_token_usage: { total_tokens: 1100 },
          },
          rate_limits: {
            plan_type: "plus",
            primary: { used_percent: 15, window_minutes: 300, resets_at: resetSec },
            secondary: { used_percent: 45, window_minutes: 10080, resets_at: weeklyResetSec },
          },
        },
      }),
    ];

    await writeFile(join(dayDir, "rollout-2026-11-30T00-00-00-12345678.jsonl"), lines.join("\n") + "\n", "utf8");

    const adapter = new CodexAdapter({ sessionsDir: join(dir, "sessions") });
    const sessions = await adapter.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].state, "idle");
    assert.equal(sessions[0].model, "gpt-6.2-astra");
    assert.equal(sessions[0].messageCount, 2);

    const msgsDefault = await adapter.getTranscript("12345678-1234-4123-8123-123456789abc", 50, false);
    assert.equal(msgsDefault.length, 2);
    assert.equal(msgsDefault.some((m) => m.text.includes("HIDDEN SYSTEM")), false);

    const msgsWithSystem = await adapter.getTranscript("12345678-1234-4123-8123-123456789abc", 50, true);
    assert.equal(msgsWithSystem.length, 3);

    const quota = await adapter.getQuota();
    assert.equal(quota.plan, "plus");
    const w5h = quota.windows.find((w) => w.id === "primary");
    const w7d = quota.windows.find((w) => w.id === "secondary");
    assert.equal(w5h?.usedPercent, 15);
    assert.equal(w5h?.resetAt, new Date(resetSec * 1000).toISOString());
    assert.equal(w7d?.usedPercent, 45);
    assert.equal(w7d?.resetAt, new Date(weeklyResetSec * 1000).toISOString());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
