import { useEffect, useRef, useState } from "react";
import { animate, motion, useMotionValue, useReducedMotion, useTransform } from "motion/react";
import { Check, X } from "lucide-react";
import type { ApprovalRequest } from "@my-agent-hud/shared";
import { useT } from "../i18n";
import { FluidSheet } from "./FluidSheet";

interface ApprovalCardProps {
  item: ApprovalRequest;
  timeoutMs?: number;
  onDecide: (item: ApprovalRequest, decision: "approve" | "deny") => Promise<void> | void;
}

export function ApprovalCard({ item, timeoutMs = 120_000, onDecide }: ApprovalCardProps) {
  const { t } = useT();
  const prefersReducedMotion = useReducedMotion();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const x = useMotionValue(0);
  const animRef = useRef<ReturnType<typeof animate> | null>(null);
  const [busy, setBusy] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [swipeHintState, setSwipeHintState] = useState<"none" | "allow" | "deny">("none");

  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    axis: "none" | "x" | "y";
    samples: Array<{ x: number; t: number }>;
  }>({ active: false, moved: false, startX: 0, startY: 0, axis: "none", samples: [] });

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const createdMs = Date.parse(item.createdAt) || now;
  const elapsedMs = Math.max(0, now - createdMs);
  const remainingSec = Math.max(0, Math.ceil((timeoutMs - elapsedMs) / 1000));
  const progressPct = Math.max(0, Math.min(100, ((timeoutMs - elapsedMs) / timeoutMs) * 100));

  const allowOpacity = useTransform(x, [12, 90], [0, 1]);
  const denyOpacity = useTransform(x, [-90, -12], [1, 0]);

  const triggerDecide = async (decision: "approve" | "deny") => {
    if (busy) return;
    setBusy(true);
    try {
      await onDecide(item, decision);
    } finally {
      setBusy(false);
    }
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (busy || prefersReducedMotion) return;
    // Ignore button clicks inside card
    if ((e.target as HTMLElement).closest("button")) return;
    animRef.current?.stop();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      axis: "none",
      samples: [{ x: e.clientX, t: performance.now() }],
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;

    if (d.axis === "none") {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      d.axis = Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
    }
    if (d.axis !== "x") return;

    d.moved = true;
    x.set(dx);
    const width = cardRef.current?.offsetWidth || 320;
    const threshold = width * 0.36;
    if (dx > threshold) setSwipeHintState("allow");
    else if (dx < -threshold) setSwipeHintState("deny");
    else setSwipeHintState("none");

    d.samples.push({ x: e.clientX, t: performance.now() });
    if (d.samples.length > 5) d.samples.shift();
  };

  const onPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active) return;
    d.active = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    if (!d.moved) {
      if (!(e.target as HTMLElement).closest("button")) {
        setDetailOpen(true);
      }
      return;
    }

    const samples = d.samples;
    let vx = 0;
    if (samples.length >= 2) {
      const first = samples[0];
      const last = samples[samples.length - 1];
      const dt = (last.t - first.t) / 1000;
      if (dt > 0.005) vx = (last.x - first.x) / dt;
    }

    const currentX = x.get();
    const width = cardRef.current?.offsetWidth || 320;
    const projectedX = currentX + ((vx / 1000) * 0.99) / (1 - 0.99);
    const threshold = width * 0.36;

    setSwipeHintState("none");

    if (projectedX > threshold) {
      animRef.current = animate(x, width, {
        type: "spring",
        bounce: 0,
        duration: 0.25,
        velocity: vx,
        onComplete: () => {
          void triggerDecide("approve");
        },
      });
    } else if (projectedX < -threshold) {
      animRef.current = animate(x, -width, {
        type: "spring",
        bounce: 0,
        duration: 0.25,
        velocity: vx,
        onComplete: () => {
          void triggerDecide("deny");
        },
      });
    } else {
      animRef.current = animate(x, 0, {
        type: "spring",
        bounce: 0.16,
        duration: 0.36,
        velocity: vx,
      });
    }
  };

  const formattedPayload =
    item.payload === undefined
      ? null
      : typeof item.payload === "string"
        ? item.payload
        : JSON.stringify(item.payload, null, 2);

  return (
    <>
      <div className="approval-swipe-wrap hud-stagger">
        <motion.div className="approval-underlay allow" style={{ opacity: allowOpacity }}>
          <Check size={16} />
          <span>{swipeHintState === "allow" ? t("approval.releaseToAllow") : t("approval.allow")}</span>
        </motion.div>
        <motion.div className="approval-underlay deny" style={{ opacity: denyOpacity }}>
          <span>{swipeHintState === "deny" ? t("approval.releaseToDeny") : t("approval.deny")}</span>
          <X size={16} />
        </motion.div>

        <motion.div
          ref={cardRef}
          className="approval-banner"
          style={{ x: prefersReducedMotion ? 0 : x }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
        >
          <div className="card-head">
            <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              <span className={`agent-tag ${item.agent}`}>{item.agent}</span>
              <strong className="mono" style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis" }}>
                {item.toolName}
              </strong>
            </div>
            <span className="pill warn mono">
              {remainingSec > 0 ? `${remainingSec}s` : t("approval.waiting")}
            </span>
          </div>

          <div
            style={{ fontSize: 12.5, color: "var(--text)", wordBreak: "break-word", lineHeight: 1.4 }}
            onClick={() => prefersReducedMotion && setDetailOpen(true)}
          >
            {item.summary}
          </div>

          <div className="approval-countdown-track">
            <div className="approval-countdown-fill" style={{ width: `${progressPct}%` }} />
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>{t("approval.swipeHint")}</span>
          </div>

          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn btn-ok"
              style={{ flex: 1 }}
              disabled={busy}
              onClick={() => void triggerDecide("approve")}
            >
              {t("approval.allow")}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              style={{ flex: 1 }}
              disabled={busy}
              onClick={() => void triggerDecide("deny")}
            >
              {t("approval.deny")}
            </button>
          </div>
        </motion.div>
      </div>

      <FluidSheet
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        title={t("approval.detailTitle")}
        subtitle={
          remainingSec > 0
            ? t("approval.remainingTime", { sec: remainingSec })
            : t("approval.expired")
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="approval-detail-row">
            <span className="field-label">{t("approval.agentLabel")}</span>
            <span className={`agent-tag ${item.agent}`}>{item.agent}</span>
          </div>
          <div className="approval-detail-row">
            <span className="field-label">{t("approval.toolLabel")}</span>
            <code className="mono" style={{ fontSize: 13 }}>{item.toolName}</code>
          </div>
          <div>
            <span className="field-label">{t("approval.summaryLabel")}</span>
            <div style={{ fontSize: 13.5, lineHeight: 1.5, color: "var(--text)" }}>{item.summary}</div>
          </div>
          {formattedPayload && (
            <div>
              <span className="field-label">{t("approval.payloadLabel")}</span>
              <pre className="msg-code-pre approval-payload-pre">{formattedPayload}</pre>
            </div>
          )}
          <div style={{ display: "flex", gap: 8, paddingTop: 4 }}>
            <button
              type="button"
              className="btn btn-ok"
              style={{ flex: 1, padding: "10px 12px" }}
              disabled={busy}
              onClick={() => {
                setDetailOpen(false);
                void triggerDecide("approve");
              }}
            >
              {t("approval.allow")}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              style={{ flex: 1, padding: "10px 12px" }}
              disabled={busy}
              onClick={() => {
                setDetailOpen(false);
                void triggerDecide("deny");
              }}
            >
              {t("approval.deny")}
            </button>
          </div>
        </div>
      </FluidSheet>
    </>
  );
}
