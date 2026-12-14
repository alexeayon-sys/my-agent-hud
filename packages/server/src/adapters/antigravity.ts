import { findExecutable } from "./executable.js";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderQuota, QuotaWindow, SessionSummary, StartSessionRequest, SendMessageRequest, TranscriptMessage } from "@my-agent-hud/shared";
import { cleanTitle, entries, fileInfo, FileCache, iso, ledger, number, object, rows, shareInFlight, str, tail, validId, zeroUsage, type LogFile, type Sample } from "./files.js";
import { command, type OnChunk } from "./command.js";

type Daemon = { pid: number; httpPort: number; csrfToken: string };
const root = join(homedir(), ".gemini", "antigravity");
async function* messages(file: LogFile) {
  let index = 0;
  for await (const r of rows(file.path)) {
    if (r.type !== "USER_INPUT" && r.type !== "PLANNER_RESPONSE") continue;
    const usage = object(r.token_usage);
    const input = number(r.input_tokens ?? usage.input_tokens), output = number(r.output_tokens ?? usage.output_tokens);
    const cached = number(r.cache_read_tokens ?? usage.cached_tokens);
    yield { id: String(r.step_index ?? index++), role: r.type === "USER_INPUT" ? "user" : "assistant",
      text: str(r.content) ?? "", timestamp: iso(r.created_at ?? r.timestamp) ?? iso(file.time)!,
      thinking: str(r.thinking), model: str(r.model),
      toolCalls: Array.isArray(r.tool_calls) ? r.tool_calls.map(t => ({ name: str(object(t).name) ?? "tool", summary: JSON.stringify(object(t).args)?.slice(0,500) })) : undefined,
      tokens: r.type === "PLANNER_RESPONSE" ? { input, output, cached, total: number(r.total_tokens ?? usage.total_tokens) || input + output + cached } : undefined
    } satisfies TranscriptMessage;
  }
}

