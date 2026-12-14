export type AgentKind = "antigravity" | "codex";

export type SessionState = "running" | "idle" | "waiting_approval" | "error";

export interface TokenUsage {
  input: number;
  output: number;
  cached: number;
  total: number;
}

export interface SessionSummary {
  id: string;
  agent: AgentKind;
  title: string;
  cwd?: string;
  projectId?: string;
  model?: string;
  state: SessionState;
  updatedAt: string;
  messageCount: number;
  lastMessagePreview?: string;
  activeTool?: string;
  lastTurnCompletedAt?: string;
  tokenUsage?: TokenUsage;
}

export interface ToolCallSummary {
  name: string;
  summary?: string;
}

export interface TranscriptMessage {
  id: string;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  thinking?: string;
  toolCalls?: ToolCallSummary[];
  timestamp: string;
  model?: string;
  tokens?: Partial<TokenUsage>;
}

export type QuotaSource = "official_log" | "local_ledger" | "external_snapshot";

export interface QuotaWindow {
  id: string;
  label: string;
  shortLabel: string;
  usedPercent: number | null;
  usedTokens?: number;
  windowMinutes: number;
  resetAt?: string | null;
  source: QuotaSource;
}

export interface ProviderQuota {
  agent: AgentKind;
  plan?: string;
  updatedAt: string;
  windows: QuotaWindow[];
  note?: string;
}

export type ApprovalStatus = "pending" | "approved" | "denied" | "timeout";

export interface ApprovalRequest {
  id: string;
  agent: AgentKind;
  sessionId?: string;
  toolName: string;
  summary: string;
  payload?: unknown;
  status: ApprovalStatus;
  createdAt: string;
  decidedAt?: string;
  reason?: string;
}

export interface NotificationConfig {
  enabled: boolean;
  onStop: boolean;
  onApproval: boolean;
  barkUrl?: string;
  ntfyUrl?: string;
  webhookUrl?: string;
}

export interface HudSettings {
  host: string;
  port: number;
  approvalTimeoutMs: number;
  externalQuotaSnapshotPath: string | null;
  notifications: NotificationConfig;
}

export interface ServerNetworkInfo {
  port: number;
  localUrl: string;
  lanUrls: string[];
  tailscaleUrls: string[];
}

export interface TokenBucket {
  start: string;
  antigravity: number;
  codex: number;
  total: number;
}

export interface UsageAnalytics {
  buckets: TokenBucket[];
  total24h: number;
  agy24h: number;
  codex24h: number;
  burnRatePerHour: number;
}

export interface HudSnapshot {
  sessions: SessionSummary[];
  quotas: ProviderQuota[];
  approvals: ApprovalRequest[];
  analytics?: UsageAnalytics;
  serverTime: string;
  version: string;
}

export interface CommandOutputPayload {
  runId: string;
  agent: AgentKind;
  sessionId?: string;
  stream: "stdout" | "stderr" | "status";
  chunk: string;
  done?: boolean;
  exitCode?: number | null;
  timestamp: string;
}

export type WsEvent =
  | { type: "snapshot"; data: HudSnapshot }
  | { type: "session_update"; data: { sessions: SessionSummary[] } }
  | { type: "quota_update"; data: { quotas: ProviderQuota[] } }
  | { type: "approval_created"; data: ApprovalRequest }
  | { type: "approval_resolved"; data: ApprovalRequest }
  | { type: "command_output"; data: CommandOutputPayload }
  | { type: "ping"; data: { time: string } };

export interface SendMessageRequest {
  text: string;
  model?: string;
  clientRequestId?: string;
}

export interface StartSessionRequest {
  agent: AgentKind;
  cwd?: string;
  title?: string;
  model?: string;
  prompt: string;
  clientRequestId?: string;
}

export interface DecideApprovalRequest {
  decision: "approve" | "deny";
  reason?: string;
}

export type RelayCapability = "snapshot" | "protocol" | "approvals" | "messages" | "focus";

export type RelayConnectionMode = "lan_direct" | "cloud_relay";

export interface RelayDeviceInfo {
  deviceId: string;
  deviceName: string;
  platform: "win32" | "darwin" | "linux";
  arch: string;
  appVersion: string;
  status: "online" | "offline";
  connectedAt?: string;
  lastSeenAt: string;
  directUrls?: string[];
  capabilities: RelayCapability[];
  pendingApprovalCount?: number;
}

export interface RelayConfig {
  enabled: boolean;
  url: string;
  deviceId: string;
  deviceName: string;
  deviceSecret: string;
  allowRemoteFocus?: boolean;
}

export type RelayWsEvent =
  | (WsEvent & { deviceId?: string })
  | { type: "device_status"; deviceId?: string; data: RelayDeviceInfo };

export type NodeHelloPayload = Omit<RelayDeviceInfo, "status" | "lastSeenAt" | "connectedAt">;

export interface RpcRequestFrame {
  type: "rpc.request";
  correlationId: string;
  method: "GET" | "POST" | "PUT";
  path: string;
  query?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
}

export interface RpcResponseFrame {
  type: "rpc.response";
  correlationId: string;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export type NodeTunnelFrame =
  | { type: "node.hello"; payload: NodeHelloPayload }
  | { type: "node.hello_ack"; payload: { serverTime: string; heartbeatIntervalMs: number } }
  | { type: "node.heartbeat"; payload: { time: string; revision?: number; pendingApprovalCount?: number } }
  | { type: "node.heartbeat_ack"; payload: { time: string } }
  | RpcRequestFrame
  | RpcResponseFrame
  | { type: "event.push"; deviceId: string; event: WsEvent };
