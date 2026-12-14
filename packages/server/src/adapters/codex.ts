import { findExecutable } from "./executable.js";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderQuota, SessionSummary, TranscriptMessage, StartSessionRequest, SendMessageRequest } from "@my-agent-hud/shared";
import { cleanTitle, entries, fileInfo, FileCache, iso, ledger, number, object, rows, shareInFlight, str, tail, validId, type LogFile, type Row, type Sample } from "./files.js";
import { command, type OnChunk } from "./command.js";

function messageText(p:Row) {
  return str(p.content) ?? (Array.isArray(p.content) ? p.content.map(x=>str(object(x).text) ?? "").join("\n") : "");
}
async function parse(file:LogFile) {
  const s:SessionSummary={agent:"codex",id:"",title:"",state:Date.now()-file.time<120000?"running":"idle",messageCount:0,updatedAt:iso(file.time)!};
  const samples:Sample[]=[];
  let explicitState=false, limits:Row|undefined, limitsAt=0, previous=0;
  for await(const r of rows(file.path)) {
    const p=object(r.payload);
    if(r.type==="session_meta") { s.id=str(p.id) ?? ""; s.cwd=str(p.cwd); s.title=cleanTitle(str(p.title)) || s.title; }
    if(r.type==="turn_context" && str(p.model)) s.model=str(p.model);
    if (r.type === "response_item" && (p.type === "custom_tool_call" || p.type === "function_call")) {
      s.activeTool = str(p.name);
    }
    if ((r.type === "response_item" && p.type === "message" && p.role === "assistant") ||
        (r.type === "event_msg" && p.type === "task_complete")) {
      const completed = iso(r.timestamp);
      if (completed && (!s.lastTurnCompletedAt || completed > s.lastTurnCompletedAt)) s.lastTurnCompletedAt = completed;
    }
    if(r.type==="response_item" && p.type==="message" && ["assistant","user"].includes(String(p.role))) {
      const text=messageText(p);
      s.messageCount++;
      if(p.role==="user") {
        s.title ||= cleanTitle(text);
        s.activeTool = undefined;
      }
      if(text) s.lastMessagePreview=text.slice(0,200);
    }
    if(r.type!=="event_msg") continue;
    if(["task_started","task_complete","turn_aborted"].includes(String(p.type))) {
      s.state=p.type==="task_started"?"running":"idle"; explicitState=true;
      s.activeTool = undefined;
    }
    if(p.type!=="token_count") continue;
    const time=Date.parse(iso(r.timestamp) ?? s.updatedAt);
    if(p.rate_limits && time>=limitsAt) { limits=object(p.rate_limits); limitsAt=time; }
    const info=object(p.info), total=object(info.total_token_usage), last=object(info.last_token_usage);
    if(typeof total.total_tokens==="number") {
      const count=number(total.total_tokens);
      samples.push({time,tokens:count>=previous?count-previous:number(last.total_tokens)});
      previous=count;
      s.tokenUsage={input:number(total.input_tokens),output:number(total.output_tokens),cached:number(total.cached_input_tokens),total:count};
    } else if(last.total_tokens) samples.push({time,tokens:number(last.total_tokens)});
  }
  s.title ||= cleanTitle(s.id);
  return {s,samples,limits,limitsAt,explicitState,file};
}
export class CodexAdapter {
  private cache=new FileCache<Awaited<ReturnType<typeof parse>>>();
  constructor(private paths:{sessionsDir?:string;codexBinRoot?:string}={}) {}
  async findCodexExe() {
    const candidates = process.env.CODEX_EXE ? [process.env.CODEX_EXE] : [];
    if (this.paths.codexBinRoot || process.platform === "win32") {
      const dir = this.paths.codexBinRoot ?? join(process.env.LOCALAPPDATA ?? homedir(), "OpenAI", "Codex", "bin");
      const versions = (await entries(dir)).filter(entry => entry.isDirectory())
        .sort((a, b) => b.name.localeCompare(a.name, undefined, {numeric: true}));
      candidates.push(...versions.map(version => join(dir, version.name, "codex.exe")));
    }
    return findExecutable("codex", candidates);
  }
  private files = shareInFlight(async () => {
    const files:LogFile[]=[];
    async function visit(dir:string) {
      await Promise.all((await entries(dir)).map(async e=>{
        const path=join(dir,e.name);
        if(e.isDirectory()) await visit(path);
        else if(e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) {
          const f=await fileInfo(path);
          if(f) files.push(f);
        }
      }));
    }
    await visit(this.paths.sessionsDir ?? join(process.env.CODEX_HOME ?? join(homedir(),".codex"),"sessions"));
    return files.sort((a,b)=>b.time-a.time || a.path.localeCompare(b.path));
  });
  private data(f:LogFile) { return this.cache.get(f,()=>parse(f)); }
  async listSessions() {
    const data=await Promise.all((await this.files()).slice(0,50).map(f=>this.data(f)));
    return data.filter(x=>validId(x.s.id)).map(x => {
      const state = x.explicitState ? x.s.state : Date.now()-x.file.time<120000 ? "running" : "idle";
      return { ...x.s, state, activeTool: state === "running" ? x.s.activeTool : undefined };
    });
  }
  async getTranscript(id:string,limit=100,includeSystem=false) {
    if(!validId(id)) throw new Error("Invalid session ID");
    const files=await this.files();
    for(const f of files) {
      if((await this.data(f)).s.id!==id) continue;
      async function* messages() {
        let i=0;
        for await(const r of rows(f.path)) {
          if(r.type!=="response_item") continue;
          const p=object(r.payload), base={id:str(p.id) ?? String(i++),timestamp:iso(r.timestamp) ?? iso(f.time)!};
          if(p.type==="custom_tool_call") yield {...base,role:"tool",text:str(p.input) ?? "",toolCalls:[{name:str(p.name) ?? "tool"}]} satisfies TranscriptMessage;
          if(p.type!=="message") continue;
          const role=p.role==="developer"?"system":p.role;
          if(role!=="user" && role!=="assistant" && role!=="tool" && !(role==="system" && includeSystem)) continue;
          yield {...base,role,text:messageText(p)} satisfies TranscriptMessage;
        }
      }
      return tail(messages(),limit);
    }
    return [];
  }
  private usage = shareInFlight(async () => {
    const files=await this.files(), now=Date.now(), groups:Sample[][]=[];
    let limits:Row|undefined, latest=-1;
    for(const file of files) {
      if(file.time<now-604800000 && limits) break;
      const data=await this.data(file);
      groups.push(data.samples);
      if(data.limits && data.limitsAt>latest) { limits=data.limits; latest=data.limitsAt; }
    }
    return { groups, limits };
  });
  async getSamples(): Promise<Sample[][]> {
    return (await this.usage()).groups;
  }
  async getQuota():Promise<ProviderQuota> {
    const { groups, limits } = await this.usage();
    const now = Date.now(), windows=ledger(groups,now);
    for(const [key,label,minutes] of [["primary","5h",300],["secondary","Weekly",10080]] as const) {
      const w=object(limits?.[key]);
      if(typeof w.used_percent!=="number") continue;
      windows.unshift({id:key,label,shortLabel:label,windowMinutes:number(w.window_minutes) || minutes,usedPercent:w.used_percent,
        resetAt:typeof w.resets_at==="number"?iso(w.resets_at*1000):null,source:"official_log"});
    }
    return {agent:"codex",plan:str(limits?.plan_type),windows,updatedAt:iso(now)!};
  }
  async startSession(req:Omit<StartSessionRequest,"agent">,cb:OnChunk) {
    return command("codex",await this.findCodexExe(),["exec","--json",...(req.model?["--model",req.model]:[]),"--",req.prompt],undefined,cb,req.cwd);
  }
  async sendMessage(id:string,req:SendMessageRequest,cb:OnChunk) {
    if(!validId(id)) throw new Error("Invalid session ID");
    return command("codex",await this.findCodexExe(),["exec","resume","--json",...(req.model?["--model",req.model]:[]),"--",id,req.text],id,cb);
  }
}
