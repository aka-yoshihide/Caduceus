// Raw Discord REST access. Everything Discord's API can do with a bot token
// is reachable here: channels, messages, embeds, components, polls, threads,
// forums, webhooks, interactions followups, application commands, members,
// roles, bans, emojis, stickers, invites, audit logs, voice state patches.
// Used by the discord_api tool (model + profiles) and by the tools in
// src/tools/discord.ts so permission and rate-limit errors surface uniformly.
// API version, request timeout, retry count and max 429 wait come from
// config.discord so settings_set("discord.*") changes them live.
import type { DiscordRestConfig } from "../config.js";

export interface DiscordRestResult {
  ok: boolean;
  status: number;
  data: any;
}

const FALLBACK: DiscordRestConfig = {
  apiVersion: "v10",
  restTimeoutMs: 30000,
  restRetries: 4,
  maxRetryAfterMs: 15000,
};

export async function discordRest(
  token: string,
  method: string,
  path: string,
  opts: { body?: unknown; reason?: string } = {},
  cfg?: Partial<DiscordRestConfig>,
): Promise<DiscordRestResult> {
  if (!token) throw new Error("no Discord token configured");
  const c = { ...FALLBACK, ...(cfg ?? {}) };
  const version = c.apiVersion === "v9" ? "v9" : "v10";
  const clean = path.startsWith("/") ? path : `/${path}`;
  const url = `https://discord.com/api/${version}${clean}`;
  const headers: Record<string, string> = {
    authorization: `Bot ${token}`,
    "user-agent": "DiscordBot (https://github.com/aka-yoshihide/Caduceus, 0.1.0)",
  };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.reason) headers["x-audit-log-reason"] = encodeURIComponent(opts.reason.slice(0, 480));

  const attempts = Math.max(1, Math.min(10, Number(c.restRetries) || 4));
  const timeoutMs = Math.max(1000, Number(c.restTimeoutMs) || 30000);
  const maxWait = Math.max(1000, Number(c.maxRetryAfterMs) || 15000);

  // Discord buckets return 429 with retry_after (seconds). Retry a bounded
  // number of times so a hot loop cannot spin forever on a global limit.
  for (let attempt = 0; attempt < attempts; attempt++) {
    const res = await fetch(url, {
      method: method.toUpperCase(),
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429) {
      let waitMs = 1000;
      try {
        const j = (await res.json()) as { retry_after?: number };
        waitMs = Math.min(maxWait, Math.max(250, Math.ceil((Number(j?.retry_after) || 1) * 1000)));
      } catch {
        /* default wait */
      }
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { ok: res.ok, status: res.status, data };
  }
  throw new Error(`Discord API rate limited: ${method} ${clean}`);
}

export function discordErrorMessage(result: DiscordRestResult): string {
  const d = result.data as { message?: string; code?: number; errors?: unknown } | null;
  const base = d?.message ? `Discord API ${result.status}: ${d.message}` : `Discord API ${result.status}`;
  if (d?.errors) return `${base} — ${JSON.stringify(d.errors).slice(0, 500)}`;
  if (typeof result.data === "string" && result.data) return `${base} — ${result.data.slice(0, 300)}`;
  return base;
}

export async function discordRestOrThrow(
  token: string,
  method: string,
  path: string,
  opts: { body?: unknown; reason?: string } = {},
  cfg?: Partial<DiscordRestConfig>,
): Promise<any> {
  const r = await discordRest(token, method, path, opts, cfg);
  if (!r.ok) throw new Error(discordErrorMessage(r));
  return r.data;
}
