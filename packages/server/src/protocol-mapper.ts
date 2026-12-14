import type {
  ApprovalRequest, HudSettings, ProviderQuota, QuotaWindow, SessionSummary, UsageAnalytics,
} from "@my-agent-hud/shared";

interface QueryContext {
  sessions: SessionSummary[];
  quotas: ProviderQuota[];
  analytics: UsageAnalytics;
  revision: number;
}

interface SnapshotInput extends QueryContext {
  approvals: ApprovalRequest[];
  settings: HudSettings;
}

const providers = [
  { id: "codex", name: "Codex" },
  { id: "antigravity", name: "Antigravity" },
] as const;

function providerUsage({ sessions, analytics }: QueryContext) {
  return providers.map(({ id, name }) => ({
    id, name,
    sessionCount: sessions.filter(s => s.agent === id).length,
    tokens: id === "codex" ? analytics.codex24h : analytics.agy24h,
  }));
}

function sessionRow(s: SessionSummary) {
  const state: "waiting" | "running" | "idle" = s.state === "waiting_approval" ? "waiting" : s.state === "running" ? "running" : "idle";
  return {
    id: s.id, title: s.title, source: s.agent, model: s.model ?? "", modelName: s.model ?? null,
    vendorName: s.agent === "antigravity" ? "Antigravity" : "ChatGPT", cwd: s.cwd ?? null,
    updatedAt: s.updatedAt, lastMessageAt: s.lastTurnCompletedAt ?? s.updatedAt,
    state: state as "waiting" | "running" | "idle", tokens: s.tokenUsage?.total ?? 0, cost: null, contextPercent: null, logPath: null, parentId: null,
  };
}

function orderedWindows({ agent, windows }: ProviderQuota): QuotaWindow[] {
  if (agent === "antigravity") {
    const external = windows.filter(w => w.source === "external_snapshot");
    return external.length ? external : windows.filter(w => w.source === "local_ledger");
  }
  function rank(w: QuotaWindow) {
    if (w.source === "official_log" && w.id === "primary") return 0;
    if (w.source === "official_log" && w.id === "secondary") return 1;
    return 2;
  }
  return [...windows].sort((a, b) => rank(a) - rank(b));
}

export function buildProtocolSnapshot(input: SnapshotInput) {
  const { sessions, quotas, approvals, analytics, revision } = input;
  const now = new Date().toISOString();
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, usd: null, cny: null };
  let hasSessionUsage = false;
  for (const { tokenUsage } of sessions) {
    if (!tokenUsage) continue;
    hasSessionUsage = true;
    totals.input += tokenUsage.input;
    totals.output += tokenUsage.output;
    totals.cacheRead += tokenUsage.cached;
    totals.total += tokenUsage.total;
  }
  if (!hasSessionUsage) totals.total = analytics.total24h;

  return {
    schemaVersion: 1 as const, generatedAt: now, statisticsRevision: revision, sessionsRevision: revision,
    mode: "live" as const, language: "zh-Hans",
    connection: { status: "connected" as const, platform: process.platform, message: null },
    totals,
    quotas: quotas.flatMap(q => orderedWindows(q).map(w => ({
      id: q.agent + ":" + w.id, vendor: q.agent, name: w.label, shortLabel: w.shortLabel,
      windowDurationSeconds: w.windowMinutes * 60, usedPercent: w.usedPercent, resetAt: w.resetAt ?? null,
      status: (w.usedPercent ?? 0) >= 90 ? "critical" as const : (w.usedPercent ?? 0) >= 70 ? "warning" as const : "normal" as const,
      account: q.plan ? q.agent + " (" + q.plan + ")" : q.agent, observedAt: q.updatedAt,
      metrics: {
        burnRatePctPerHour: null, tokensPerHour: analytics.burnRatePerHour, replyRate: null,
        consumed: w.usedTokens == null ? null : { used: w.usedTokens, capacity: null, unit: "tokens" },
        cost: null, sampling: null, outlook: null, budget: null,
      },
    }))),
    sessions: sessions.map(sessionRow),
    timeline: analytics.buckets.map(b => ({ timestamp: b.start, input: b.total, output: 0, cache: 0, tokens: b.total })),
    providers: providerUsage(input).map(({ id, name, tokens, sessionCount }) => ({
      id, name, detected: true, enabled: true, notice: null, sessions: sessionCount,
      recent: { tokens, costs: {}, unpricedTokens: tokens },
      accountStatus: { status: "ready" as const, checkedAt: now, notice: null },
    })),
    accounts: providers.map(({ id, name }) => {
      const plan = quotas.find(q => q.agent === id)?.plan ?? null;
      return { id: id + "-local", provider: id, label: "Local", plan, checkedAt: now, stale: false, name, planLabel: plan, current: true };
    }),
    approvals: approvals.filter(a => a.status === "pending").map(a => ({
      id: a.id, title: a.toolName, source: a.agent, toolName: a.toolName, input: a.summary,
      sessionId: a.sessionId ?? null, createdAt: a.createdAt, allowsAlways: false, kind: "permission" as const, summary: a.summary,
    })),
    settings: {
      appearance: "dark", language: "system", clientHooks: false, launchAtLogin: false, animations: true,
      hudVisible: true, quotaDisplay: "consumed", liveStatus: true, answerInHud: true,
    } as const,
    capabilities: [], billing: [],
  };
}

