import { useState } from "react";
import { Check, Laptop, Monitor, Server, Wifi, Cloud } from "lucide-react";
import type { RelayConnectionMode, RelayDeviceInfo } from "@my-agent-hud/shared";
import {
  getConnectionConfig,
  setConnectionConfig,
  type ConnectionPreference,
} from "../api";
import { useT } from "../i18n";
import { FluidSheet } from "./FluidSheet";

interface DeviceSwitcherSheetProps {
  open: boolean;
  onClose: () => void;
  devices: RelayDeviceInfo[];
  activeDeviceId: string | null;
  routeMode: RelayConnectionMode;
  onSelectDevice: (device: RelayDeviceInfo | null) => void;
  onConnectionSaved: () => void;
}

function PlatformIcon({ platform }: { platform: RelayDeviceInfo["platform"] }) {
  if (platform === "darwin") return <Laptop size={16} />;
  if (platform === "linux") return <Server size={16} />;
  return <Monitor size={16} />;
}

export function DeviceSwitcherSheet({
  open,
  onClose,
  devices,
  activeDeviceId,
  routeMode,
  onSelectDevice,
  onConnectionSaved,
}: DeviceSwitcherSheetProps) {
  const { t } = useT();
  const initial = getConnectionConfig();
  const [preference, setPreference] = useState<ConnectionPreference>(initial.preference);
  const [relayUrl, setRelayUrl] = useState(initial.relayUrl);
  const [lanUrl, setLanUrl] = useState(initial.lanUrl);

  const applyConnection = (e: React.FormEvent) => {
    e.preventDefault();
    setConnectionConfig({
      preference,
      relayUrl: relayUrl.trim(),
      lanUrl: lanUrl.trim(),
    });
    onConnectionSaved();
    onClose();
  };

  return (
    <FluidSheet
      open={open}
      onClose={onClose}
      title={t("device.sheetTitle")}
      subtitle={t("device.sheetSub")}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="device-list">
          {devices.length === 0 ? (
            <div className="device-empty">
              <div style={{ fontWeight: 600, color: "var(--text)" }}>{t("device.localHost")}</div>
              <div style={{ fontSize: 12, color: "var(--text-dim)" }}>{t("device.noDevices")}</div>
            </div>
          ) : (
            devices.map((d) => {
              const isSelected = d.deviceId === activeDeviceId;
              const isOnline = d.status === "online";
              return (
                <button
                  key={d.deviceId}
                  type="button"
                  className={`device-row ${isSelected ? "selected" : ""}`}
                  onClick={() => {
                    onSelectDevice(d);
                    onClose();
                  }}
                >
                  <div className="device-icon-wrap">
                    <PlatformIcon platform={d.platform} />
                    <span className={`status-dot ${isOnline ? "online" : "offline"} device-dot`} />
                  </div>

                  <div style={{ flex: 1, minWidth: 0, textAlign: "left" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span className="device-name">{d.deviceName}</span>
                      {isSelected && (
                        <span className={`route-badge ${routeMode}`}>
                          {routeMode === "lan_direct" ? <Wifi size={10} /> : <Cloud size={10} />}
                          <span>
                            {routeMode === "lan_direct"
                              ? t("device.lanDirect")
                              : t("device.cloudRelay")}
                          </span>
                        </span>
                      )}
                    </div>
                    <div className="device-meta mono">
                      <span>{d.platform}</span>
                      <span>·</span>
                      <span>{isOnline ? t("device.online") : t("device.offline")}</span>
                      {d.pendingApprovalCount ? (
                        <>
                          <span>·</span>
                          <span style={{ color: "var(--warn)" }}>
                            {t("device.pendingCount", { count: d.pendingApprovalCount })}
                          </span>
                        </>
                      ) : null}
                    </div>
                  </div>

                  {isSelected && <Check size={16} style={{ color: "var(--accent-agy)", flexShrink: 0 }} />}
                </button>
              );
            })
          )}
        </div>

        <form className="device-conn-form" onSubmit={applyConnection}>
          <div>
            <label className="field-label">{t("device.connectionMode")}</label>
            <select
              className="select"
              value={preference}
              onChange={(e) => setPreference(e.target.value as ConnectionPreference)}
            >
              <option value="auto">{t("device.modeAuto")}</option>
              <option value="cloud_relay">{t("device.modeRelay")}</option>
              <option value="lan_direct">{t("device.modeLan")}</option>
            </select>
          </div>

          <div>
            <label className="field-label">{t("device.relayUrlLabel")}</label>
            <input
              className="input mono"
              placeholder={t("device.relayUrlPlaceholder")}
              value={relayUrl}
              onChange={(e) => setRelayUrl(e.target.value)}
            />
          </div>

          <div>
            <label className="field-label">{t("device.lanUrlLabel")}</label>
            <input
              className="input mono"
              placeholder={t("device.lanUrlPlaceholder")}
              value={lanUrl}
              onChange={(e) => setLanUrl(e.target.value)}
            />
          </div>

          <button type="submit" className="btn btn-primary" style={{ width: "100%" }}>
            {t("device.saveConnection")}
          </button>
        </form>
      </div>
    </FluidSheet>
  );
}
