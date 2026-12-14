import { HUDArtwork } from "@agent-hud/hud/HUDArtwork";
import type { AgentKind } from "@my-agent-hud/shared";

interface AgentRingProps {
  agent: AgentKind;
  percent: number | null;
  running?: boolean;
  alert?: boolean;
  offline?: boolean;
  size?: number;
}

export function AgentRing({
  agent,
  percent,
  running = false,
  alert = false,
  offline = false,
  size = 34,
}: AgentRingProps) {
  const stroke = 2.6;
  const radius = (size - stroke * 2) / 2;
  const circumference = 2 * Math.PI * radius;
  const clamped = percent !== null ? Math.max(0, Math.min(100, percent)) : null;
  const dashOffset =
    clamped !== null ? circumference * (1 - clamped / 100) : circumference * 0.72;

  let ringColor = agent === "antigravity" ? "#38bdf8" : "#34d399";
  if (alert) {
    ringColor = "#fbbf24";
  } else if (clamped !== null && clamped >= 90) {
    ringColor = "#fb7185";
  } else if (clamped !== null && clamped >= 70) {
    ringColor = "#fbbf24";
  }

  const emblemColor = alert ? "#fbbf24" : agent === "antigravity" ? "#38bdf8" : "#34d399";

  return (
    <div
      className={`agent-ring ${running ? "is-running" : ""} ${alert ? "is-alert" : ""}`}
      style={{ width: size, height: size, opacity: offline ? 0.45 : 1 }}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="agent-ring-svg">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="rgba(255, 255, 255, 0.035)"
          stroke="rgba(255, 255, 255, 0.10)"
          strokeWidth={stroke}
        />

        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={ringColor}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
          style={{
            transition: "stroke-dashoffset 0.4s cubic-bezier(0.22, 1, 0.36, 1), stroke 0.25s",
            opacity: clamped === null && !running ? 0.38 : 0.95,
          }}
        />

        {running && (
          <circle
            className="agent-ring-orbit"
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="#e0f2fe"
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={`${circumference * 0.22} ${circumference * 0.78}`}
            opacity={0.85}
          />
        )}
      </svg>

      <span className="agent-ring-emblem" style={{ color: emblemColor }}>
        <HUDArtwork source={agent === "antigravity" ? "antigravity" : "codex"} size={Math.round(size * 0.56)} />
      </span>
    </div>
  );
}
