// Settings catalog: one entry per config field (wildcards cover per-provider
// and per-MCP-server keys). Drives settings_list, validation in settings_set /
// settings_set_many, and the prompt's description of what can be changed.
import { defaultConfig, getPath, redact, type CaduceusConfig } from "./config.js";

export type SettingType = "string" | "number" | "integer" | "boolean" | "array" | "object" | "enum";

export interface SettingSpec {
  /** Dot path; `*` matches one map key (provider name, MCP server name). */
  path: string;
  type: SettingType;
  description: string;
  values?: string[];
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  secret?: boolean;
}

export const SETTINGS_CATALOG: SettingSpec[] = [
  { path: "token", type: "string", description: "Discord bot token (write-only from chat; never returned by settings_get/list).", secret: true },

  // ── provider routing ────────────────────────────────────────────────────
  { path: "provider.active", type: "string", description: "Active provider key (must exist under provider.providers)." },
  { path: "provider.policy", type: "enum", values: ["rotate", "never-stop"], description: "Routing policy: rotate across provider.order on failure, or never-stop retrying the active provider forever." },
  { path: "provider.order", type: "array", description: "Provider keys tried in order under the rotate policy." },
  { path: "provider.retry.baseMs", type: "integer", min: 0, max: 600000, description: "Base retry backoff in milliseconds." },
  { path: "provider.retry.maxMs", type: "integer", min: 1, max: 3600000, description: "Maximum retry backoff in milliseconds." },
  { path: "provider.retry.jitter", type: "number", min: 0, max: 1, description: "Backoff jitter fraction (0 = none, 0.25 = 75–100% of delay)." },
  { path: "provider.providers.*.type", type: "enum", values: ["openai-compat"], description: "Provider wire type; openai-compat covers every OpenAI-like endpoint." },
  { path: "provider.providers.*.baseUrl", type: "string", description: "Provider base URL ending at /v1." },
  { path: "provider.providers.*.apiKey", type: "string", description: "Provider API key (masked on read).", secret: true },
  { path: "provider.providers.*.model", type: "string", description: "Model name sent to the provider." },
  { path: "provider.providers.*.timeoutMs", type: "integer", min: 1000, max: 600000, description: "Per-request model timeout in milliseconds." },
  { path: "provider.providers.*.temperature", type: "number", min: 0, max: 2, description: "Sampling temperature (0–2)." },
  { path: "provider.providers.*.maxTokens", type: "integer", min: 1, max: 1000000, description: "Maximum output tokens sent as max_tokens." },
  { path: "provider.providers.*.topP", type: "number", min: 0, max: 1, description: "Nucleus sampling top_p (0–1)." },
  { path: "provider.providers.*.topK", type: "integer", min: 0, max: 1000, description: "Top-k sampling parameter (providers that support it)." },
  { path: "provider.providers.*.presencePenalty", type: "number", min: -2, max: 2, description: "Presence penalty (-2–2)." },
  { path: "provider.providers.*.frequencyPenalty", type: "number", min: -2, max: 2, description: "Frequency penalty (-2–2)." },
  { path: "provider.providers.*.stop", type: "array", description: "Stop sequences (array of strings)." },
  { path: "provider.providers.*.seed", type: "integer", description: "Sampling seed when supported." },
  { path: "provider.providers.*.extraHeaders", type: "object", description: "Extra HTTP headers merged into provider requests." },

  // ── Discord REST ────────────────────────────────────────────────────────
  { path: "discord.apiVersion", type: "enum", values: ["v10", "v9"], description: "Discord REST API version segment." },
  { path: "discord.restTimeoutMs", type: "integer", min: 1000, max: 120000, description: "REST request timeout in milliseconds." },
  { path: "discord.restRetries", type: "integer", min: 1, max: 10, description: "Maximum attempts for a 429 response before giving up." },
  { path: "discord.maxRetryAfterMs", type: "integer", min: 1000, max: 60000, description: "Upper bound on how long a 429 retry waits." },

  // ── bot intake / reactions ──────────────────────────────────────────────
  { path: "bot.prefix", type: "string", minLength: 1, maxLength: 16, description: "Command prefix that summons the bot (e.g. c!)." },
  { path: "bot.respondToPrefix", type: "boolean", description: "Respond to messages starting with bot.prefix." },
  { path: "bot.respondToMention", type: "boolean", description: "Respond when mentioned." },
  { path: "bot.respondToDMs", type: "boolean", description: "Respond to direct messages." },
  { path: "bot.respondToReplies", type: "boolean", description: "Respond when the user replies to a bot message." },
  { path: "bot.replyInThreads", type: "boolean", description: "Reserved thread-reply switch; posts replies in the originating channel/thread." },
  { path: "bot.builtins", type: "boolean", description: "Enable built-in text commands (help, status, profiles, settings, provider, ping)." },
  { path: "bot.ownerId", type: "string", minLength: 0, maxLength: 25, description: "Discord user id the bot is locked to (blank = anyone). Must be 15–25 digits." },
  { path: "bot.maxMessageChars", type: "integer", min: 200, max: 2000, description: "Chunk size when splitting long bot replies." },
  { path: "bot.processingReactions.enabled", type: "boolean", description: "React to a summoning message while processing." },
  { path: "bot.processingReactions.processingEmoji", type: "string", minLength: 1, maxLength: 256, description: "Emoji added while processing (default 🟡)." },
  { path: "bot.processingReactions.doneEmoji", type: "string", minLength: 1, maxLength: 256, description: "Emoji swapped in when the reply completes (default 🟢)." },
  { path: "bot.processingReactions.errorEmoji", type: "string", minLength: 1, maxLength: 256, description: "Emoji swapped in when processing fails (default 🔴)." },

  // ── reasoning feed ──────────────────────────────────────────────────────
  { path: "reasoning.enabled", type: "boolean", description: "Post reasoning / tool steps into the channel while working." },
  { path: "reasoning.truncateChars", type: "integer", min: 40, max: 2000, description: "Reasoning truncation limit: max characters posted per reasoning line." },
  { path: "reasoning.perSecond", type: "number", min: 0, max: 50, description: "Reasoning limit per second: max progress posts per second (0 = unlimited)." },
  { path: "reasoning.toolCalls", type: "boolean", description: "Post tool call lines as part of the reasoning feed." },
  { path: "reasoning.toolResults", type: "boolean", description: "Post tool result lines as part of the reasoning feed." },
  { path: "reasoning.interimContent", type: "boolean", description: "Post assistant interim content returned alongside tool calls." },
  { path: "reasoning.toolCallChars", type: "integer", min: 40, max: 2000, description: "Truncation limit for tool call arguments in the feed." },
  { path: "reasoning.toolResultChars", type: "integer", min: 40, max: 2000, description: "Truncation limit for tool result previews in the feed." },
  { path: "reasoning.prefixes.reasoning", type: "string", minLength: 0, maxLength: 8, description: "Prefix for posted reasoning lines (default 💭)." },
  { path: "reasoning.prefixes.toolCall", type: "string", minLength: 0, maxLength: 8, description: "Prefix for posted tool call lines (default 🔧)." },
  { path: "reasoning.prefixes.toolResult", type: "string", minLength: 0, maxLength: 8, description: "Prefix for successful tool result lines (default ↩)." },
  { path: "reasoning.prefixes.toolError", type: "string", minLength: 0, maxLength: 8, description: "Prefix for failed tool result lines (default ⚠)." },

  // ── agent loop ──────────────────────────────────────────────────────────
  { path: "agent.toolResultChars", type: "integer", min: 200, max: 100000, description: "Max characters of a tool result fed back to the model." },
  { path: "agent.toolTimeoutMs", type: "integer", min: 1000, max: 600000, description: "Timeout for one tool call inside the agent loop." },
  { path: "agent.subAgentMaxSteps", type: "integer", min: 1, max: 50, description: "Max steps for ctx.agent() sub-agent runs." },
  { path: "agent.scheduleMaxSteps", type: "integer", min: 1, max: 50, description: "Max steps for scheduled prompt runs." },

  // ── autonomy / ticks ────────────────────────────────────────────────────
  { path: "autonomy.enabled", type: "boolean", description: "Enable the tick loop that fires profile onTick handlers." },
  { path: "autonomy.tickSeconds", type: "integer", min: 5, max: 86400, description: "Cadence of onTick handlers in seconds." },
  { path: "autonomy.maxStepsPerMessage", type: "integer", min: 1, max: 100, description: "Max agent steps per message." },
  { path: "autonomy.historyLimit", type: "integer", min: 0, max: 200, description: "How many recent channel messages feed the model as history." },

  // ── profiles sandbox ────────────────────────────────────────────────────
  { path: "profiles.enabled", type: "boolean", description: "Enable profile event dispatch and activation." },
  { path: "profiles.maxActive", type: "integer", min: 1, max: 64, description: "Maximum simultaneously active profiles." },
  { path: "profiles.maxCallsPerMinute", type: "integer", min: 1, max: 10000, description: "Per-profile tool/HTTP call budget per minute." },
  { path: "profiles.maxCodeBytes", type: "integer", min: 1000, max: 2000000, description: "Maximum profile source size in bytes." },
  { path: "profiles.startupTimeoutMs", type: "integer", min: 100, max: 60000, description: "Synchronous profile body timeout during activation." },
  { path: "profiles.httpTimeoutMs", type: "integer", min: 1000, max: 120000, description: "Default timeout for ctx.http requests." },
  { path: "profiles.httpMaxBytes", type: "integer", min: 1000, max: 5000000, description: "Default response size cap for ctx.http." },
  { path: "profiles.minTimerSeconds", type: "integer", min: 1, max: 3600, description: "Minimum interval in seconds for ctx.every timers." },
  { path: "profiles.afterMaxMs", type: "integer", min: 1000, max: 2592000000, description: "Upper bound in milliseconds for ctx.after and ctx.sleep delays." },

  // ── web tools ───────────────────────────────────────────────────────────
  { path: "web.enabled", type: "boolean", description: "Enable web_search and fetch_url." },
  { path: "web.search.enabled", type: "boolean", description: "Enable web_search specifically." },
  { path: "web.search.maxResults", type: "integer", min: 1, max: 25, description: "Hard cap on web_search result count." },
  { path: "web.search.timeoutMs", type: "integer", min: 1000, max: 60000, description: "web_search request timeout in milliseconds." },
  { path: "web.search.instanceUrl", type: "string", minLength: 8, maxLength: 512, description: "Base HTML search endpoint queried with ?q=<query> (default DuckDuckGo html endpoint)." },
  { path: "web.fetch.maxChars", type: "integer", min: 200, max: 200000, description: "Hard cap on extracted text returned by fetch_url." },
  { path: "web.fetch.timeoutMs", type: "integer", min: 1000, max: 120000, description: "fetch_url request timeout in milliseconds." },
  { path: "web.fetch.userAgent", type: "string", minLength: 1, maxLength: 512, description: "User-Agent sent by web tools." },

  // ── scheduler ───────────────────────────────────────────────────────────
  { path: "scheduler.pollSeconds", type: "integer", min: 1, max: 300, description: "How often the scheduler checks schedules.json." },
  { path: "scheduler.minEverySeconds", type: "integer", min: 5, max: 86400, description: "Minimum interval for schedule_add." },
  { path: "scheduler.maxSteps", type: "integer", min: 1, max: 50, description: "Max agent steps per scheduled run." },

  // ── logging ─────────────────────────────────────────────────────────────
  { path: "logging.level", type: "enum", values: ["debug", "info", "warn", "error"], description: "Log level threshold." },
  { path: "logging.timestamps", type: "boolean", description: "Prefix log lines with a timestamp." },

  // ── MCP ─────────────────────────────────────────────────────────────────
  { path: "mcp.requestTimeoutMs", type: "integer", min: 1000, max: 600000, description: "Timeout for one MCP JSON-RPC request." },
  { path: "mcp.servers.*.enabled", type: "boolean", description: "Enable this MCP server." },
  { path: "mcp.servers.*.command", type: "string", minLength: 1, description: "Executable used to launch the MCP server." },
  { path: "mcp.servers.*.args", type: "array", description: "Arguments array passed to the MCP server command." },
  { path: "mcp.servers.*.env", type: "object", description: "Extra environment variables for the MCP server process." },
  { path: "mcp.servers.*.cwd", type: "string", description: "Working directory for the MCP server process." },
];

