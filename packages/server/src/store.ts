import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentKind, ApprovalRequest, CommandOutputPayload } from "@my-agent-hud/shared";

export class Store {
  private db: DatabaseSync;

  constructor(home: string) {
    mkdirSync(home, { recursive: true });
    this.db = new DatabaseSync(join(home, "hud.sqlite"));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS approvals_created ON approvals(created_at DESC);
      CREATE TABLE IF NOT EXISTS events_log (id INTEGER PRIMARY KEY, time TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS remote_runs (id TEXT PRIMARY KEY, agent TEXT NOT NULL, session_id TEXT, started_at TEXT NOT NULL, ended_at TEXT, exit_code INTEGER);
      CREATE TABLE IF NOT EXISTS dispatch_receipts (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL);
    `);
  }
  insertApproval(item: ApprovalRequest) {
    this.db.prepare("INSERT INTO approvals VALUES (?, ?, ?)").run(item.id, item.createdAt, JSON.stringify(item));
  }
  resolveApproval(item: ApprovalRequest) {
    return this.db.prepare("UPDATE approvals SET data=? WHERE id=? AND json_extract(data,'$.status')='pending'")
      .run(JSON.stringify(item), item.id).changes === 1;
  }
  approval(id: string): ApprovalRequest | undefined {
    const row = this.db.prepare("SELECT data FROM approvals WHERE id=?").get(id);
    return row && JSON.parse(String(row.data));
  }
  listApprovals(pendingOnly = false, limit = 50): ApprovalRequest[] {
    const predicate = pendingOnly ? "WHERE json_extract(data,'$.status')='pending'" : "";
    return this.db.prepare(`SELECT data FROM approvals ${predicate} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(limit).map(row => JSON.parse(String(row.data)));
  }
  expireStalePendingApprovals(reason = "Server restarted") {
    const now = new Date().toISOString();
    const stale = this.listApprovals(true, 500);
    for (const item of stale) {
      this.resolveApproval({ ...item, status: "timeout", reason, decidedAt: now });
    }
  }
  log(kind: string, data: unknown) {
    this.db.prepare("INSERT INTO events_log(time,kind,data) VALUES(?,?,?)")
      .run(new Date().toISOString(), kind, JSON.stringify(data));
  }
  startRun(id: string, agent: AgentKind, sessionId?: string) {
    this.db.prepare("INSERT INTO remote_runs(id,agent,session_id,started_at) VALUES(?,?,?,?)")
      .run(id, agent, sessionId ?? null, new Date().toISOString());
  }
  dispatchReceipt(key: string) {
    const row = this.db.prepare("SELECT fingerprint, result FROM dispatch_receipts WHERE key=?").get(key);
    return row && { fingerprint: String(row.fingerprint), result: JSON.parse(String(row.result)) as { runId: string; sessionId?: string } };
  }
  saveDispatchReceipt(key: string, fingerprint: string, result: { runId: string; sessionId?: string }) {
    this.db.prepare("INSERT INTO dispatch_receipts VALUES (?, ?, ?)").run(key, fingerprint, JSON.stringify(result));
  }
  recordOutput(data: CommandOutputPayload) {
    this.log("command_output", data);
    if (data.sessionId || data.done) {
      this.db.prepare("UPDATE remote_runs SET session_id=COALESCE(?,session_id), ended_at=COALESCE(?,ended_at), exit_code=? WHERE id=?")
        .run(data.sessionId ?? null, data.done ? data.timestamp : null, data.exitCode ?? null, data.runId);
    }
  }
  close() { this.db.close(); }
}
