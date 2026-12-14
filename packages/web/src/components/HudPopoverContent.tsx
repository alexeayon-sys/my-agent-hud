import { useEffect, useMemo, useRef, useState } from "react";
import gsap from "gsap";
import { useGSAP } from "@gsap/react";
import { motion, useReducedMotion } from "motion/react";
import { HUDArtwork } from "@agent-hud/hud/HUDArtwork";
import {
  ArrowLeft,
  ChevronRight,
  ExternalLink,
  Plus,
  QrCode,
  Search,
  Send,
  Sparkles,
} from "lucide-react";
import type {
  AgentKind,
  ApprovalRequest,
  CommandOutputPayload,
  HudSettings,
  HudSnapshot,
  ProviderQuota,
  SessionSummary,
  TranscriptMessage,
} from "@my-agent-hud/shared";
import { api, createClientRequestId } from "../api";
import { useT, type AppLanguage } from "../i18n";
import { ActivitySparkline } from "./ActivitySparkline";
import { AgentRing } from "./AgentRing";
import { ApprovalCard } from "./ApprovalCard";
import { MarkdownLite } from "./MarkdownLite";

gsap.registerPlugin(useGSAP);

type FilterKey = "all" | "running" | "antigravity" | "codex";
export type HudSubView = "hud" | "settings";

const SEEN_STORAGE_KEY = "my_agent_hud_last_seen";

interface HudPopoverContentProps {
  snapshot: HudSnapshot | null;
  liveOutputs: CommandOutputPayload[];
  selectedSession: SessionSummary | null;
  onSelectSession: (session: SessionSummary | null) => void;
  subView: HudSubView;
  onSubViewChange: (view: HudSubView) => void;
  onOpenNewSession: () => void;
  onOpenPairing: () => void;
  onDecided?: () => void;
  onFocusChange?: (focused: boolean) => void;
  onToast?: (msg: string) => void;
  inlineChat?: boolean;
}

function readSeenMap(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(SEEN_STORAGE_KEY) || "{}");
  } catch {
    return {};
  }
}