const regexCache = new Map<string, RegExp>();
function specRegex(pattern: string): RegExp {
  let re = regexCache.get(pattern);
  if (!re) {
    const escaped = pattern
      .split(".")
      .map((seg) => (seg === "*" ? "[^.]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      .join("\\.");
    re = new RegExp(`^${escaped}$`);
    regexCache.set(pattern, re);
  }
  return re;
}

export function matchSettingSpec(path: string): SettingSpec | null {
  const p = String(path ?? "");
  for (const spec of SETTINGS_CATALOG) {
    if (specRegex(spec.path).test(p)) return spec;
  }
  return null;
}

function parseBooleanish(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") {
    if (raw === 1) return true;
    if (raw === 0) return false;
  }
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(v)) return true;
    if (["false", "0", "no", "off"].includes(v)) return false;
  }
  throw new Error("expected a boolean (true/false)");
}

function parseJsonish(raw: unknown, kind: string): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(`expected ${kind} (valid JSON)`);
  }
}

function inRange(n: number, spec: SettingSpec): void {
  if (spec.min !== undefined && n < spec.min) throw new Error(`${spec.path} must be >= ${spec.min}`);
  if (spec.max !== undefined && n > spec.max) throw new Error(`${spec.path} must be <= ${spec.max}`);
}

