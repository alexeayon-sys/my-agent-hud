import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Snapshot } from "@agent-hud/protocol";
import { FormatProvider } from "@agent-hud/ui/format-context";
import {
  HUDScene,
  defaultHUDConfig,
  type HUDConfig,
  type HUDDecision,
  type HUDDragStartArgs,
  type HUDNativePointer,
} from "@agent-hud/hud/HUDScene";
import { PanelServicesProvider, type PanelServices } from "@agent-hud/hud/PanelContext";
import { ArrowUpRight, QrCode, X } from "lucide-react";
import type { AgentKind, HudSettings, SessionSummary, WsEvent } from "@my-agent-hud/shared";
import { api, connectHudWs } from "../api";
import { InlineChatView } from "./HudPopoverContent";
import { PairingModal } from "./PairingModal";

interface HudDesktopBridge {
  getHudConfig?: () => Promise<Partial<HUDConfig>>;
  saveHudConfig?: (patch: Partial<HUDConfig>) => Promise<Partial<HUDConfig>>;
  setInteractive?: (interactive: boolean, focusable?: boolean) => void;
  moveBy?: (dx: number, dy: number) => void;
  snapToEdge?: () => void;
  openDashboard?: () => void;
  onHudConfigChange?: (cb: (cfg: Partial<HUDConfig>) => void) => () => void;
  onNativePointer?: (cb: (ptr: HUDNativePointer) => void) => () => void;
}

function getBridge(): HudDesktopBridge | undefined {
  return (window as unknown as { hudDesktop?: HudDesktopBridge }).hudDesktop;
}