export class AntigravityAdapter {
  private cache = new FileCache<{ summary: SessionSummary; samples: Sample[]; latestTool?: string }>();
  constructor(private paths: { daemonDir?: string; brainDir?: string; agyExe?: string } = {}) {}
  async discoverDaemon(): Promise<Daemon | undefined> {
    const dir = this.paths.daemonDir ?? join(root, "daemon");
    const files = await Promise.all((await entries(dir)).filter(e => e.isFile() && /^hub_.*\.json$/.test(e.name)).map(e => fileInfo(join(dir,e.name))));
    for (const f of files.filter(f => !!f).sort((a,b) => b.time-a.time)) {
      try {
        const d = JSON.parse(await readFile(f.path,"utf8"));
        if (!Number.isSafeInteger(d.pid) || d.pid < 1 || !Number.isInteger(d.httpPort) || d.httpPort < 1 || d.httpPort > 65535 || typeof d.csrfToken !== "string") continue;
        process.kill(d.pid, 0);
        return { pid:d.pid, httpPort:d.httpPort, csrfToken:d.csrfToken };
      } catch { continue; }
    }
  }
  private async rpc(d: Daemon, method: string, body: unknown) {
    const res = await fetch(`http://127.0.0.1:${d.httpPort}/product.v1.ConversationService/${method}`, {
      method:"POST", headers:{"Content-Type":"application/json","Connect-Protocol-Version":"1","x-antigravity-csrf-token":d.csrfToken},
      redirect:"error", signal:AbortSignal.timeout(2500), body:JSON.stringify(body)
    });
    if (!res.ok) throw new Error("Antigravity daemon returned HTTP " + res.status);
    return object(await res.json());
  }
  private get brain() { return this.paths.brainDir ?? join(root, "brain"); }
  private async file(id: string) {
    if (!validId(id)) throw new Error("Invalid session ID");
    return await fileInfo(join(this.brain,id,".system_generated","logs","transcript.jsonl")) ?? await fileInfo(join(this.brain,id,"transcript.jsonl"));
  }
  private local = shareInFlight(async () => {
    const result = await Promise.all((await entries(this.brain)).filter(e => e.isDirectory() && validId(e.name)).map(async e => {
      const f = await this.file(e.name);
      if (!f) return;
      return this.cache.get(f, async () => {
        const summary: SessionSummary = { id:e.name, agent:"antigravity", title:"", updatedAt:iso(f.time)!, state:"idle", messageCount:0, tokenUsage:zeroUsage() };
        const samples: Sample[] = [];
        let latestTool: string | undefined;
        for await (const m of messages(f)) {
          summary.messageCount++;
          if (m.role === "user") {
            summary.title ||= cleanTitle(m.text);
            latestTool = undefined;
          } else {
            if (!summary.lastTurnCompletedAt || m.timestamp > summary.lastTurnCompletedAt) summary.lastTurnCompletedAt = m.timestamp;
            latestTool = m.toolCalls?.at(-1)?.name ?? latestTool;
          }
          if (m.text) summary.lastMessagePreview=m.text.slice(0,200);
          if (m.model) summary.model=m.model;
          if (m.tokens) {
            for (const key of ["input","output","cached","total"] as const) summary.tokenUsage![key]+=m.tokens[key];
            samples.push({time:Date.parse(m.timestamp),tokens:m.tokens.total});
          }
        }
        summary.title ||= cleanTitle(e.name);
        return {summary,samples,latestTool};
      });
    }));
    return result.filter(x => !!x);
  });
  async listSessions() {
    const [local,d] = await Promise.all([this.local(),this.discoverDaemon()]);
    const map = new Map(local.map(x=>[x.summary.id,x.summary]));
    const tools = new Map(local.map(x => [x.summary.id, x.latestTool]));
    if (d) {
      let data;
      try { data=await this.rpc(d,"ListConversations",{}); } catch { /* Offline ledger remains available. */ }
      for (const c of Array.isArray(data?.conversations) ? data.conversations : []) {
        const id=str(c?.id);
        if (!id || !validId(id)) continue;
        const old=map.get(id), state=object(c.state);
        const running = (state.runState ?? c.runState ?? c.state) === "RUN_STATE_RUNNING";
        map.set(id,{...old,id,agent:"antigravity",
          title:cleanTitle(str(c.annotations?.title)) || cleanTitle(str(state.summary)) || old?.title || cleanTitle(str(c.title)) || cleanTitle(id),
          activeTool:running ? tools.get(id) : undefined,
          cwd:str(c.cwd) ?? str(c.metadata?.cwd) ?? old?.cwd,
          projectId:str(c.metadata?.projectId), updatedAt:iso(state.updateTime ?? c.metadata?.createTime) ?? old?.updatedAt ?? iso(0)!,
          messageCount:old?.messageCount ?? 0, state:running?"running":"idle"});
      }
    }
    return [...map.values()].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
  }
  async getTranscript(id: string, limit=100) {
    const f=await this.file(id);
    return f ? tail(messages(f),limit) : [];
  }
  async getSamples(): Promise<Sample[][]> {
    return (await this.local()).map(x => x.samples);
  }
  async getQuota(path?: string | null): Promise<ProviderQuota> {
    const now=Date.now(), windows=ledger(await this.getSamples(),now);
    if (path) try {
      const snapshot=JSON.parse(await readFile(path,"utf8"));
      for (const w of Array.isArray(snapshot) ? snapshot : snapshot.windows ?? []) {
        if (!w || typeof w.windowMinutes!=="number") continue;
        windows.push({id:String(w.id ?? w.windowMinutes),label:String(w.label ?? w.windowMinutes),shortLabel:String(w.shortLabel ?? w.label ?? w.windowMinutes),
          usedPercent:typeof w.usedPercent==="number"?w.usedPercent:null,usedTokens:typeof w.usedTokens==="number"?number(w.usedTokens):undefined,
          windowMinutes:w.windowMinutes,resetAt:iso(w.resetAt),source:"external_snapshot"} satisfies QuotaWindow);
      }
    } catch { /* Snapshot is optional. */ }
    return {agent:"antigravity",updatedAt:iso(now)!,windows};
  }
  async startSession(req: Omit<StartSessionRequest,"agent">, cb: OnChunk) {
    const d=await this.discoverDaemon();
    let id: string | undefined;
    if (d) {
      let reply;
      try { reply=await this.rpc(d,"CreateConversation",{title:req.title,model:req.model}); }
      catch (e) { if (!(e instanceof TypeError)) throw e; }
      if (reply) {
        id=str(reply.conversationId ?? reply.id ?? object(reply.conversation).id);
        if (!id || !validId(id)) throw new Error("Invalid daemon conversation ID");
      }
    }
    return this.run(id ?? randomUUID(), req.prompt, req.model, cb, req.cwd);
  }
  private async run(id:string,text:string,model:string | undefined,cb:OnChunk,cwd?:string) {
    if (!validId(id)) throw new Error("Invalid session ID");
    const override = this.paths.agyExe ?? process.env.AGY_EXE;
    const candidates = process.platform === "win32" && process.env.LOCALAPPDATA
      ? [join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")] : [];
    const exe = override ?? await findExecutable("agy", candidates);
    return command("antigravity", exe,
      ["--conversation",id,...(model?["--model",model]:[]),"--print",text,"--output-format","stream-json"],id,cb,cwd);
  }
  async sendMessage(id:string,req:SendMessageRequest,cb:OnChunk) { return this.run(id,req.text,req.model,cb); }
}