// Validate + normalize one setting value against the catalog and per-path rules.
export function validateSetting(path: string, raw: unknown): unknown {
  const spec = matchSettingSpec(path);
  if (!spec) throw new Error(`unknown setting path: ${path}`);
  let value: unknown;

  switch (spec.type) {
    case "enum": {
      const s = String(raw).trim();
      if (!spec.values?.includes(s)) throw new Error(`${path} must be one of: ${spec.values?.join(", ")}`);
      value = s;
      break;
    }
    case "boolean":
      value = parseBooleanish(raw);
      break;
    case "integer": {
      const n = Number(raw);
      if (!Number.isFinite(n) || !Number.isInteger(n)) throw new Error(`${path} must be an integer`);
      inRange(n, spec);
      value = n;
      break;
    }
    case "number": {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error(`${path} must be a number`);
      inRange(n, spec);
      value = n;
      break;
    }
    case "string": {
      if (raw === undefined || raw === null) throw new Error(`${path} requires a string value`);
      const s = typeof raw === "string" ? raw : typeof raw === "number" ? String(raw) : String(parseJsonish(raw, "a string"));
      const len = s.length;
      if (spec.minLength !== undefined && len < spec.minLength) throw new Error(`${path} must be at least ${spec.minLength} characters`);
      if (spec.maxLength !== undefined && len > spec.maxLength) throw new Error(`${path} must be at most ${spec.maxLength} characters`);
      value = s;
      break;
    }
    case "array": {
      const arr = parseJsonish(raw, "an array");
      if (!Array.isArray(arr)) throw new Error(`${path} must be an array`);
      value = arr;
      break;
    }
    case "object": {
      const obj = parseJsonish(raw, "an object");
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) throw new Error(`${path} must be an object`);
      value = obj;
      break;
    }
  }

  // Per-path semantic constraints.
  if (path === "provider.order") {
    const list = value as unknown[];
    if (!list.every((x) => typeof x === "string" && x.length > 0)) throw new Error("provider.order must be an array of provider names");
    value = list;
  } else if (path === "provider.providers.*.stop" || /^provider\.providers\.[^.]+\.stop$/.test(path)) {
    const list = value as unknown[];
    if (!list.every((x) => typeof x === "string")) throw new Error(`${path} must be an array of strings`);
  } else if (/^provider\.providers\.[^.]+\.extraHeaders$/.test(path)) {
    const obj = value as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== "string") throw new Error(`extraHeaders.${k} must be a string`);
    }
  } else if (/^provider\.providers\./.test(path)) {
    const name = path.split(".")[2];
    if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`invalid provider name "${name}" (letters, digits, underscore, dash)`);
  } else if (path === "provider.active") {
    const s = value as string;
    if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error("provider.active must be a provider key (letters, digits, underscore, dash)");
  } else if (path === "bot.prefix") {
    const s = (value as string).trim();
    if (!s) throw new Error("bot.prefix cannot be empty");
    value = s;
  } else if (path === "bot.ownerId") {
    const s = String(value ?? "").trim();
    if (s && !/^\d{15,25}$/.test(s)) throw new Error("bot.ownerId must be blank or a 15–25 digit Discord user id");
    value = s;
  } else if (/^bot\.processingReactions\.\w+Emoji$/.test(path)) {
    const s = String(value ?? "").trim();
    if (!s) throw new Error(`${path} cannot be empty`);
    value = s;
  } else if (path === "token") {
    value = String(value ?? "").trim();
  } else if (/^mcp\.servers\./.test(path)) {
    const name = path.split(".")[2];
    if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`invalid MCP server name "${name}" (letters, digits, underscore, dash)`);
    if (/\.args$/.test(path)) {
      const list = value as unknown[];
      if (!list.every((x) => typeof x === "string")) throw new Error(`${path} must be an array of strings`);
    } else if (/\.env$/.test(path)) {
      const obj = value as Record<string, unknown>;
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v !== "string") throw new Error(`mcp.servers.${name}.env.${k} must be a string`);
      }
    }
  }

  return value;
}

