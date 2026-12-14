import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { FormatProvider } from "@agent-hud/ui/format-context";
import { ChevronDown, Cloud, Plus, QrCode, Settings, Wifi } from "lucide-react";
import type {
  CommandOutputPayload,
  HudSnapshot,
  RelayConnectionMode,
  RelayDeviceInfo,
  RelayWsEvent,
  SessionSummary,
} from "@my-agent-hud/shared";
import {
  absorbTokenFromUrl,
  api,
  connectHudWs,
  getConnectionConfig,
  getResolvedRouteSync,
  getStoredToken,
  resolveActiveRoute,
  setConnectionConfig,
  setStoredToken,
  UnauthorizedError,
} from "./api";
import { DeviceSwitcherSheet } from "./components/DeviceSwitcherSheet";
import { HudPopoverContent, InlineChatView, type HudSubView } from "./components/HudPopoverContent";
import { NewSessionModal } from "./components/NewSessionModal";
import { OfficialHudStage } from "./components/OfficialHudStage";
import { PairingModal } from "./components/PairingModal";
import { useT } from "./i18n";

export function App() {
  const isPillRoute =
    window.location.pathname === "/hud-pill" || window.location.hash === "#/hud-pill";

  if (isPillRoute) {
    return <OfficialHudStage />;
  }

  return (
    <Suspense fallback={null}>
      <FormatProvider setting="system" quotaDisplay="consumed">
        <CompanionDashboard />
      </FormatProvider>
    </Suspense>
  );
}

