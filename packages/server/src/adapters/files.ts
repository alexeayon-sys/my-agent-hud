import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { QuotaWindow, TokenUsage, UsageAnalytics } from "@my-agent-hud/shared";

export function cleanTitle(raw = ""): string {
  const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  const title = (request?.[1] ?? raw).replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ").trim().replace(/^#+ +/, "");
  // Slice UTF-16 safely, including when the cutoff falls inside an emoji.
  return title.slice(0, 90).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
}

export type Row = Record<string, unknown>;
export function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}
export const str = (v: unknown) => typeof v === "string" ? v : undefined;
export function number(v: unknown) { return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0; }
export function iso(v: unknown): string | undefined {
  const time = typeof v === "number" ? v : Date.parse(str(v) ?? "");
  return Number.isFinite(new Date(time).getTime()) ? new Date(time).toISOString() : undefined;
}
export function validId(id: string) {
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}$/.test(id) && !id.endsWith(".") &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id);
}
export function missing(error: unknown) {
  return ["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
}
export async function entries(dir: string) {
  try { return await readdir(dir, { withFileTypes: true }); }
  catch (e) { if (missing(e)) return []; throw e; }
}
export interface LogFile { path: string; time: number; size: number }
export async function fileInfo(path: string): Promise<LogFile | undefined> {
  try {
    const s = await stat(path);
    return s.isFile() ? { path, time: s.mtimeMs, size: s.size } : undefined;
  } catch (e) { if (!missing(e)) throw e; }
}

export async function* rows(path: string): AsyncGenerator<Row> {
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      yield object(parsed);
    }
  } catch (e) { if (!missing(e)) throw e; }
  finally { lines.close(); stream.destroy(); }
}

// Keep summaries and usage samples between polls, never full transcripts.
export function shareInFlight<T>(read: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => pending ??= read().finally(() => { pending = undefined; });
}

export class FileCache<T> {
  private items = new Map<string, { file: LogFile; value: Promise<T> }>();
  get(file: LogFile, parse: () => Promise<T>): Promise<T> {
    const previous = this.items.get(file.path);
    if (previous?.file.time === file.time && previous.file.size === file.size) return previous.value;
    const value = parse().catch(error => {
      if (this.items.get(file.path)?.value === value) this.items.delete(file.path);
      throw error;
    });
    this.items.set(file.path, { file, value });
    return value;
  }
}

export const zeroUsage = (): TokenUsage => ({ input: 0, output: 0, cached: 0, total: 0 });
export interface Sample { time: number; tokens: number }
export function buildAnalytics(agySamples: Sample[][], codexSamples: Sample[][], now = Date.now()): UsageAnalytics {
  const bucketMs = 15 * 60_000;
  const start = now - 96 * bucketMs;
  const buckets = Array.from({ length: 96 }, (_, i) => ({
    start: new Date(start + i * bucketMs).toISOString(), antigravity: 0, codex: 0, total: 0
  }));
  let burnRatePerHour = 0;
  function add(agent: "antigravity" | "codex", groups: Sample[][]) {
    let sum = 0;
    for (const group of groups) for (const { time, tokens } of group) {
      if (!(time >= start && time <= now)) continue;
      const bucket = buckets[Math.min(95, Math.floor((time - start) / bucketMs))];
      bucket[agent] += tokens;
      bucket.total += tokens;
      sum += tokens;
      if (time >= now - 60 * 60_000) burnRatePerHour += tokens;
    }
    return sum;
  }
  const agy24h = add("antigravity", agySamples);
  const codex24h = add("codex", codexSamples);
  return { buckets, agy24h, codex24h, total24h: agy24h + codex24h, burnRatePerHour };
}
export function ledger(groups: Sample[][], now: number): QuotaWindow[] {
  return [[300, "5h"], [10080, "7d"]].map(([duration, label]) => {
    const minutes = Number(duration), start = now - minutes * 60000;
    let usedTokens = 0;
    for (const group of groups) for (const s of group) if (s.time > start && s.time <= now) usedTokens += s.tokens;
    return { id: "local_" + label, label: "Local " + label, shortLabel: String(label), usedPercent: null,
      usedTokens, windowMinutes: minutes, source: "local_ledger" };
  });
}
export async function tail<T>(source: AsyncIterable<T>, limit: number) {
  const count = Math.max(0, Math.trunc(limit));
  if (!count) return [];
  const result: T[] = [];
  let index = 0;
  for await (const value of source) { result[index % count] = value; index++; }
  const pivot = index >= count ? index % count : 0;
  return result.slice(pivot).concat(result.slice(0, pivot));
}