function expandPatterns(pattern: string, source: unknown): string[] {
  const parts = pattern.split(".");
  const results: string[] = [""];
  let cursor: unknown = source;
  // Walk segment by segment; wildcard expands to every own key at that level.
  const walk = (level: number, current: unknown, prefix: string): void => {
    if (level >= parts.length) {
      results.push(prefix);
      return;
    }
    const seg = parts[level];
    if (seg === "*") {
      if (typeof current !== "object" || current === null) return;
      for (const key of Object.keys(current as Record<string, unknown>)) {
        walk(level + 1, (current as Record<string, unknown>)[key], prefix ? `${prefix}.${key}` : key);
      }
    } else {
      const next = typeof current === "object" && current !== null ? (current as Record<string, unknown>)[seg] : undefined;
      // Keep walking through undefined leaves so concrete wildcard paths
      // still appear in settings_list even when the field is unset.
      walk(level + 1, next, prefix ? `${prefix}.${seg}` : seg);
    }
  };
  walk(0, cursor, "");
  return results.filter((r) => r.length > 0);
}

export function describeSetting(path: string, spec: SettingSpec, current: unknown) {
  const raw = current;
  const secret = Boolean(spec.secret);
  let value: unknown = raw === undefined ? null : raw;
  if (secret && typeof raw === "string") value = raw ? `••••${raw.slice(-4)}` : "";
  // Strip secrets inside objects too (extraHeaders is not secret; apiKey handled above).
  return {
    path,
    type: spec.type,
    ...(spec.values ? { values: spec.values } : {}),
    ...(spec.min !== undefined ? { min: spec.min } : {}),
    ...(spec.max !== undefined ? { max: spec.max } : {}),
    ...(secret ? { secret: true } : {}),
    value,
    description: spec.description,
  };
}