function CompanionDashboard() {
  const { t } = useT();
  const [snapshot, setSnapshot] = useState<HudSnapshot | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [tokenInput, setTokenInput] = useState(getStoredToken());
  const [authError, setAuthError] = useState<string | null>(null);

  const [devices, setDevices] = useState<RelayDeviceInfo[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState<string | null>(
    () => getConnectionConfig().activeDeviceId
  );
  const [routeMode, setRouteMode] = useState<RelayConnectionMode>(
    () => getResolvedRouteSync().mode
  );
  const [connVersion, setConnVersion] = useState(0);
  const [showDeviceSheet, setShowDeviceSheet] = useState(false);

  const [selectedSession, setSelectedSession] = useState<SessionSummary | null>(null);
  const [subView, setSubView] = useState<HudSubView>("hud");
  const [showPairing, setShowPairing] = useState(false);
  const [showNewSession, setShowNewSession] = useState(false);
  const [liveOutputs, setLiveOutputs] = useState<CommandOutputPayload[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [isNarrow, setIsNarrow] = useState(() => window.innerWidth <= 900);

  useEffect(() => {
    const onResize = () => setIsNarrow(window.innerWidth <= 900);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (showDeviceSheet) setShowDeviceSheet(false);
      else if (showPairing) setShowPairing(false);
      else if (showNewSession) setShowNewSession(false);
      else if (selectedSession) setSelectedSession(null);
      else if (subView === "settings") setSubView("hud");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showDeviceSheet, showPairing, showNewSession, selectedSession, subView]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 2200);
  }, []);

  const loadSnapshot = useCallback(async () => {
    try {
      const data = await api.getSnapshot();
      setSnapshot(data);
      setNeedsAuth(false);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setNeedsAuth(true);
      }
    }
  }, []);

  useEffect(() => {
    absorbTokenFromUrl();
    let cancelled = false;
    let disconnectWs: (() => void) | undefined;

    const bootstrap = async () => {
      let devList: RelayDeviceInfo[] = [];
      try {
        devList = await api.getDevices();
      } catch (err) {
        if (err instanceof UnauthorizedError) {
          if (!cancelled) setNeedsAuth(true);
          return;
        }
      }
      if (cancelled) return;
      setDevices(devList);

      let chosenId = getConnectionConfig().activeDeviceId;
      if (devList.length > 0 && (!chosenId || !devList.some((d) => d.deviceId === chosenId))) {
        const preferred = devList.find((d) => d.status === "online") ?? devList[0];
        chosenId = preferred.deviceId;
        setConnectionConfig({ activeDeviceId: chosenId });
        setActiveDeviceId(chosenId);
      }

      const activeDev = devList.find((d) => d.deviceId === chosenId) ?? null;
      const resolved = await resolveActiveRoute(activeDev);
      if (cancelled) return;
      setRouteMode(resolved.mode);

      await loadSnapshot();
      if (cancelled) return;

      disconnectWs = connectHudWs(
        (evt: RelayWsEvent) => {
          if (evt.type === "device_status") {
            setDevices((prev) => {
              const idx = prev.findIndex((d) => d.deviceId === evt.data.deviceId);
              if (idx === -1) return [...prev, evt.data];
              const next = [...prev];
              next[idx] = evt.data;
              return next;
            });
            return;
          }
          if (evt.deviceId && chosenId && evt.deviceId !== chosenId) return;

          if (evt.type === "snapshot") {
            setSnapshot(evt.data);
            setNeedsAuth(false);
          } else if (evt.type === "session_update") {
            setSnapshot((prev) => (prev ? { ...prev, sessions: evt.data.sessions } : prev));
          } else if (evt.type === "quota_update") {
            setSnapshot((prev) => (prev ? { ...prev, quotas: evt.data.quotas } : prev));
            api
              .getAnalytics()
              .then((analytics) => {
                setSnapshot((prev) => (prev ? { ...prev, analytics } : prev));
              })
              .catch(() => {});
          } else if (evt.type === "approval_created" || evt.type === "approval_resolved") {
            void loadSnapshot();
          } else if (evt.type === "command_output") {
            setLiveOutputs((prev) => [...prev.slice(-120), evt.data]);
          }
        },
        setWsConnected,
        resolved
      );
    };

    void bootstrap();
    return () => {
      cancelled = true;
      disconnectWs?.();
    };
  }, [loadSnapshot, activeDeviceId, connVersion]);

  const submitPairingToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    try {
      await api.pairWithToken(tokenInput.trim());
      setConnVersion((v) => v + 1);
      await loadSnapshot();
    } catch {
      setStoredToken("");
      setAuthError(t("app.pairInvalid"));
    }
  };

  const handleSelectDevice = (device: RelayDeviceInfo | null) => {
    const nextId = device?.deviceId ?? null;
    setConnectionConfig({ activeDeviceId: nextId });
    setActiveDeviceId(nextId);
    setSelectedSession(null);
    setLiveOutputs([]);
    if (device) {
      showToast(t("device.switchedTo", { name: device.deviceName }));
    }
  };

  const activeDevice = useMemo(
    () => devices.find((d) => d.deviceId === activeDeviceId) ?? null,
    [devices, activeDeviceId]
  );

  const pendingCount = useMemo(
    () => (snapshot?.approvals ?? []).filter((a) => a.status === "pending").length,
    [snapshot]
  );

  const codex5h = snapshot?.quotas
    .find((q) => q.agent === "codex")
    ?.windows.find((w) => w.shortLabel === "5h" && w.usedPercent !== null);

  if (needsAuth) {
    return (
      <div className="app-shell" style={{ justifyContent: "center", alignItems: "center", padding: 16 }}>
        <form className="modal-card" onSubmit={submitPairingToken}>
          <strong style={{ fontSize: 16 }}>{t("app.pairTitle")}</strong>
          <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>{t("app.pairDesc")}</div>
          <input
            className="input mono"
            type="password"
            placeholder={t("app.pairPlaceholder")}
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            required
          />
          {authError && <div style={{ color: "var(--danger)", fontSize: 12 }}>{authError}</div>}
          <button type="submit" className="btn btn-primary">
            {t("app.pairSubmit")}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span className={`status-dot ${wsConnected ? "online" : "offline"}`} />
          <strong style={{ fontSize: 14.5, letterSpacing: "-0.02em", whiteSpace: "nowrap" }}>
            {t("app.title")}
          </strong>
          <button
            type="button"
            className="device-capsule"
            onClick={() => setShowDeviceSheet(true)}
            title={t("device.sheetTitle")}
          >
            {routeMode === "lan_direct" ? <Wifi size={11} /> : <Cloud size={11} />}
            <span className="device-capsule-name">
              {activeDevice ? activeDevice.deviceName : t("device.localHost")}
            </span>
            <ChevronDown size={12} />
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
          <span className="mono hide-on-mobile" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
            {wsConnected ? t("app.live") : t("app.reconnecting")}
          </span>
          {codex5h && (
            <span className="pill mono">
              CDX 5h: <strong>{Math.round(codex5h.usedPercent ?? 0)}%</strong>
            </span>
          )}
          {pendingCount > 0 && (
            <span className="pill warn mono">
              {t("app.approvalsBadge", { count: pendingCount })}
            </span>
          )}
          <button
            className={`btn hide-on-mobile ${subView === "settings" ? "btn-primary" : ""}`}
            onClick={() => setSubView((v) => (v === "settings" ? "hud" : "settings"))}
          >
            <Settings size={13} />
            <span>{subView === "settings" ? t("app.hud") : t("app.settings")}</span>
          </button>
          <button className="btn btn-primary hide-on-mobile" onClick={() => setShowPairing(true)}>
            <QrCode size={13} />
            <span>{t("app.pairPhone")}</span>
          </button>
        </div>
      </header>

      <div className="desktop-split">
        <div className="glass-panel">
          <HudPopoverContent
            snapshot={snapshot}
            liveOutputs={liveOutputs}
            selectedSession={selectedSession}
            onSelectSession={setSelectedSession}
            subView={subView}
            onSubViewChange={setSubView}
            onOpenNewSession={() => setShowNewSession(true)}
            onOpenPairing={() => setShowPairing(true)}
            onDecided={() => void loadSnapshot()}
            onToast={showToast}
            inlineChat={isNarrow}
          />
        </div>

        <div className="glass-panel hide-on-mobile">
          {selectedSession ? (
            <InlineChatView
              key={`${selectedSession.agent}:${selectedSession.id}`}
              session={
                snapshot?.sessions.find(
                  (s) => s.agent === selectedSession.agent && s.id === selectedSession.id
                ) ?? selectedSession
              }
              liveOutputs={liveOutputs}
              onToast={showToast}
              showBackButton={false}
            />
          ) : (
            <div
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                color: "var(--text-muted)",
                padding: 24,
                textAlign: "center",
              }}
            >
              <strong style={{ color: "var(--text-dim)", fontSize: 14 }}>
                {t("app.emptyDesktopHint")}
              </strong>
              <span style={{ fontSize: 12.5 }}>{t("app.emptyDesktopSub")}</span>
            </div>
          )}
        </div>
      </div>

      <nav className="mobile-bottom-nav">
        <button
          className={`mobile-nav-btn ${subView === "hud" && !selectedSession ? "active" : ""}`}
          onClick={() => {
            setSelectedSession(null);
            setSubView("hud");
          }}
        >
          {t("app.hud")}
        </button>
        <button className="mobile-nav-btn" onClick={() => setShowNewSession(true)}>
          <Plus size={13} />
          <span>{t("app.new")}</span>
        </button>
        <button
          className={`mobile-nav-btn ${subView === "settings" ? "active" : ""}`}
          onClick={() => {
            setSelectedSession(null);
            setSubView("settings");
          }}
        >
          <Settings size={13} />
          <span>{t("app.settings")}</span>
        </button>
      </nav>

      <DeviceSwitcherSheet
        open={showDeviceSheet}
        onClose={() => setShowDeviceSheet(false)}
        devices={devices}
        activeDeviceId={activeDeviceId}
        routeMode={routeMode}
        onSelectDevice={handleSelectDevice}
        onConnectionSaved={() => setConnVersion((v) => v + 1)}
      />

      {showPairing && <PairingModal onClose={() => setShowPairing(false)} />}
      {showNewSession && (
        <NewSessionModal
          onClose={() => setShowNewSession(false)}
          onStarted={() => void loadSnapshot()}
        />
      )}
      {toast && <div className="hud-toast">{toast}</div>}
    </div>
  );
}
