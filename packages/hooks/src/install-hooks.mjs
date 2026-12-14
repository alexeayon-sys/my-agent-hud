import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = resolve(__dirname, "hud-hook.mjs");
const HOOK_TAG = "my-agent-hud";

function parseFlags(argv) {
  const opts = {
    mode: "dry-run", // dry-run | apply | uninstall
    target: "all",   // antigravity | codex | all
    waitPreTool: false,
    home: process.env.USERPROFILE || homedir(),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.mode = "dry-run";
    else if (arg === "--apply") opts.mode = "apply";
    else if (arg === "--uninstall") opts.mode = "uninstall";
    else if (arg === "--wait-pre-tool") opts.waitPreTool = true;
    else if (arg === "--target" && argv[i + 1]) opts.target = argv[++i];
    else if (arg === "--home" && argv[i + 1]) opts.home = argv[++i];
  }
  return opts;
}

function buildNodeCommand(agent, event, wait) {
  const nodeExe = process.execPath;
  const waitFlag = wait ? " --wait" : "";
  return `"${nodeExe}" "${HOOK_SCRIPT}" --agent ${agent} --event ${event}${waitFlag}`;
}

function isOurCodexEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry._tag === HOOK_TAG) return true;
  const hooks = Array.isArray(entry.hooks) ? entry.hooks : [];
  return hooks.some((h) => typeof h?.command === "string" && h.command.includes("hud-hook.mjs"));
}

function updateAntigravityHooks(filePath, mode, waitPreTool) {
  let current = {};
  if (existsSync(filePath)) {
    current = JSON.parse(readFileSync(filePath, "utf8"));
  }
  const next = { ...current };

  if (mode === "uninstall") {
    delete next[HOOK_TAG];
  } else {
    const config = {
      enabled: true,
      Stop: [
        {
          type: "command",
          command: buildNodeCommand("antigravity", "Stop", false),
          timeout: 5,
        },
      ],
      SessionStart: [
        {
          type: "command",
          command: buildNodeCommand("antigravity", "SessionStart", false),
          timeout: 5,
        },
      ],
    };
    if (waitPreTool) {
      config.PreToolUse = [
        {
          matcher: "run_command",
          hooks: [
            {
              type: "command",
              command: buildNodeCommand("antigravity", "PreToolUse", true),
              timeout: 135,
            },
          ],
        },
      ];
    }
    next[HOOK_TAG] = config;
  }

  return { current, next };
}

function updateCodexHooks(filePath, mode, waitPreTool) {
  let current = { hooks: {} };
  if (existsSync(filePath)) {
    current = JSON.parse(readFileSync(filePath, "utf8"));
  }
  const hooksRoot = current.hooks && typeof current.hooks === "object" ? { ...current.hooks } : {};

  for (const eventName of ["Stop", "UserPromptSubmit", "PreToolUse"]) {
    const existingList = Array.isArray(hooksRoot[eventName]) ? hooksRoot[eventName] : [];
    const preserved = existingList.filter((item) => !isOurCodexEntry(item));
    if (mode === "uninstall" || (eventName === "PreToolUse" && !waitPreTool)) {
      if (preserved.length > 0) hooksRoot[eventName] = preserved;
      else delete hooksRoot[eventName];
    } else if (eventName === "PreToolUse") {
      preserved.push({
        _tag: HOOK_TAG,
        hooks: [
          {
            type: "command",
            command: buildNodeCommand("codex", "PreToolUse", true),
            timeout: 135,
          },
        ],
      });
      hooksRoot[eventName] = preserved;
    } else {
      const mappedEvent = eventName === "UserPromptSubmit" ? "SessionStart" : "Stop";
      preserved.push({
        _tag: HOOK_TAG,
        hooks: [
          {
            async: true,
            type: "command",
            command: buildNodeCommand("codex", mappedEvent, false),
          },
        ],
      });
      hooksRoot[eventName] = preserved;
    }
  }

  const next = { ...current, hooks: hooksRoot };
  return { current, next };
}

function applyJsonUpdate(filePath, current, next, mode) {
  const nextText = JSON.stringify(next, null, 2) + "\n";
  if (mode === "dry-run") {
    console.log(`[dry-run] Target: ${filePath}`);
    console.log(nextText);
    return;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  if (existsSync(filePath)) {
    const backupPath = `${filePath}.${Date.now()}.bak`;
    copyFileSync(filePath, backupPath);
    console.log(`[backup] Saved ${backupPath}`);
  }
  writeFileSync(filePath, nextText, "utf8");
  console.log(`[${mode}] Updated ${filePath}`);
}

function main() {
  const opts = parseFlags(process.argv.slice(2));
  const targets = opts.target === "all" ? ["antigravity", "codex"] : [opts.target];

  for (const target of targets) {
    if (target === "antigravity") {
      const filePath = join(opts.home, ".gemini", "config", "hooks.json");
      const { current, next } = updateAntigravityHooks(filePath, opts.mode, opts.waitPreTool);
      applyJsonUpdate(filePath, current, next, opts.mode);
    } else if (target === "codex") {
      const filePath = join(opts.home, ".codex", "hooks.json");
      const { current, next } = updateCodexHooks(filePath, opts.mode, opts.waitPreTool);
      applyJsonUpdate(filePath, current, next, opts.mode);
    } else {
      console.error(`Unknown target: ${target}`);
      process.exitCode = 1;
    }
  }
}

main();
