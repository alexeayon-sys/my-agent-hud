import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AgentKind, CommandOutputPayload } from "@my-agent-hud/shared";
import { object, validId } from "./files.js";

const activeCommands = new Set<ChildProcess>();

export async function killActiveCommands(): Promise<void> {
  await Promise.all(Array.from(activeCommands, child => new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return resolve();
    const force = setTimeout(() => child.kill("SIGKILL"), 1500);
    child.once("exit", () => { clearTimeout(force); resolve(); });
    child.kill();
  })));
}

export type OnChunk = (chunk: CommandOutputPayload) => void;
export function command(agent: AgentKind, exe: string, args: string[], sessionId: string | undefined, onChunk: OnChunk, cwd?: string) {
  const runId = randomUUID();
  function emit(stream: CommandOutputPayload["stream"], chunk: string, done = false, exitCode?: number | null) {
    onChunk({ runId, agent, sessionId, stream, chunk, done, exitCode, timestamp: new Date().toISOString() });
  }
  const child = spawn(exe, args, { cwd, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  activeCommands.add(child);
  // Legacy callers accept dispatch immediately. Keyed requests need the OS startup result.
  const spawnError = new Promise<Error | undefined>(resolve => {
    child.once("spawn", () => resolve(undefined));
    child.once("error", resolve);
  });
  let fragments: string[] = [];
  function inspect(line: string) {
    let event;
    try { event = object(JSON.parse(line)); } catch { return; }
    for (const id of [event.thread_id, event.session_id, event.conversationId]) {
      if (typeof id === "string" && validId(id)) { sessionId = id; return; }
    }
  }
  child.stdout.setEncoding("utf8").on("data", (data: string) => {
    if (sessionId === undefined) {
      const lines = data.split("\n");
      const trailing = lines.pop()!;
      for (const line of lines) {
        fragments.push(line);
        inspect(fragments.join(""));
        fragments = [];
        if (sessionId !== undefined) break;
      }
      if (sessionId === undefined && trailing) fragments.push(trailing);
    }
    emit("stdout", data);
  }).once("end", () => {
    if (sessionId === undefined && fragments.length) inspect(fragments.join(""));
    fragments = [];
  });
  child.stderr.setEncoding("utf8").on("data", data => emit("stderr", data));
  child.on("error", error => {
    activeCommands.delete(child);
    emit("stderr", error.message);
  });
  child.once("close", code => {
    activeCommands.delete(child);
    emit("status", "Finished", true, code);
  });
  return { runId, sessionId, spawnError };
}
