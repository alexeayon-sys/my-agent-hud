import type { NotificationConfig } from "@my-agent-hud/shared";

type Result = { channel: string; ok: boolean; error?: string };

function failure(channel: string, error: unknown): Result {
  return { channel, ok: false, error: error instanceof Error ? error.message : String(error) };
}

async function post(channel: string, endpoint: string, title: string, body: string, url?: string): Promise<Result> {
  try {
    const destination = new URL(endpoint);
    const headers = new Headers();
    let content: string;
    if (channel === "ntfy") {
      // Fetch headers require byte strings. ntfy accepts RFC 2047 encoded titles.
      headers.set("Title", /^[\x20-\x7e]*$/.test(title) ? title : `=?UTF-8?B?${Buffer.from(title).toString("base64")}?=`);
      if (url) headers.set("Click", url);
      content = body;
    } else {
      if (channel === "bark" && destination.pathname === "/") {
        destination.pathname = `/${encodeURIComponent(title)}/${encodeURIComponent(body)}`;
      }
      headers.set("Content-Type", "application/json");
      content = JSON.stringify({ title, body, url, timestamp: channel === "webhook" ? new Date().toISOString() : undefined });
    }
    const response = await fetch(destination, {
      method: "POST", body: content, headers, redirect: "error", signal: AbortSignal.timeout(5000)
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { channel, ok: true };
  } catch (error) {
    return failure(channel, error);
  }
}

export class Notifier {
  constructor(private getConfig: () => NotificationConfig) {}

  private async deliver(config: NotificationConfig, title: string, body: string, url?: string) {
    const jobs: Promise<Result>[] = [];
    if (config.enabled) {
      for (const channel of ["bark", "ntfy", "webhook"] as const) {
        const endpoint = config[`${channel}Url`];
        if (endpoint) jobs.push(post(channel, endpoint, title, body, url));
      }
    }
    return Promise.all(jobs);
  }

  send(title: string, body: string, url?: string) {
    return this.deliver(this.getConfig(), title, body, url);
  }

  async test(configOverride?: Partial<NotificationConfig>): Promise<{ results: Result[] }> {
    try {
      const config = { ...this.getConfig(), ...configOverride };
      return { results: await this.deliver(config, "Agent HUD test", "Your test notification arrived.") };
    } catch (error) {
      return { results: [failure("config", error)] };
    }
  }
}