function writeSeenMap(map: Record<string, string>) {
  try {
    localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function formatRelative(isoTime: string): string {
  const diff = Math.max(0, Math.floor((Date.now() - Date.parse(isoTime)) / 1000));
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

export function formatResetShort(resetAt?: string | null, soonLabel = "soon"): string {
  if (!resetAt) return "";
  const ms = Date.parse(resetAt) - Date.now();
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return soonLabel;
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ${mins % 60}m`;
  return `${Math.floor(hrs / 24)}d`;
}

function folderBase(cwd?: string): string {
  if (!cwd) return "";
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

export function InlineChatView({
  session,
  liveOutputs,
  onBack,
  onFocusChange,
  onToast,
  showBackButton = true,
}: {
  session: SessionSummary;
  liveOutputs: CommandOutputPayload[];
  onBack?: () => void;
  onFocusChange?: (focused: boolean) => void;
  onToast?: (msg: string) => void;
  showBackButton?: boolean;
}) {
  const { t } = useT();
  const paneRef = useRef<HTMLDivElement | null>(null);
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [showThinking, setShowThinking] = useState(false);
  const [text, setText] = useState("");
  const [model, setModel] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add("(prefers-reduced-motion: no-preference)", () => {
        gsap.from(paneRef.current, {
          x: 16,
          opacity: 0,
          duration: 0.22,
          ease: "power3.out",
          clearProps: "transform",
        });
      });
    },
    { scope: paneRef, dependencies: [session.agent, session.id] }
  );

  const loadMessages = async () => {
    try {
      const res = await api.getMessages(session.agent, session.id, 120, false);
      setMessages(res.messages);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("session.loadFailed"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setMessages([]);
    const run = async () => {
      try {
        const res = await api.getMessages(session.agent, session.id, 120, false);
        if (!cancelled) {
          setMessages(res.messages);
          setError(null);
        }
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : t("session.loadFailed"));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    const timer = window.setInterval(() => void run(), 3200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [session.agent, session.id]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, liveOutputs.length]);

  const pendingRequestRef = useRef<{
    text: string;
    model?: string;
    clientRequestId: string;
  } | null>(null);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedText = text.trim();
    const trimmedModel = model.trim() || undefined;
    if (!trimmedText || sending) return;
    const prev = pendingRequestRef.current;
    const clientRequestId =
      prev && prev.text === trimmedText && prev.model === trimmedModel
        ? prev.clientRequestId
        : createClientRequestId();
    pendingRequestRef.current = { text: trimmedText, model: trimmedModel, clientRequestId };
    setSending(true);
    setError(null);
    try {
      await api.sendMessage(session.agent, session.id, {
        text: trimmedText,
        model: trimmedModel,
        clientRequestId,
      });
      pendingRequestRef.current = null;
      setText("");
      onToast?.(t("session.promptDispatched"));
      setTimeout(() => void loadMessages(), 750);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("session.sendFailed"));
    } finally {
      setSending(false);
    }
  };

  const jumpToSession = async () => {
    try {
      const res = await api.focusSession(session.agent, session.id);
      if (!res.ok) {
        onToast?.(t("session.focusUnavailable"));
      } else {
        onToast?.(
          res.action === "opened_folder" ? t("session.openedFolder") : t("session.focusedApp")
        );
      }
    } catch {
      onToast?.(t("session.jumpDesktopOnly"));
    }
  };

  const sessionOutputs = liveOutputs.filter((o) => o.sessionId === session.id);

  return (
    <div ref={paneRef} className="chat-pane">
      <div className="chat-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          {showBackButton && onBack && (
            <button className="icon-btn" onClick={onBack} title={t("session.back")}>
              <ArrowLeft size={15} />
            </button>
          )}
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span className={`agent-tag ${session.agent}`}>{session.agent}</span>
              <span className={`status-dot ${session.state}`} />
              <span className="mono" style={{ fontSize: 10.5, color: "var(--text-dim)" }}>
                {session.state}
              </span>
              {session.activeTool && <span className="tool-pill">{session.activeTool}</span>}
            </div>
            <div
              style={{
                fontSize: 12.5,
                fontWeight: 600,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {session.title}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          <button
            className="icon-btn"
            onClick={() => void jumpToSession()}
            title={
              session.cwd
                ? `${t("session.jumpDesktop")} (${folderBase(session.cwd)})`
                : t("session.jumpDesktop")
            }
          >
            <ExternalLink size={14} />
          </button>
          <button
            className={`icon-btn ${showThinking ? "active" : ""}`}
            onClick={() => setShowThinking((v) => !v)}
            title={t("session.toggleThinking")}
          >
            <Sparkles size={14} />
          </button>
        </div>
      </div>

      <div className="transcript-list">
        {loading && <div style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("session.loading")}</div>}
        {!loading && messages.length === 0 && (
          <div style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("session.emptyMessages")}</div>
        )}

        {messages.map((m) => (
          <div key={m.id} className={`msg-bubble ${m.role}`}>
            <div className="meta-row" style={{ marginBottom: 4 }}>
              <strong style={{ color: "var(--text)" }}>{m.role.toUpperCase()}</strong>
              {m.model && <span>{m.model}</span>}
              <span>{new Date(m.timestamp).toLocaleTimeString()}</span>
              {m.tokens?.total ? <span>{m.tokens.total.toLocaleString()} tok</span> : null}
            </div>

            {showThinking && m.thinking && (
              <details open style={{ marginBottom: 6, color: "var(--text-dim)", fontSize: 11.5 }}>
                <summary style={{ cursor: "pointer" }}>{t("session.thinking")}</summary>
                <div style={{ marginTop: 4 }}>{m.thinking}</div>
              </details>
            )}

            {m.text && <MarkdownLite text={m.text} />}

            {m.toolCalls && m.toolCalls.length > 0 && (
              <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 3 }}>
                {m.toolCalls.map((tc, idx) => (
                  <details key={idx} style={{ fontSize: 11, color: "var(--text-dim)" }}>
                    <summary className="mono" style={{ cursor: "pointer" }}>
                      tool: {tc.name}
                    </summary>
                    {tc.summary && (
                      <pre style={{ margin: "3px 0 0", whiteSpace: "pre-wrap" }}>{tc.summary}</pre>
                    )}
                  </details>
                ))}
              </div>
            )}
          </div>
        ))}

        {sessionOutputs.length > 0 && (
          <div
            style={{
              borderRadius: 10,
              padding: 8,
              border: "1px solid rgba(56, 189, 248, 0.35)",
              background: "rgba(56, 189, 248, 0.05)",
            }}
          >
            <div className="mono" style={{ fontSize: 10.5, color: "var(--accent-agy)", marginBottom: 3 }}>
              {t("session.liveStream")}
            </div>
            <pre
              className="mono"
              style={{ margin: 0, fontSize: 11, whiteSpace: "pre-wrap", maxHeight: 130, overflowY: "auto" }}
            >
              {sessionOutputs.map((o) => o.chunk).join("")}
            </pre>
          </div>
        )}
        <div ref={endRef} />
      </div>

      <form className="composer" onSubmit={send}>
        {error && <div style={{ color: "var(--danger)", fontSize: 11.5 }}>{error}</div>}
        <div className="composer-row">
          <textarea
            className="textarea"
            rows={2}
            placeholder={t("session.replyPlaceholder", { agent: session.agent })}
            value={text}
            onFocus={() => onFocusChange?.(true)}
            onBlur={() => onFocusChange?.(false)}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send(e);
              }
            }}
          />
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <input
              className="input mono"
              style={{ width: 88, padding: "4px 6px", fontSize: 10.5 }}
              placeholder={t("session.modelPlaceholder")}
              value={model}
              onFocus={() => onFocusChange?.(true)}
              onBlur={() => onFocusChange?.(false)}
              onChange={(e) => setModel(e.target.value)}
            />
            <button type="submit" className="btn btn-primary" disabled={sending || !text.trim()}>
              <Send size={12} />
              <span>{sending ? t("session.sending") : t("session.send")}</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

export function HudPopoverContent({
  snapshot,
  liveOutputs,
  selectedSession,
  onSelectSession,
  subView,
  onSubViewChange,
  onOpenNewSession,
  onOpenPairing,
  onDecided,
  onFocusChange,
  onToast,
  inlineChat = true,
}: HudPopoverContentProps) {
  const { t, lang, setLanguage } = useT();
  const prefersReducedMotion = useReducedMotion();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [filter, setFilter] = useState<FilterKey>("all");
  const [search, setSearch] = useState("");
  const [seenMap, setSeenMap] = useState<Record<string, string>>(readSeenMap);
  const [settings, setSettings] = useState<HudSettings | null>(null);
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const filterOptions = useMemo<Array<{ key: FilterKey; label: string }>>(
    () => [
      { key: "all", label: t("filter.all") },
      { key: "running", label: t("filter.running") },
      { key: "antigravity", label: t("filter.antigravity") },
      { key: "codex", label: t("filter.codex") },
    ],
    [t]
  );

  useEffect(() => {
    if (subView === "settings" && !settings) {
      api.getSettings().then(setSettings).catch(() => {});
    }
  }, [subView, settings]);

  // '/' keyboard shortcut to focus search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || subView !== "hud" || (inlineChat && selectedSession)) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [subView, inlineChat, selectedSession]);

  useGSAP(
    () => {
      if (subView !== "hud" || (inlineChat && selectedSession)) return;
      const mm = gsap.matchMedia();
      mm.add("(prefers-reduced-motion: no-preference)", () => {
        gsap.from(".hud-stagger", {
          y: 7,
          opacity: 0,
          duration: 0.22,
          stagger: 0.025,
          ease: "power2.out",
          clearProps: "transform,opacity",
        });
      });
    },
    { scope: rootRef, dependencies: [subView, inlineChat, Boolean(selectedSession)] }
  );

  const pendingApprovals = useMemo(
    () => (snapshot?.approvals ?? []).filter((a) => a.status === "pending"),
    [snapshot]
  );

  const sessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = (snapshot?.sessions ?? []).filter((s) => {
      if (filter === "running" && s.state !== "running") return false;
      if (filter === "antigravity" && s.agent !== "antigravity") return false;
      if (filter === "codex" && s.agent !== "codex") return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        (s.cwd ?? "").toLowerCase().includes(q)
      );
    });
    const weight = (s: SessionSummary) =>
      s.state === "waiting_approval" ? 0 : s.state === "running" ? 1 : 2;
    return [...list].sort(
      (a, b) => weight(a) - weight(b) || b.updatedAt.localeCompare(a.updatedAt)
    );
  }, [snapshot, filter, search]);

  const openSession = (s: SessionSummary) => {
    const key = `${s.agent}:${s.id}`;
    const stamp = s.lastTurnCompletedAt || s.updatedAt;
    const next = { ...seenMap, [key]: stamp };
    setSeenMap(next);
    writeSeenMap(next);
    onSelectSession(s);
  };

  const jumpFromRow = async (e: React.MouseEvent, s: SessionSummary) => {
    e.stopPropagation();
    try {
      const res = await api.focusSession(s.agent, s.id);
      if (!res.ok) {
        onToast?.(t("session.focusUnavailable"));
      } else {
        onToast?.(
          res.action === "opened_folder" ? t("session.openedFolder") : t("session.focusedApp")
        );
      }
    } catch {
      onToast?.(t("session.jumpDesktopOnly"));
    }
  };

  const decide = async (item: ApprovalRequest, decision: "approve" | "deny") => {
    try {
      await api.decideApproval(item.id, { decision });
      onToast?.(decision === "approve" ? t("approval.allowedToast") : t("approval.deniedToast"));
      onDecided?.();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : t("approval.failedToast"));
      onDecided?.();
    }
  };

  const saveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settings || saving) return;
    setSaving(true);
    setSettingsMsg(null);
    try {
      const updated = await api.updateSettings(settings);
      setSettings(updated);
      setSettingsMsg(t("settings.saved"));
      onToast?.(t("settings.savedToast"));
    } catch (err) {
      setSettingsMsg(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const testNotifications = async () => {
    if (!settings) return;
    setSettingsMsg(t("settings.sendingTest"));
    try {
      const res = await api.testNotifications({ ...settings.notifications, enabled: true });
      const summary =
        res.results.length === 0
          ? t("settings.addChannelFirst")
          : res.results.map((r) => `${r.channel}: ${r.ok ? "OK" : r.error ?? "failed"}`).join(" | ");
      setSettingsMsg(summary);
      onToast?.(summary);
    } catch (err) {
      setSettingsMsg(err instanceof Error ? err.message : t("settings.testFailed"));
    }
  };

  const liveSelected = useMemo(() => {
    if (!selectedSession) return null;
    return (
      snapshot?.sessions.find(
        (s) => s.agent === selectedSession.agent && s.id === selectedSession.id
      ) ?? selectedSession
    );
  }, [snapshot?.sessions, selectedSession]);

  if (inlineChat && liveSelected) {
    return (
      <div ref={rootRef} className="hud-core">
        <InlineChatView
          key={`${liveSelected.agent}:${liveSelected.id}`}
          session={liveSelected}
          liveOutputs={liveOutputs}
          onBack={() => onSelectSession(null)}
          onFocusChange={onFocusChange}
          onToast={onToast}
          showBackButton
        />
      </div>
    );
  }

  if (subView === "settings") {
    return (
      <div ref={rootRef} className="hud-core">
        <div className="chat-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button className="icon-btn" onClick={() => onSubViewChange("hud")} title={t("session.back")}>
              <ArrowLeft size={15} />
            </button>
            <strong style={{ fontSize: 13 }}>{t("settings.title")}</strong>
          </div>
          <button className="btn btn-primary" onClick={onOpenPairing}>
            <QrCode size={13} />
            <span>{t("settings.qrPair")}</span>
          </button>
        </div>

        <div className="hud-scroll">
          <div className="form-grid" style={{ marginBottom: 12 }}>
            <div>
              <label className="field-label">{t("settings.language")}</label>
              <select
                className="select"
                value={lang}
                onChange={(e) => setLanguage(e.target.value as AppLanguage)}
              >
                <option value="zh-CN">{t("settings.langZh")}</option>
                <option value="en">{t("settings.langEn")}</option>
              </select>
            </div>
          </div>

          {settings ? (
            <form className="form-grid" onSubmit={saveSettings}>
              <label className="toggle-row">
                <span>{t("settings.enablePush")}</span>
                <input
                  type="checkbox"
                  checked={settings.notifications.enabled}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      notifications: { ...settings.notifications, enabled: e.target.checked },
                    })
                  }
                />
              </label>
              <label className="toggle-row">
                <span>{t("settings.notifyStop")}</span>
                <input
                  type="checkbox"
                  checked={settings.notifications.onStop}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      notifications: { ...settings.notifications, onStop: e.target.checked },
                    })
                  }
                />
              </label>
              <label className="toggle-row">
                <span>{t("settings.notifyApproval")}</span>
                <input
                  type="checkbox"
                  checked={settings.notifications.onApproval}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      notifications: { ...settings.notifications, onApproval: e.target.checked },
                    })
                  }
                />
              </label>

              <div>
                <label className="field-label">{t("settings.barkLabel")}</label>
                <input
                  className="input mono"
                  placeholder="https://api.day.app/YOUR_KEY"
                  value={settings.notifications.barkUrl ?? ""}
                  onFocus={() => onFocusChange?.(true)}
                  onBlur={() => onFocusChange?.(false)}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      notifications: { ...settings.notifications, barkUrl: e.target.value },
                    })
                  }
                />
              </div>

              <div>
                <label className="field-label">{t("settings.ntfyLabel")}</label>
                <input
                  className="input mono"
                  placeholder="https://ntfy.sh/my-agent-hud"
                  value={settings.notifications.ntfyUrl ?? ""}
                  onFocus={() => onFocusChange?.(true)}
                  onBlur={() => onFocusChange?.(false)}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      notifications: { ...settings.notifications, ntfyUrl: e.target.value },
                    })
                  }
                />
              </div>

              <div>
                <label className="field-label">{t("settings.webhookLabel")}</label>
                <input
                  className="input mono"
                  placeholder="https://..."
                  value={settings.notifications.webhookUrl ?? ""}
                  onFocus={() => onFocusChange?.(true)}
                  onBlur={() => onFocusChange?.(false)}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      notifications: { ...settings.notifications, webhookUrl: e.target.value },
                    })
                  }
                />
              </div>

              <div>
                <label className="field-label">{t("settings.externalQuotaLabel")}</label>
                <input
                  className="input mono"
                  placeholder="C:\Users\...\agy-quota.json"
                  value={settings.externalQuotaSnapshotPath ?? ""}
                  onFocus={() => onFocusChange?.(true)}
                  onBlur={() => onFocusChange?.(false)}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      externalQuotaSnapshotPath: e.target.value.trim() || null,
                    })
                  }
                />
              </div>

              {settingsMsg && (
                <div style={{ fontSize: 11.5, color: "var(--accent-agy)" }}>{settingsMsg}</div>
              )}

              <div style={{ display: "flex", gap: 8 }}>
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  {saving ? t("settings.saving") : t("settings.save")}
                </button>
                <button type="button" className="btn" onClick={() => void testNotifications()}>
                  {t("settings.testPush")}
                </button>
              </div>
            </form>
          ) : (
            <div style={{ fontSize: 12, color: "var(--text-dim)" }}>{t("settings.loading")}</div>
          )}
        </div>
      </div>
    );
  }

  const renderQuotaMini = (agent: AgentKind, q?: ProviderQuota) => {
    const primary = q?.windows.find((w) => w.shortLabel === "5h" && w.usedPercent !== null);
    const secondary = q?.windows.find((w) => w.shortLabel === "Weekly" && w.usedPercent !== null);
    const ledger5h = q?.windows.find((w) => w.source === "local_ledger" && w.shortLabel === "5h");
    const ledger7d = q?.windows.find((w) => w.source === "local_ledger" && w.shortLabel === "7d");
    const running = (snapshot?.sessions ?? []).some((s) => s.agent === agent && s.state === "running");
    const alert = pendingApprovals.some((a) => a.agent === agent);
    const pct = primary?.usedPercent ?? null;
    const wkPct = secondary?.usedPercent ?? null;
    const isSelected = filter === agent;

    const barClass = (p: number) => (p >= 90 ? "high" : p >= 70 ? "warn" : "");
    const agy5h = ledger5h?.usedTokens ?? 0;
    const agy7d = ledger7d?.usedTokens ?? 0;
    const agyRatio = agy7d > 0 ? Math.min(100, Math.max(8, (agy5h / agy7d) * 100)) : 0;

    return (
      <div
        key={agent}
        className={`quota-mini-card hud-stagger ${isSelected ? "selected" : ""}`}
        onClick={() => setFilter((cur) => (cur === agent ? "all" : agent))}
        title={t("quota.filterTip", { agent })}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
          <AgentRing agent={agent} percent={pct} running={running} alert={alert} size={32} />
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>
                {agent === "antigravity" ? "Antigravity" : "Codex"}
              </span>
              {q?.plan && (
                <span className="mono" style={{ fontSize: 9.5, color: "var(--text-muted)", textTransform: "uppercase" }}>
                  {q.plan}
                </span>
              )}
            </div>
            <div className="mono" style={{ fontSize: 12.5, fontWeight: 700, color: "var(--text)", marginTop: 1 }}>
              {pct !== null ? `${Math.round(pct)}%` : `${(agy5h / 1e6).toFixed(1)}M`}
              <span style={{ fontSize: 10, fontWeight: 400, color: "var(--text-muted)", marginLeft: 5 }}>
                {wkPct !== null ? `${t("quota.weekly")} ${Math.round(wkPct)}%` : t("quota.tok5h")}
              </span>
            </div>
          </div>
        </div>

        {pct !== null ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <div>
              <div className="meta-row" style={{ justifyContent: "space-between", marginBottom: 2 }}>
                <span>{t("quota.h5")}</span>
                <span>
                  {primary?.resetAt
                    ? t("quota.resetIn", { time: formatResetShort(primary.resetAt, t("quota.soon")) })
                    : `${Math.round(pct)}%`}
                </span>
              </div>
              <div className="progress-track">
                <div className={`progress-fill ${barClass(pct)}`} style={{ width: `${pct}%` }} />
              </div>
            </div>
            {wkPct !== null && (
              <div>
                <div className="meta-row" style={{ justifyContent: "space-between", marginBottom: 2 }}>
                  <span>{t("quota.weekly")}</span>
                  <span>
                    {secondary?.resetAt
                      ? t("quota.resetIn", { time: formatResetShort(secondary.resetAt, t("quota.soon")) })
                      : `${Math.round(wkPct)}%`}
                  </span>
                </div>
                <div className="progress-track">
                  <div className={`progress-fill ${barClass(wkPct)}`} style={{ width: `${wkPct}%` }} />
                </div>
              </div>
            )}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div className="meta-row" style={{ justifyContent: "space-between" }}>
              <span>{t("quota.h5d7")}</span>
              <span>{(agy7d / 1e6).toFixed(1)}M</span>
            </div>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${agyRatio}%` }} />
            </div>
          </div>
        )}
      </div>
    );
  };

  const activeFilterIdx = Math.max(
    0,
    filterOptions.findIndex((f) => f.key === filter)
  );

  return (
    <div ref={rootRef} className="hud-core">
      <div className="hud-scroll">
        {pendingApprovals.map((a) => (
          <ApprovalCard
            key={a.id}
            item={a}
            timeoutMs={settings?.approvalTimeoutMs}
            onDecide={decide}
          />
        ))}

        <div className="quota-strip">
          {renderQuotaMini("codex", snapshot?.quotas.find((q) => q.agent === "codex"))}
          {renderQuotaMini("antigravity", snapshot?.quotas.find((q) => q.agent === "antigravity"))}
        </div>

        <ActivitySparkline analytics={snapshot?.analytics} />

        <div className="hud-stagger" style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <div style={{ position: "relative", flex: 1 }}>
            <Search
              size={13}
              style={{
                position: "absolute",
                left: 9,
                top: "50%",
                transform: "translateY(-50%)",
                color: "var(--text-muted)",
                pointerEvents: "none",
              }}
            />
            <input
              ref={searchInputRef}
              className="input"
              placeholder={t("filter.searchPlaceholder")}
              value={search}
              onFocus={() => onFocusChange?.(true)}
              onBlur={() => onFocusChange?.(false)}
              onChange={(e) => setSearch(e.target.value)}
              style={{ paddingLeft: 28, paddingTop: 6, paddingBottom: 6, fontSize: 12 }}
            />
          </div>
          <button className="btn btn-primary" onClick={onOpenNewSession}>
            <Plus size={13} />
            <span>{t("app.new")}</span>
          </button>
        </div>

        <div className="seg-control hud-stagger">
          <motion.div
            className="seg-thumb"
            animate={{ x: `${activeFilterIdx * 100}%` }}
            transition={
              prefersReducedMotion
                ? { duration: 0 }
                : { type: "spring", bounce: 0, duration: 0.32 }
            }
          />
          {filterOptions.map((opt) => (
            <button
              key={opt.key}
              type="button"
              className={`seg-btn ${filter === opt.key ? "active" : ""}`}
              onClick={() => setFilter(opt.key)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="session-list">
          {sessions.slice(0, 40).map((s) => {
            const active = selectedSession?.id === s.id && selectedSession?.agent === s.agent;
            const folder = folderBase(s.cwd);
            const seenAt = seenMap[`${s.agent}:${s.id}`];
            const hasUnread =
              s.state !== "running" &&
              Boolean(s.lastTurnCompletedAt) &&
              (!seenAt || s.lastTurnCompletedAt! > seenAt);

            return (
              <div
                key={`${s.agent}:${s.id}`}
                className={`session-item hud-stagger ${active ? "active" : ""}`}
                onClick={() => openSession(s)}
              >
                <div className={`session-orb ${s.agent}`}>
                  <HUDArtwork source={s.agent === "antigravity" ? "antigravity" : "codex"} size={18} />
                  <span className={`status-dot ${s.state} session-orb-dot`} />
                </div>

                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                    {hasUnread && <span className="unread-dot" title={t("session.newReply")} />}
                    <div className="session-row-title">{s.title || s.id}</div>
                    {s.activeTool && <span className="tool-pill">{s.activeTool}</span>}
                  </div>
                  <div className="session-row-sub">
                    {folder ? `${folder} · ` : ""}
                    {s.lastMessagePreview || s.model || s.id}
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
                  <button
                    className="icon-btn jump-btn"
                    onClick={(e) => void jumpFromRow(e, s)}
                    title={s.cwd ? `${t("session.jumpDesktop")} (${folder})` : t("session.jumpDesktop")}
                  >
                    <ExternalLink size={12} />
                  </button>
                  <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                    {formatRelative(s.updatedAt)}
                  </span>
                  <ChevronRight size={14} className="session-item-chevron" />
                </div>
              </div>
            );
          })}

          {sessions.length === 0 && (
            <div style={{ textAlign: "center", color: "var(--text-muted)", fontSize: 12, padding: 20 }}>
              {t("session.noMatching")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
