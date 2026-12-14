import { useCallback, useEffect, useRef, useState } from "react";
import gsap from "gsap";
import { useGSAP } from "@gsap/react";
import {
  ArrowUpRight,
  Layers,
  Pin,
  PinOff,
  QrCode,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type { CommandOutputPayload, HudSnapshot, SessionSummary, WsEvent } from "@my-agent-hud/shared";
import { api, connectHudWs } from "../api";
import { AgentRing } from "./AgentRing";
import { HudPopoverContent, type HudSubView } from "./HudPopoverContent";
import { NewSessionModal } from "./NewSessionModal";
import { PairingModal } from "./PairingModal";

gsap.registerPlugin(useGSAP);

type HudMode = "simple" | "notch" | "capsule";
const MODE_ORDER: HudMode[] = ["simple", "notch", "capsule"];
const CHIME_STORAGE_KEY = "my_agent_hud_chime";

interface HudDesktopBridge {
  getMode?: () => Promise<HudMode>;
  setMode?: (mode: HudMode) => Promise<HudMode>;
  setInteractive?: (interactive: boolean, focusable?: boolean) => void;
  moveBy?: (dx: number, dy: number) => void;
  snapToEdge?: () => void;
  openDashboard?: () => void;
  copyPairingUrl?: () => Promise<boolean>;
  onModeChange?: (cb: (mode: HudMode) => void) => () => void;
}

function getBridge(): HudDesktopBridge | undefined {
  return (window as unknown as { hudDesktop?: HudDesktopBridge }).hudDesktop;
}

function playGentleChime(kind: "approval" | "done") {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const notes = kind === "approval" ? [659.25, 880] : [587.33, 783.99];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const t = ctx.currentTime + i * 0.09;
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.exponentialRampToValueAtTime(0.045, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.2);
    });
    setTimeout(() => void ctx.close().catch(() => {}), 500);
  } catch {
    // ignore audio block
  }
}

const COLLAPSED_GEOMETRY: Record<
  HudMode,
  { width: number; height: number; borderTopLeftRadius: number; borderTopRightRadius: number; borderBottomLeftRadius: number; borderBottomRightRadius: number }
> = {
  simple: { width: 92, height: 46, borderTopLeftRadius: 23, borderTopRightRadius: 23, borderBottomLeftRadius: 23, borderBottomRightRadius: 23 },
  notch: { width: 228, height: 36, borderTopLeftRadius: 0, borderTopRightRadius: 0, borderBottomLeftRadius: 18, borderBottomRightRadius: 18 },
  capsule: { width: 240, height: 42, borderTopLeftRadius: 21, borderTopRightRadius: 21, borderBottomLeftRadius: 21, borderBottomRightRadius: 21 },
};

const EXPANDED_GEOMETRY = {
  width: 432,
  height: 604,
  borderTopLeftRadius: 22,
  borderTopRightRadius: 22,
  borderBottomLeftRadius: 22,
  borderBottomRightRadius: 22,
};