export function OfficialHudStage() {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const lastIpcRef = useRef<{ interactive: boolean; focusable: boolean } | null>(null);
  const draggingRef = useRef(false);

  const [protocolSnap, setProtocolSnap] = useState<Snapshot | null>(null);
  const [configPatch, setConfigPatch] = useState<Partial<HUDConfig>>({
    mode: "notch",
    simpleStyle: "segments",
    simpleSize: 28,
    showsNumbers: true,
    glowEnabled: true,
    glowStyle: "blur",
    glowEffect: "breathe",
    appearance: "dark",
    solidTransparency: 0.08,
    panelWidth: 540,
  });
  const [nativePointer, setNativePointer] = useState<HUDNativePointer | undefined>(undefined);
  const [dragEndSeq, setDragEndSeq] = useState(0);

  const [showPairing, setShowPairing] = useState(false);
  const [showConfig, setShowConfig] = useState(false);
  const [chatSession, setChatSession] = useState<SessionSummary | null>(null);
  const [settings, setSettings] = useState<HudSettings | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    document.documentElement.classList.add("hud-pill-mode");
    document.body.classList.add("hud-pill-mode");
    return () => {
      document.documentElement.classList.remove("hud-pill-mode");
      document.body.classList.remove("hud-pill-mode");
    };
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 2200);
  }, []);

  const refreshProtocol = useCallback(() => {
    api
      .getProtocolSnapshot()
      .then((snap) => setProtocolSnap(snap as unknown as Snapshot))
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshProtocol();
    const disconnect = connectHudWs(
      (evt: WsEvent) => {
        if (
          evt.type === "snapshot" ||
          evt.type === "session_update" ||
          evt.type === "quota_update" ||
          evt.type === "approval_created" ||
          evt.type === "approval_resolved"
        ) {
          refreshProtocol();
        }
      },
      () => {}
    );
    return disconnect;
  }, [refreshProtocol]);

  useEffect(() => {
    const bridge = getBridge();
    bridge?.getHudConfig?.().then((cfg) => {
      if (cfg && typeof cfg === "object") {
        setConfigPatch((prev) => ({ ...prev, ...cfg }));
      }
    }).catch(() => {});
    return bridge?.onHudConfigChange?.((cfg) => {
      if (cfg && typeof cfg === "object") {
        setConfigPatch((prev) => ({ ...prev, ...cfg }));
      }
    });
  }, []);

  const updateHitTest = useCallback(
    (clientX: number, clientY: number) => {
      const bridge = getBridge();
      if (!bridge?.setInteractive) return;

      const push = (interactive: boolean, focusable: boolean) => {
        const prev = lastIpcRef.current;
        if (prev && prev.interactive === interactive && prev.focusable === focusable) return;
        lastIpcRef.current = { interactive, focusable };
        bridge.setInteractive?.(interactive, focusable);
      };

      if (draggingRef.current) {
        push(true, false);
        return;
      }
      if (showPairing || showConfig || chatSession) {
        push(true, true);
        return;
      }

      const stack = document.elementsFromPoint(clientX, clientY);
      const hitInteractive = stack.some((el) => {
        if (
          el === document.documentElement ||
          el === document.body ||
          el.id === "root" ||
          el.classList.contains("hud-stage-backdrop") ||
          el.classList.contains("hud-scene")
        ) {
          return false;
        }
        return window.getComputedStyle(el).pointerEvents !== "none";
      });
      push(hitInteractive, false);
    },
    [showPairing, showConfig, chatSession]
  );

  useEffect(() => {
    const bridge = getBridge();
    const unsubPtr = bridge?.onNativePointer?.((ptr) => {
      setNativePointer(ptr);
      if (ptr.inside && ptr.point) {
        updateHitTest(ptr.point.x, ptr.point.y);
      } else if (!draggingRef.current && !showPairing && !showConfig && !chatSession) {
        const prev = lastIpcRef.current;
        if (!prev || prev.interactive || prev.focusable) {
          lastIpcRef.current = { interactive: false, focusable: false };
          bridge.setInteractive?.(false, false);
        }
      }
    });

    const onMouseMove = (e: MouseEvent) => {
      updateHitTest(e.clientX, e.clientY);
    };
    window.addEventListener("mousemove", onMouseMove);
    return () => {
      unsubPtr?.();
      window.removeEventListener("mousemove", onMouseMove);
    };
  }, [updateHitTest, showPairing, showConfig, chatSession]);

  const handleDragStart = useCallback((_args: HUDDragStartArgs) => {
    const bridge = getBridge();
    if (!bridge?.moveBy) return;
    draggingRef.current = true;
    let lastX: number | null = null;
    let lastY: number | null = null;

    const onMove = (ev: PointerEvent) => {
      if (lastX !== null && lastY !== null) {
        const dx = Math.round(ev.screenX - lastX);
        const dy = Math.round(ev.screenY - lastY);
        if (dx !== 0 || dy !== 0) {
          bridge.moveBy?.(dx, dy);
          lastX += dx;
          lastY += dy;
        }
      } else {
        lastX = ev.screenX;
        lastY = ev.screenY;
      }
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      draggingRef.current = false;
      bridge.snapToEdge?.();
      setDragEndSeq((n) => n + 1);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, []);

  const handleRequestDecision = useCallback(
    async (id: string, decision: HUDDecision) => {
      const mapped = decision.kind === "deny" ? "deny" : "approve";
      try {
        await api.decideApproval(id, { decision: mapped });
        showToast(mapped === "approve" ? "Allowed" : "Denied");
      } finally {
        refreshProtocol();
      }
    },
    [refreshProtocol, showToast]
  );

  const openInlineConfig = useCallback(() => {
    api.getSettings().then(setSettings).catch(() => {});
    setShowConfig(true);
  }, []);

  const saveHudAppearance = (patch: Partial<HUDConfig>) => {
    setConfigPatch((prev) => ({ ...prev, ...patch }));
    void getBridge()?.saveHudConfig?.(patch);
  };

  const panelServices = useMemo<PanelServices>(
    () => ({
      query: (method, params) => api.queryProtocol(method, params),
      openSession: async (session) => {
        try {
          const res = await api.focusSession(session.source as AgentKind, session.id);
          if (res.ok) {
            showToast(res.action === "opened_folder" ? "Opened folder" : "Focused app");
            return true;
          }
        } catch {
          // fallback false
        }
        return false;
      },
      selectSession: (session) => {
        setChatSession({
          id: session.id,
          agent: session.source as AgentKind,
          title: session.title,
          cwd: session.cwd ?? undefined,
          model: session.model,
          state: session.state === "waiting" ? "waiting_approval" : session.state === "running" ? "running" : "idle",
          updatedAt: session.updatedAt,
          messageCount: 0,
        });
      },
      refresh: async () => {
        refreshProtocol();
      },
      footerActions: [
        {
          id: "pair-phone",
          title: "Pair Phone",
          icon: <QrCode size={14} />,
          run: async () => setShowPairing(true),
        },
        {
          id: "open-dashboard",
          title: "Dashboard",
          icon: <ArrowUpRight size={14} />,
          run: async () => getBridge()?.openDashboard?.(),
        },
      ],
    }),
    [refreshProtocol, showToast]
  );

  const hudConfig = useMemo<HUDConfig>(
    () => ({
      ...defaultHUDConfig,
      ...configPatch,
      panelWidth: 540,
      hasNotch: false,
      notchWidth: 200,
      notchHeight: 24,
    }),
    [configPatch]
  );

  const saveNotifications = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settings) return;
    try {
      const updated = await api.updateSettings(settings);
      setSettings(updated);
      showToast("Settings saved");
    } catch {
      showToast("Save failed");
    }
  };

  return (
    <div ref={stageRef} className="hud-stage-backdrop">
      {protocolSnap && (
        <Suspense fallback={null}>
          <FormatProvider
            setting={protocolSnap.settings.language ?? "system"}
            quotaDisplay={protocolSnap.settings.quotaDisplay ?? "consumed"}
          >
            <PanelServicesProvider value={panelServices}>
              <HUDScene
                snapshot={protocolSnap}
                config={hudConfig}
                nativePointer={nativePointer}
                underPointer={nativePointer ? nativePointer.inside : true}
                textFocused={Boolean(chatSession || showConfig || showPairing)}
                onDragStart={handleDragStart}
                dragEndSequence={dragEndSeq}
                onConfigure={openInlineConfig}
                onStats={() => getBridge()?.openDashboard?.()}
                onRequestDecision={handleRequestDecision}
                height={660}
              />
            </PanelServicesProvider>
          </FormatProvider>
        </Suspense>
      )}

      {chatSession && (
        <div className="hud-inline-drawer">
          <InlineChatView
            key={`${chatSession.agent}:${chatSession.id}`}
            session={chatSession}
            liveOutputs={[]}
            onBack={() => setChatSession(null)}
            onToast={showToast}
            showBackButton
          />
        </div>
      )}

      {showConfig && (
        <div className="modal-backdrop" onClick={() => setShowConfig(false)}>
          <div className="modal-card" style={{ maxHeight: "90vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div className="card-head">
              <strong style={{ fontSize: 14 }}>HUD Appearance & Push</strong>
              <button className="icon-btn" onClick={() => setShowConfig(false)}>
                <X size={15} />
              </button>
            </div>

            <div className="form-grid">
              <div>
                <label className="field-label">HUD Mode</label>
                <div style={{ display: "flex", gap: 6 }}>
                  {(["notch", "simple"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`btn ${configPatch.mode === m ? "btn-primary" : ""}`}
                      style={{ flex: 1 }}
                      onClick={() => saveHudAppearance({ mode: m })}
                    >
                      {m === "notch" ? "Notch (LiuHai)" : "Simple Dock"}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="field-label">Simple Style</label>
                <select
                  className="select"
                  value={configPatch.simpleStyle ?? "segments"}
                  onChange={(e) =>
                    saveHudAppearance({ simpleStyle: e.target.value as HUDConfig["simpleStyle"] })
                  }
                >
                  <option value="segments">Segments</option>
                  <option value="rings">Rings</option>
                  <option value="bars">Bars</option>
                  <option value="numbers">Numbers</option>
                </select>
              </div>

              <label className="toggle-row">
                <span>Rim Glow (GPU/CPU)</span>
                <input
                  type="checkbox"
                  checked={Boolean(configPatch.glowEnabled)}
                  onChange={(e) => saveHudAppearance({ glowEnabled: e.target.checked })}
                />
              </label>

              {settings && (
                <form className="form-grid" onSubmit={saveNotifications}>
                  <label className="toggle-row">
                    <span>Enable Push (Bark/ntfy)</span>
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
                  <input
                    className="input mono"
                    placeholder="Bark URL (https://api.day.app/...)"
                    value={settings.notifications.barkUrl ?? ""}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        notifications: { ...settings.notifications, barkUrl: e.target.value },
                      })
                    }
                  />
                  <input
                    className="input mono"
                    placeholder="ntfy URL (https://ntfy.sh/...)"
                    value={settings.notifications.ntfyUrl ?? ""}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        notifications: { ...settings.notifications, ntfyUrl: e.target.value },
                      })
                    }
                  />
                  <button type="submit" className="btn btn-primary">
                    Save Push Settings
                  </button>
                </form>
              )}
            </div>
          </div>
        </div>
      )}

      {showPairing && <PairingModal onClose={() => setShowPairing(false)} />}
      {toast && <div className="hud-toast">{toast}</div>}
    </div>
  );
}