// Full catalogue for the configured instance: every path with its live value.
export function listSettings(config: CaduceusConfig) {
  const out: ReturnType<typeof describeSetting>[] = [];
  for (const spec of SETTINGS_CATALOG) {
    if (spec.path.includes("*")) {
      const paths = expandPatterns(spec.path, config);
      if (!paths.length) continue;
      for (const p of paths) out.push(describeSetting(p, spec, getPath(config, p)));
    } else {
      out.push(describeSetting(spec.path, spec, getPath(config, spec.path)));
    }
  }
  return { count: out.length, settings: out, patterns: SETTINGS_CATALOG.filter((s) => s.path.includes("*")).map((s) => s.path) };
}

// Default value for one concrete path (used by settings_reset).
export function defaultAtPath(path: string): { found: boolean; value?: unknown } {
  const defaults = defaultConfig();
  const direct = getPath(defaults, path);
  if (direct !== undefined) return { found: true, value: direct };
  // Wildcard provider field: use the default provider shape, delete if absent.
  const m = /^provider\.providers\.[^.]+\.([^.]+)$/.exec(path);
  if (m) {
    const field = m[1];
    const base = defaults.provider.providers.custom as unknown as Record<string, unknown>;
    if (field in base) return { found: true, value: base[field] };
    return { found: false };
  }
  return { found: false };
}

 // Kept for callers that only need redaction of a subtree.
export function redactValue(value: unknown): unknown {
  return redact(value);
}
