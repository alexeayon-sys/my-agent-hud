import { useEffect, useRef, type ReactNode } from "react";
import { animate, motion, useMotionValue, useReducedMotion } from "motion/react";

interface FluidSheetProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  children: ReactNode;
  maxHeightVh?: number;
}

function projectMomentum(velocityPxPerSec: number, decelerationRate = 0.99): number {
  return ((velocityPxPerSec / 1000) * decelerationRate) / (1 - decelerationRate);
}

function rubberband(overshoot: number, dimension: number, constant = 0.55): number {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

export function FluidSheet({
  open,
  onClose,
  title,
  subtitle,
  children,
  maxHeightVh = 82,
}: FluidSheetProps) {
  const prefersReducedMotion = useReducedMotion();
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const y = useMotionValue(open ? 0 : 600);
  const animRef = useRef<ReturnType<typeof animate> | null>(null);
  const dragRef = useRef<{
    active: boolean;
    startY: number;
    startSheetY: number;
    samples: Array<{ y: number; t: number }>;
  }>({ active: false, startY: 0, startSheetY: 0, samples: [] });

  useEffect(() => {
    if (!open) return;
    animRef.current?.stop();
    if (prefersReducedMotion) {
      y.set(0);
      return;
    }
    y.set(Math.max(360, window.innerHeight * 0.55));
    animRef.current = animate(y, 0, {
      type: "spring",
      bounce: 0,
      duration: 0.36,
    });
    return () => {
      animRef.current?.stop();
    };
  }, [open, prefersReducedMotion, y]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const closeWithSpring = (velocity = 0) => {
    if (prefersReducedMotion) {
      onClose();
      return;
    }
    const target = sheetRef.current?.offsetHeight || 520;
    animRef.current?.stop();
    animRef.current = animate(y, target, {
      type: "spring",
      bounce: 0,
      duration: 0.28,
      velocity,
      onComplete: onClose,
    });
  };

  const onHandlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (prefersReducedMotion) return;
    animRef.current?.stop();
    e.currentTarget.setPointerCapture(e.pointerId);
    const now = performance.now();
    dragRef.current = {
      active: true,
      startY: e.clientY,
      startSheetY: y.get(),
      samples: [{ y: e.clientY, t: now }],
    };
  };

  const onHandlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    const now = performance.now();
    const rawY = dragRef.current.startSheetY + (e.clientY - dragRef.current.startY);
    const height = sheetRef.current?.offsetHeight || 420;
    const nextY = rawY < 0 ? -rubberband(-rawY, height, 0.55) : rawY;
    y.set(nextY);
    dragRef.current.samples.push({ y: e.clientY, t: now });
    if (dragRef.current.samples.length > 5) {
      dragRef.current.samples.shift();
    }
  };

  const onHandlePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    const samples = dragRef.current.samples;
    let velocityY = 0;
    if (samples.length >= 2) {
      const first = samples[0];
      const last = samples[samples.length - 1];
      const dt = (last.t - first.t) / 1000;
      if (dt > 0.005) {
        velocityY = (last.y - first.y) / dt;
      }
    }

    const currentY = y.get();
    const height = sheetRef.current?.offsetHeight || 420;
    const projectedY = currentY + projectMomentum(velocityY, 0.99);

    if (projectedY > height * 0.36) {
      closeWithSpring(velocityY);
    } else {
      animRef.current?.stop();
      animRef.current = animate(y, 0, {
        type: "spring",
        bounce: Math.abs(velocityY) > 300 ? 0.16 : 0,
        duration: 0.38,
        velocity: velocityY,
      });
    }
  };

  return (
    <div
      className="fluid-sheet-backdrop"
      onClick={() => closeWithSpring(0)}
      role="dialog"
      aria-modal="true"
    >
      <motion.div
        ref={sheetRef}
        className="fluid-sheet"
        style={{
          y: prefersReducedMotion ? 0 : y,
          maxHeight: `${maxHeightVh}dvh`,
        }}
        initial={prefersReducedMotion ? { opacity: 0 } : false}
        animate={prefersReducedMotion ? { opacity: 1 } : undefined}
        transition={prefersReducedMotion ? { duration: 0.18 } : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="fluid-sheet-handle-zone"
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerEnd}
          onPointerCancel={onHandlePointerEnd}
        >
          <div className="fluid-sheet-grabber" />
          {(title || subtitle) && (
            <div className="fluid-sheet-header">
              {title && <div className="fluid-sheet-title">{title}</div>}
              {subtitle && <div className="fluid-sheet-subtitle">{subtitle}</div>}
            </div>
          )}
        </div>
        <div className="fluid-sheet-body">{children}</div>
      </motion.div>
    </div>
  );
}