// The local ledger supplies a combined count for each 15-minute bucket.
function tokenCounts(input: number) {
  return { cacheWrite: 0, input, reasoning: 0, output: 0, cacheRead: 0 };
}

function statistics(query: Record<string, unknown>, ctx: QueryContext, now: string) {
  const { analytics, sessions, revision } = ctx;
  const first = analytics.buckets[0]?.start ?? null;
  const coverage = {
    state: "complete" as const, partial: false, observedFrom: first, observedTo: now,
    pendingSources: 0, unattributedEvents: 0, unavailableProviders: [], notice: null,
  };
  const grid = <T>(cell: () => T) => Array.from({ length: 7 }, () => Array.from({ length: 24 }, cell));
  return {
    kind: "statistics" as const, dataRevision: revision, generatedAt: now, query,
    totals: { tokens: tokenCounts(analytics.total24h), selectedTokens: analytics.total24h, cost: null },
    buckets: analytics.buckets.map(b => ({
      timestamp: b.start, tokens: tokenCounts(b.total), selectedTokens: b.total, models: {},
    })),
    providers: providerUsage(ctx).map(({ id, name, sessionCount, tokens }) => ({
      id, name, tokens: tokenCounts(tokens), selectedTokens: tokens, cost: null, models: [], topSessions: [],
      series: analytics.buckets.map(b => b[id]), sessionCount,
    })),
    models: [], available: { providers: providers.map(p => ({ ...p })), models: [] },
    coverage, recent: [],
    heatmap: {
      from: first ?? now, to: now, tokens: grid(() => 0), intensity: grid(() => 0),
      models: grid(() => ({})), coverage: { ...coverage, observedFrom: null },
    },
    sessionCount: sessions.length,
  };
}

export function handleProtocolQuery(method: string, params: Record<string, unknown>, ctx: QueryContext) {
  const now = new Date().toISOString();
  const range = { generatedAt: now, from: ctx.analytics.buckets[0]?.start ?? now, to: now };
  switch (method) {
    case "statistics":
      return statistics(params, ctx, now);
    case "sessions": {
      const search = typeof params.search === "string" ? params.search.trim().toLowerCase() : "";
      const items = ctx.sessions.map(sessionRow).filter(s =>
        (params.source === undefined || params.source === s.source) &&
        (!Array.isArray(params.sources) || params.sources.includes(s.source)) &&
        (!search || [s.id, s.title, s.model, s.cwd].some(value => value?.toLowerCase().includes(search)))
      );
      return {
        kind: "sessions" as const, revision: ctx.revision, generatedAt: now, items, total: items.length,
        nextOffset: null, sources: providers.map(p => p.id), projects: [], days: [],
      };
    }
    case "quota_history":
      return { kind: "quota_history" as const, ...range, binSeconds: 900, windows: [] };
    case "plan_value":
      return { kind: "plan_value" as const, ...range, checked: now.slice(0, 10), accounts: [] };
    default:
      throw Object.assign(new Error("Unknown protocol method"), { statusCode: 400 });
  }
}