export function HudPill() {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const [snapshot, setSnapshot] = useState<HudSnapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [liveOutputs, setLiveOutputs] = useState<CommandOutputPayload[]>([]);

  const [mode, setMode] = useState<HudMode>("simple");
  const [expanded, setExpanded] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [chimeEnabled, setChimeEnabled] = useState(() => localStorage.getItem(CHIME_STORAGE_KEY) !== "off");

  const [selectedSession, setSelectedSession] = useState<SessionSummary | null>(null);
  const [subView, setSubView] = useState<HudSubView>("hud");
  const [showPairing, setShowPairing] = useState(false);
  const [showNewSession, setShowNewSession] = useState(false);

  const hoverTimerRef = useRef<number | null>(null);
  const collapseTimerRef = useRef<number | null>(null);
  const draggingRef = useRef(false);
  const lastIpcRef = useRef<{ interactive: boolean; focusable: boolean } | null>(null);
  const hasMountedRef = useRef(false);
  const prevRunningIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    document.documentElement.classList.add("hud-pill-mode");
    document.body.classList.add("hud-pill-mode");
    return () => {
      document.documentElement.classList.remove("hud-pill-mode");
      document.body.classList.remove("hud-pill-mode");
    };
  }, []);

  useEffect(() => {
    const bridge = getBridge();
    bridge?.getMode?.().then((m) => {
      if (m === "simple" || m === "notch" || m === "capsule") setMode(m);
    }).catch(() => {});
    return bridge?.onModeChange?.((nextMode) => {
      if (nextMode === "simple" || nextMode === "notch" || nextMode === "capsule") setMode(nextMode);
    });
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 2200);
  }, []);

  const toggleChime = () => {
    const next = !chimeEnabled;
    setChimeEnabled(next);
    localStorage.setItem(CHIME_STORAGE_KEY, next ? "on" : "off");
    showToast(next ? "Sound chime on" : "Sound muted");
  };

  const refreshSnapshot = useCallback(() => {
    api.getSnapshot().then(setSnapshot).catch(() => {});
  }, []);

  useEffect(() => {
    refreshSnapshot();
    return connectHudWs(
      (evt: WsEvent) => {
        if (evt.type === "snapshot") {
          setSnapshot(evt.data);
          prevRunningIdsRef.current = new Set(
            evt.data.sessions.filter((s) => s.state === "running").map((s) => `${s.agent}:${s.id}`)
          );
        } else if (evt.type === "session_update") {
          const nextRunning = new Set(
            evt.data.sessions.filter((s) => s.state === "running").map((s) => `${s.agent}:${s.id}`)
          );
          if (chimeEnabled) {
            for (const prevId of prevRunningIdsRef.current) {
              if (!nextRunning.has(prevId)) {
                playGentleChime("done");
                break;
              }
            }
          }
          prevRunningIdsRef.current = nextRunning;
          setSnapshot((prev) => (prev ? { ...prev, sessions: evt.data.sessions } : prev));
        } else if (evt.type === "quota_update") {
          setSnapshot((prev) => (prev ? { ...prev, quotas: evt.data.quotas } : prev));
          api.getAnalytics().then((analytics) => {
            setSnapshot((prev) => (prev ? { ...prev, analytics } : prev));
          }).catch(() => {});
        } else if (evt.type === "approval_created") {
          if (chimeEnabled) playGentleChime("approval");
          refreshSnapshot();
        } else if (evt.type === "approval_resolved") {
          refreshSnapshot();
        } else if (evt.type === "command_output") {
          setLiveOutputs((prev) => [...prev.slice(-120), evt.data]);
        }
      },
      setConnected
    );
  }, [refreshSnapshot, chimeEnabled]);

  // Hit-testing for transparent Electron stage click-through
  useEffect(() => {
    const bridge = getBridge();
    if (!bridge?.setInteractive) return;

    const pushInteractive = (interactive: boolean, focusable: boolean) => {
      const prev = lastIpcRef.current;
      if (prev && prev.interactive === interactive && prev.focusable === focusable) return;
      lastIpcRef.current = { interactive, focusable };
      bridge.setInteractive?.(interactive, focusable);
    };

    const onMouseMove = (e: MouseEvent) => {
      if (draggingRef.current) {
        pushInteractive(true, false);
        return;
      }
      if (showPairing || showNewSession) {
        pushInteractive(true, true);
        return;
      }
      const shell = shellRef.current;
      if (!shell) return;
      const r = shell.getBoundingClientRect();
      const pad = 6;
      const inside =
        e.clientX >= r.left - pad &&
        e.clientX <= r.right + pad &&
        e.clientY >= r.top - pad &&
        e.clientY <= r.bottom + pad;
      pushInteractive(inside, inside && expanded);
    };

    if (showPairing || showNewSession) {
      pushInteractive(true, true);
    }

    window.addEventListener("mousemove", onMouseMove);
    return () => window.removeEventListener("mousemove", onMouseMove);
  }, [expanded, showPairing, showNewSession]);

  // GSAP Dynamic Island Spring Morph
  useGSAP(
    () => {
      const shell = shellRef.current;
      if (!shell) return;
      const target = expanded
        ? {
            ...EXPANDED_GEOMETRY,
            ...(mode === "notch" ? { borderTopLeftRadius: 0, borderTopRightRadius: 0 } : {}),
          }
        : COLLAPSED_GEOMETRY[mode];

      if (!hasMountedRef.current) {
        hasMountedRef.current = true;
        gsap.set(shell, target);
        return;
      }

      const mm = gsap.matchMedia();
      mm.add("(prefers-reduced-motion: no-preference)", () => {
        gsap.to(shell, {
          ...target,
          duration: expanded ? 0.38 : 0.24,
          ease: expanded ? "back.out(1.08)" : "power3.inOut",
          overwrite: "auto",
        });
        if (expanded && bodyRef.current) {
          gsap.fromTo(
            bodyRef.current,
            { opacity: 0, y: -4 },
            { opacity: 1, y: 0, duration: 0.22, delay: 0.08, ease: "power2.out" }
          );
        }
      });

      mm.add("(prefers-reduced-motion: reduce)", () => {
        gsap.set(shell, target);
      });
    },
    { scope: stageRef, dependencies: [expanded, mode] }
  );

  const clearTimers = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  }, []);

  const expandNow = useCallback(
    (pinOnOpen = false) => {
      clearTimers();
      if (pinOnOpen) setPinned(true);
      setExpanded(true);
      getBridge()?.setInteractive?.(true, true);
    },
    [clearTimers]
  );

  const collapseNow = useCallback(() => {
    clearTimers();
    setPinned(false);
    setInputFocused(false);
    setExpanded(false);
    getBridge()?.setInteractive?.(true, false);
  }, [clearTimers]);

  // Esc keyboard handler for back / collapse
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (showPairing) {
        setShowPairing(false);
      } else if (showNewSession) {
        setShowNewSession(false);
      } else if (selectedSession) {
        setSelectedSession(null);
      } else if (subView === "settings") {
        setSubView("hud");
      } else if (expanded) {
        collapseNow();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showPairing, showNewSession, selectedSession, subView, expanded, collapseNow]);

  const scheduleCollapse = useCallback(() => {
    clearTimers();
    if (pinned || inputFocused || selectedSession || showPairing || showNewSession) return;
    collapseTimerRef.current = window.setTimeout(() => {
      setExpanded(false);
    }, 360);
  }, [clearTimers, pinned, inputFocused, selectedSession, showPairing, showNewSession]);

  const cycleMode = () => {
    const idx = MODE_ORDER.indexOf(mode);
    const next = MODE_ORDER[(idx + 1) % MODE_ORDER.length];
    setMode(next);
    void getBridge()?.setMode?.(next);
    showToast(`Mode: ${next}`);
  };

  const handlePillPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || expanded) return;
    const bridge = getBridge();
    const startX = e.screenX;
    const startY = e.screenY;
    let lastX = startX;
    let lastY = startY;
    let moved = false;

    const onMove = (ev: PointerEvent) => {
      const totalDist = Math.hypot(ev.screenX - startX, ev.screenY - startY);
      if (!moved && totalDist > 4) {
        moved = true;
        draggingRef.current = true;
        clearTimers();
      }
      if (moved) {
        const dx = ev.screenX - lastX;
        const dy = ev.screenY - lastY;
        lastX = ev.screenX;
        lastY = ev.screenY;
        bridge?.moveBy?.(dx, dy);
      }
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (moved) {
        draggingRef.current = false;
        bridge?.snapToEdge?.();
      } else {
        expandNow(true);
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const agyRunning =
    snapshot?.sessions.filter((s) => s.agent === "antigravity" && s.state === "running").length ?? 0;
  const codexRunning =
    snapshot?.sessions.filter((s) => s.agent === "codex" && s.state === "running").length ?? 0;
  const pendingCount = snapshot?.approvals.filter((a) => a.status === "pending").length ?? 0;
  const agyAlert = snapshot?.approvals.some((a) => a.status === "pending" && a.agent === "antigravity") ?? false;
  const codexAlert = snapshot?.approvals.some((a) => a.status === "pending" && a.agent === "codex") ?? false;

  const codex5h = snapshot?.quotas
    .find((q) => q.agent === "codex")
    ?.windows.find((w) => w.shortLabel === "5h" && w.usedPercent !== null);
  const codexPct = codex5h?.usedPercent ?? null;

  return (
    <div ref={stageRef} className={`island-stage ${mode === "notch" ? "is-notch" : ""}`}>
      <div
        ref={shellRef}
        className={`island-shell ${expanded ? "is-expanded" : "is-collapsed"}`}
        onPointerDown={handlePillPointerDown}
        onMouseEnter={() => {
          if (draggingRef.current) return;
          clearTimers();
          if (!expanded) {
            hoverTimerRef.current = window.setTimeout(() => expandNow(false), 140);
          }
        }}
        onMouseLeave={() => {
          if (!expanded) {
            if (hoverTimerRef.current !== null) {
              window.clearTimeout(hoverTimerRef.current);
              hoverTimerRef.current = null;
            }
          } else {
            scheduleCollapse();
          }
        }}
      >
        {!expanded ? (
          <div
            className="island-collapsed-row"
            style={{
              justifyContent: mode === "simple" ? "center" : "space-between",
              padding: mode === "simple" ? "0 8px" : "0 11px",
            }}
            title="Hover to expand · Click to pin · Drag to reposition"
          >
            <div style={{ display: "flex", alignItems: "center", gap: mode === "simple" ? 8 : 6 }}>
              <AgentRing
                agent="antigravity"
                percent={agyRunning > 0 ? null : 100}
                running={agyRunning > 0}
                alert={agyAlert}
                offline={!connected}
                size={mode === "notch" ? 24 : mode === "simple" ? 32 : 28}
              />
              <AgentRing
                agent="codex"
                percent={codexPct}
                running={codexRunning > 0}
                alert={codexAlert}
                offline={!connected}
                size={mode === "notch" ? 24 : mode === "simple" ? 32 : 28}
              />
            </div>

            {mode === "simple" && pendingCount > 0 && (
              <span
                className="pill warn mono"
                style={{ position: "absolute", right: 4, top: 3, padding: "0 4px", fontSize: 9.5 }}
              >
                {pendingCount}
              </span>
            )}

            {mode !== "simple" && (
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <span className="mono" style={{ fontSize: 10.5, color: "var(--text-dim)" }}>
                  {agyRunning + codexRunning > 0 ? `${agyRunning + codexRunning} active` : "idle"}
                </span>
                {codexPct !== null && (
                  <span
                    className="mono"
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: codexPct >= 90 ? "var(--danger)" : codexPct >= 70 ? "var(--warn)" : "var(--text)",
                    }}
                  >
                    {Math.round(codexPct)}%
                  </span>
                )}
                {pendingCount > 0 && (
                  <span className="pill warn mono" style={{ padding: "1px 6px" }}>
                    !{pendingCount}
                  </span>
                )}
              </div>
            )}
          </div>
        ) : (
          <div ref={bodyRef} className="island-expanded-body">
            <div className="popover-topbar">
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <span className={`status-dot ${connected ? "online" : "offline"}`} />
                <strong style={{ fontSize: 12.5, letterSpacing: "-0.01em" }}>Agent HUD</strong>
                <span className="mono" style={{ fontSize: 10, color: "var(--text-muted)", textTransform: "uppercase" }}>
                  {mode}
                </span>
                {pendingCount > 0 && (
                  <span className="pill warn mono" style={{ padding: "1px 6px" }}>
                    !{pendingCount}
                  </span>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 1 }}>
                <button
                  className="icon-btn"
                  onClick={cycleMode}
                  title={`Mode: ${mode} (click to cycle Simple / Notch / Capsule)`}
                >
                  <Layers size={14} />
                </button>
                <button
                  className={`icon-btn ${chimeEnabled ? "active" : ""}`}
                  onClick={toggleChime}
                  title={chimeEnabled ? "Sound chime enabled" : "Sound muted"}
                >
                  {chimeEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
                </button>
                <button
                  className={`icon-btn ${subView === "settings" ? "active" : ""}`}
                  onClick={() => {
                    setSelectedSession(null);
                    setSubView((v) => (v === "settings" ? "hud" : "settings"));
                  }}
                  title="Notifications & Remote"
                >
                  <SlidersHorizontal size={14} />
                </button>
                <button
                  className="icon-btn"
                  onClick={() => setShowPairing(true)}
                  title="Pair Phone (QR)"
                >
                  <QrCode size={14} />
                </button>
                <button
                  className={`icon-btn ${pinned ? "active" : ""}`}
                  onClick={() => setPinned((p) => !p)}
                  title={pinned ? "Unpin" : "Pin open"}
                >
                  {pinned ? <Pin size={14} /> : <PinOff size={14} />}
                </button>
                <button
                  className="icon-btn"
                  onClick={() => getBridge()?.openDashboard?.()}
                  title="Open Full Window"
                >
                  <ArrowUpRight size={14} />
                </button>
                <button className="icon-btn" onClick={collapseNow} title="Collapse (Esc)">
                  <X size={14} />
                </button>
              </div>
            </div>

            <HudPopoverContent
              snapshot={snapshot}
              liveOutputs={liveOutputs}
              selectedSession={selectedSession}
              onSelectSession={setSelectedSession}
              subView={subView}
              onSubViewChange={setSubView}
              onOpenNewSession={() => setShowNewSession(true)}
              onOpenPairing={() => setShowPairing(true)}
              onDecided={refreshSnapshot}
              onFocusChange={setInputFocused}
              onToast={showToast}
              inlineChat
            />
          </div>
        )}
      </div>

      {showPairing && <PairingModal onClose={() => setShowPairing(false)} />}
      {showNewSession && (
        <NewSessionModal
          onClose={() => setShowNewSession(false)}
          onStarted={() => refreshSnapshot()}
        />
      )}
      {toast && <div className="hud-toast">{toast}</div>}
    </div>
  );
}
