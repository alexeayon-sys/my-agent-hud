import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function parseArgs(argv) {
  const result = {
    agent: "antigravity",
    event: "Stop",
    wait: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--agent" && argv[i + 1]) {
      result.agent = argv[++i];
    } else if (arg === "--event" && argv[i + 1]) {
      result.event = argv[++i];
    } else if (arg === "--wait") {
      result.wait = true;
    }
  }
  return result;
}

function resolvePort() {
  const envPort = Number(process.env.MY_AGENT_HUD_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) {
    return envPort;
  }
  const hudHome = process.env.MY_AGENT_HUD_HOME || join(process.env.USERPROFILE || homedir(), ".my-agent-hud");
  const configPath = join(hudHome, "config.json");
  try {
    if (existsSync(configPath)) {
      const cfg = JSON.parse(readFileSync(configPath, "utf8"));
      if (Number.isInteger(cfg?.port) && cfg.port > 0 && cfg.port < 65536) {
        return cfg.port;
      }
    }
  } catch {
    // Fail open with default port.
  }
  return 47890;
}

function readStdinBounded(timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    const chunks = [];
    let settled = false;
    const finish = (text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners("data");
      process.stdin.removeAllListeners("end");
      process.stdin.removeAllListeners("error");
      resolve(text);
    };
    const timer = setTimeout(() => {
      try {
        process.stdin.pause();
      } catch {
        // ignore
      }
      finish(Buffer.concat(chunks).toString("utf8"));
    }, timeoutMs);

    process.stdin.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    });
    process.stdin.on("end", () => {
      finish(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", () => {
      finish("");
    });
  });
}

function summarizePayload(agent, event, payload) {
  if (!payload || typeof payload !== "object") {
    return { sessionId: undefined, toolName: event, summary: `${agent} ${event}` };
  }
  const sessionId =
    payload.conversationId ||
    payload.session_id ||
    payload.sessionId ||
    payload.thread_id ||
    undefined;

  const toolCall = payload.toolCall || payload.tool_call || null;
  const toolName =
    (toolCall && (toolCall.name || toolCall.tool_name)) ||
    payload.toolName ||
    payload.tool_name ||
    event;

  let summary = `${agent} ${event}`;
  if (toolCall) {
    const args = toolCall.args || toolCall.arguments || toolCall.input;
    if (args && typeof args === "object") {
      const cmd = args.CommandLine || args.command || args.Path || args.path || args.url;
      if (typeof cmd === "string" && cmd.trim()) {
        summary = `${toolName}: ${cmd.trim().slice(0, 220)}`;
      } else {
        summary = `${toolName}: ${JSON.stringify(args).slice(0, 220)}`;
      }
    } else {
      summary = `${toolName}`;
    }
  } else if (typeof payload.lastUserInput === "string" && payload.lastUserInput.trim()) {
    summary = `${event}: ${payload.lastUserInput.trim().slice(0, 180)}`;
  }

  return {
    sessionId: typeof sessionId === "string" ? sessionId : undefined,
    toolName: String(toolName),
    summary,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rawStdin = await readStdinBounded(1500);
  let payload = {};
  if (rawStdin.trim()) {
    try {
      payload = JSON.parse(rawStdin);
    } catch {
      payload = { raw: rawStdin.slice(0, 1000) };
    }
  }

  const { sessionId, toolName, summary } = summarizePayload(args.agent, args.event, payload);
  const port = resolvePort();
  const baseUrl = process.env.MY_AGENT_HUD_URL || `http://127.0.0.1:${port}`;
  const waitForDecision = Boolean(args.wait && args.event === "PreToolUse");
  const timeoutMs = waitForDecision ? 130_000 : 3_000;

  const safeMeta = payload && typeof payload === "object"
    ? { cwd: typeof payload.cwd === "string" ? payload.cwd : undefined, stepIdx: payload.stepIdx }
    : undefined;

  try {
    const res = await fetch(`${baseUrl}/api/hooks/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent: args.agent,
        event: args.event,
        waitForDecision,
        sessionId,
        toolName,
        summary,
        payload: safeMeta,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      if (args.agent === "antigravity" && args.event !== "PreToolUse") {
        process.stdout.write("{}\n");
      } else if (args.agent === "codex" && args.event === "PreToolUse" && waitForDecision) {
        process.stdout.write("{}\n");
      }
      return;
    }

    const data = await res.json().catch(() => null);
    if (args.agent === "antigravity") {
      if (args.event === "PreToolUse" && waitForDecision && data && typeof data.decision === "string") {
        // Antigravity expects "allow" | "deny" | "ask" | "force_ask"
        const mapped = data.decision === "approve" ? "allow" : data.decision;
        const out = { decision: mapped };
        if (typeof data.reason === "string" && data.reason.trim()) {
          out.reason = data.reason.trim();
        }
        process.stdout.write(`${JSON.stringify(out)}\n`);
        return;
      }
      if (args.event === "PostToolUse") {
        process.stdout.write("{}\n");
      }
    } else if (args.agent === "codex" && args.event === "PreToolUse" && waitForDecision) {
      if (data && data.decision === "deny") {
        const reason =
          typeof data.reason === "string" && data.reason.trim()
            ? data.reason.trim()
            : "Denied in My Agent HUD";
        process.stdout.write(
          `${JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          })}\n`
        );
        return;
      }
      // Codex 0.173+ rejects permissionDecision "allow"/"ask"; {} hands back to native policy.
      process.stdout.write("{}\n");
    }
  } catch {
    // Fail open so we never block normal local agent execution when HUD server is offline.
    if (args.agent === "antigravity" && args.event === "PostToolUse") {
      process.stdout.write("{}\n");
    } else if (args.agent === "codex" && args.event === "PreToolUse" && waitForDecision) {
      process.stdout.write("{}\n");
    }
  }
}

main();
