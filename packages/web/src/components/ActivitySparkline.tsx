import { useMemo, useRef, useState } from "react";
import type { UsageAnalytics } from "@my-agent-hud/shared";
import { useT } from "../i18n";

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function formatSlotTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function ActivitySparkline({ analytics }: { analytics?: UsageAnalytics }) {
  const { t } = useT();
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const barsRef = useRef<HTMLDivElement | null>(null);
  const scrubbingRef = useRef(false);

  // Aggregate 96x15m buckets into 48x30m stacked bars for clean visual spacing
  const bars = useMemo(() => {
    const raw = analytics?.buckets ?? [];
    if (raw.length === 0) return [];
    const grouped: Array<{ start: string; agy: number; codex: number; total: number }> = [];
    for (let i = 0; i < raw.length; i += 2) {
      const a = raw[i];
      const b = raw[i + 1];
      const agy = a.antigravity + (b?.antigravity ?? 0);
      const codex = a.codex + (b?.codex ?? 0);
      grouped.push({ start: a.start, agy, codex, total: agy + codex });
    }
    return grouped;
  }, [analytics]);

  const maxTotal = useMemo(() => Math.max(1, ...bars.map((b) => b.total)), [bars]);

  if (!analytics || bars.length === 0) return null;

  const activeBar = hoveredIdx !== null ? bars[hoveredIdx] : null;

  const pickIndexFromPointer = (clientX: number) => {
    const el = barsRef.current;
    if (!el || bars.length === 0) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(0.9999, (clientX - rect.left) / Math.max(1, rect.width)));
    const idx = Math.floor(ratio * bars.length);
    setHoveredIdx(idx);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    scrubbingRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    pickIndexFromPointer(e.clientX);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current && e.pointerType !== "mouse") return;
    pickIndexFromPointer(e.clientX);
  };

  const onPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setHoveredIdx(null);
  };

  return (
    <div className="spark-card hud-stagger">
      <div className="card-head" style={{ marginBottom: 6 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-dim)" }}>
            {t("sparkline.title")}
          </span>
          <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
            {formatCompactTokens(analytics.total24h)} {t("sparkline.tok")}
          </span>
        </div>

        <span className="mono" style={{ fontSize: 10.5, color: "var(--accent-agy)" }}>
          {activeBar
            ? `${formatSlotTime(activeBar.start)} · ${formatCompactTokens(activeBar.total)} (${t("sparkline.agy")} ${formatCompactTokens(activeBar.agy)} / ${t("sparkline.codex")} ${formatCompactTokens(activeBar.codex)})`
            : `${formatCompactTokens(analytics.burnRatePerHour)}${t("sparkline.perHour")}`}
        </span>
      </div>

      <div
        ref={barsRef}
        className="spark-bars"
        style={{ touchAction: "none" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onPointerLeave={() => {
          if (!scrubbingRef.current) setHoveredIdx(null);
        }}
        title={t("sparkline.hint")}
      >
        {bars.map((b, idx) => {
          const totalH = b.total > 0 ? Math.max(8, Math.round((b.total / maxTotal) * 100)) : 4;
          const codexShare = b.total > 0 ? Math.round((b.codex / b.total) * 100) : 0;
          const agyShare = b.total > 0 ? 100 - codexShare : 0;
          const isHovered = hoveredIdx === idx;
          return (
            <div key={b.start} className={`spark-col ${isHovered ? "is-hovered" : ""}`}>
              <div className="spark-stack" style={{ height: `${totalH}%` }}>
                {b.total === 0 ? (
                  <div className="spark-empty" />
                ) : (
                  <>
                    {agyShare > 0 && <div className="spark-agy" style={{ height: `${agyShare}%` }} />}
                    {codexShare > 0 && <div className="spark-codex" style={{ height: `${codexShare}%` }} />}
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
