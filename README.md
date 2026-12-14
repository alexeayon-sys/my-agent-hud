# My Agent HUD

Monitor Codex and Antigravity sessions from a local web dashboard or a floating desktop panel. See which agent is running, check recent token usage and open a conversation without switching between log files.

[中文说明](#中文说明) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Apache 2.0](LICENSE)

## Run locally

Use Node.js 24 and npm. Windows is the primary development platform. Install the agents you want to monitor separately.

```sh
git clone https://github.com/alexeayon-sys/my-agent-hud.git
cd my-agent-hud
npm ci
npm run check
npm start
```

Open [127.0.0.1:47890](http://127.0.0.1:47890). The dashboard reads existing local sessions. A new machine may show an empty list. Stop the server with Ctrl+C.

- **Browser only** — Set `ELECTRON_SKIP_BINARY_DOWNLOAD=1` before installing to skip the Electron binary.
- **Desktop** — With Electron installed, run `npm run desktop` after the build. The desktop app can start the server.
- **Hooks** — Preview proposed changes with `npm --workspace packages/hooks run dry-run`. Installing hooks is optional and changes local agent configuration. Review the output before using `npm run hooks:install`. Remove the integration with `npm run hooks:uninstall`.

## What runs where

| Component | Responsibility |
| --- | --- |
| [Server](packages/server) | Reads local session logs, aggregates usage, tracks approvals and serves the dashboard over HTTP and WebSocket. |
| [Web](packages/web) and [desktop](packages/desktop) | Provide a React dashboard and an Electron overlay. |
| [Hooks](packages/hooks) | Forward lifecycle events to the local server. |
| [Relay](packages/relay) | Optional experimental transport for paired devices. Disabled by default. |
| [Shared](packages/shared) | Defines the TypeScript messages used across components. |

## Privacy and limitations

The server can display transcripts, send prompts and manage approvals with the permissions of the local user. Run it only on a trusted machine. New installations listen on loopback. Existing configuration in `~/.my-agent-hud` is reused unless you set `MY_AGENT_HUD_HOME` to a separate directory.

Keep the service off the public internet. Pairing links and QR codes grant access. Keep them, your configuration, transcripts and logs out of issue reports. Phone access requires separate private networking or relay configuration. Notifications may send data to a destination you configure.

This is an early release. Provider log formats and quota availability can change. Real-device mobile workflows, macOS and remote approval delivery still need end-to-end validation. Keep native approval prompts available.

## Development

`npm run check` builds the shared types, server, web app and relay, runs server and relay tests, and checks the desktop entry point and hook scripts for syntax errors. For bug reports, include the OS, Node version and a minimal example with synthetic data.

## 中文说明

这是一个自托管的 Codex 和 Antigravity 会话面板。你可以查看运行状态、近期用量和对话记录，也可以用桌面悬浮窗关注正在等待审批的任务。

Windows 下安装 Node.js 24，按上方命令运行。新安装默认只允许本机连接。旧版配置会沿用，建议先检查监听地址。手机访问需要单独配置可信网络或中继。请勿把服务直接暴露到公网，也不要在 Issue 中粘贴真实会话、配对链接或二维码。

## Credits

This independent project uses the protocol, UI and HUD packages from [agent-hud-open](https://github.com/jazzenchen/agent-hud-open). The upstream components are kept in [packages/vendor/agent-hud](packages/vendor/agent-hud) with their license and asset notices. See [third-party notices](THIRD_PARTY_NOTICES.md) for details.
