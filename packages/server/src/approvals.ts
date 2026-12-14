import { randomUUID } from "node:crypto";
import type { AgentKind, ApprovalRequest, DecideApprovalRequest, WsEvent } from "@my-agent-hud/shared";
import type { HudConfig } from "./config.js";
import type { Notifier } from "./notifier.js";
import type { Store } from "./store.js";

export interface HookEvent {
  agent: AgentKind;
  event: string;
  waitForDecision?: boolean;
  sessionId?: string;
  toolName?: string;
  summary?: string;
  payload?: unknown;
}

type Decision = { id: string; decision: "approve" | "deny" | "ask"; reason?: string };
type Waiter = { timer: NodeJS.Timeout; resolve: (reply: Decision) => void };

export class ApprovalQueue {
  private pending = new Map<string, Waiter>();

  constructor(private store: Store, private notifier: Notifier, private getConfig: () => HudConfig,
    private broadcast: (event: WsEvent) => void) {
    this.store.expireStalePendingApprovals();
  }

  async handleHookEvent(input: HookEvent) {
    this.store.log(input.event, input);
    const config = this.getConfig();
    const { agent, toolName = input.event, summary = `${agent} ${input.event}`, sessionId, payload } = input;
    if (input.event === "Stop" && config.notifications.enabled && config.notifications.onStop) {
      void this.notifier.send(`${agent} stopped`, summary);
    }
    if (input.event !== "PreToolUse" || !input.waitForDecision) return { ok: true } as const;

    const item: ApprovalRequest = {
      id: randomUUID(), agent, sessionId, toolName, summary, payload, status: "pending", createdAt: new Date().toISOString()
    };
    this.store.insertApproval(item);
    const decision = new Promise<Decision>(resolve => {
      const timer = setTimeout(() => this.finish(item, "ask", "Approval timed out"), config.approvalTimeoutMs);
      this.pending.set(item.id, { timer, resolve });
    });
    this.broadcast({ type: "approval_created", data: item });
    if (config.notifications.enabled && config.notifications.onApproval) {
      void this.notifier.send(`${agent} approval: ${toolName}`, summary);
    }
    return decision;
  }

  private finish(item: ApprovalRequest, decision: Decision["decision"], reason?: string) {
    const status = { approve: "approved", deny: "denied", ask: "timeout" } as const;
    const data = { ...item, status: status[decision], reason, decidedAt: new Date().toISOString() };
    if (!this.store.resolveApproval(data)) {
      throw Object.assign(new Error("Approval already resolved"), { statusCode: 409 });
    }
    const waiter = this.pending.get(item.id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.pending.delete(item.id);
      waiter.resolve({ id: item.id, decision, ...(reason === undefined ? {} : { reason }) });
    }
    this.broadcast({ type: "approval_resolved", data });
    return data;
  }

  decide(id: string, req: DecideApprovalRequest) {
    const item = this.store.approval(id);
    if (!item) throw Object.assign(new Error("Unknown approval"), { statusCode: 404 });
    const expectedStatus = req.decision === "approve" ? "approved" : "denied";
    if (item.status === expectedStatus) return item;
    if (!this.pending.has(id)) throw Object.assign(new Error("Approval is no longer waiting"), { statusCode: 409 });
    return this.finish(item, req.decision, req.reason);
  }

  list(pendingOnly = false) { return this.store.listApprovals(pendingOnly); }

  close() {
    for (const id of this.pending.keys()) this.finish(this.store.approval(id)!, "ask", "Server shutting down");
  }
}
