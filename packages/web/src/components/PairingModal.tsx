import { useEffect, useState } from "react";
import QRCode from "qrcode";
import type { ServerNetworkInfo } from "@my-agent-hud/shared";
import { api } from "../api";
import { useT } from "../i18n";

interface Props {
  onClose: () => void;
}

export function PairingModal({ onClose }: Props) {
  const { t } = useT();
  const [info, setInfo] = useState<{ token: string; urls: ServerNetworkInfo } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedUrl, setSelectedUrl] = useState<string>("");
  const [qrSvg, setQrSvg] = useState<string>("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    api
      .getPairing()
      .then((res) => {
        setInfo(res);
        const preferred = res.urls.tailscaleUrls[0] || res.urls.lanUrls[0] || res.urls.localUrl;
        setSelectedUrl(preferred);
      })
      .catch((e) => setError(e instanceof Error ? e.message : t("pairing.loadFailed")));
  }, []);

  useEffect(() => {
    if (!selectedUrl) return;
    QRCode.toString(selectedUrl, {
      type: "svg",
      margin: 1,
      width: 200,
      color: { dark: "#0f172a", light: "#ffffff" },
    })
      .then(setQrSvg)
      .catch(() => setQrSvg(""));
  }, [selectedUrl]);

  const allUrls = info ? [...info.urls.tailscaleUrls, ...info.urls.lanUrls] : [];

  const copyUrl = async () => {
    if (!selectedUrl) return;
    await navigator.clipboard.writeText(selectedUrl).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="card-head">
          <strong style={{ fontSize: 15 }}>{t("pairing.title")}</strong>
          <button className="btn" onClick={onClose}>
            {t("pairing.close")}
          </button>
        </div>

        {error && (
          <div style={{ color: "#fda4af", fontSize: 13 }}>
            {error}
          </div>
        )}

        {info && (
          <>
            {allUrls.length > 0 && (
              <div>
                <span className="field-label">{t("pairing.selectUrl")}</span>
                <select
                  className="select mono"
                  value={selectedUrl}
                  onChange={(e) => setSelectedUrl(e.target.value)}
                >
                  {info.urls.tailscaleUrls.map((u) => (
                    <option key={u} value={u}>
                      [Tailscale] {u.replace(/\?token=.*/, "")}
                    </option>
                  ))}
                  {info.urls.lanUrls.map((u) => (
                    <option key={u} value={u}>
                      [LAN] {u.replace(/\?token=.*/, "")}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {qrSvg && (
              <div
                style={{
                  background: "#ffffff",
                  padding: 12,
                  borderRadius: 12,
                  alignSelf: "center",
                  display: "flex",
                }}
                dangerouslySetInnerHTML={{ __html: qrSvg }}
              />
            )}

            <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.5 }}>
              {t("pairing.desc")}
            </div>

            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn btn-primary" style={{ flex: 1 }} onClick={copyUrl}>
                {copied ? t("pairing.copied") : t("pairing.copyUrl")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
