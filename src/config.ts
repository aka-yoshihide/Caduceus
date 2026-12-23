// Config lives at <CADUCEUS_HOME or ~/.caduceus>/config.json.
// Secrets (discord token, provider api keys) can come from env vars; env always
// wins over the file so a shared config.json never has to hold a key.
// Every field here is described in src/settings-schema.ts so the model can
// read, validate, change and reset any setting from chat.
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface RetryOptions {
  baseMs?: number;
  maxMs?: number;
  /** Fraction of the delay jittered down: 0.25 → 75–100% of computed wait. */
  jitter?: number;
}

export interface ProviderConfig {
  type?: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  topK?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  stop?: string[];
  seed?: number;
  extraHeaders?: Record<string, string>;
}

export interface McpServerConfig {
  enabled?: boolean;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface DiscordRestConfig {
  apiVersion: "v10" | "v9";
  restTimeoutMs: number;
  restRetries: number;
  maxRetryAfterMs: number;
}

export interface ProcessingReactionsConfig {
  enabled: boolean;
  processingEmoji: string;
  doneEmoji: string;
  errorEmoji: string;
}

export interface BotConfig {
  prefix: string;
  respondToPrefix: boolean;
  respondToMention: boolean;
  respondToDMs: boolean;
  respondToReplies: boolean;
  replyInThreads: boolean;
  /** Built-in text commands (help, status, profiles, settings, provider, ping). */
  builtins: boolean;
  ownerId: string;
  maxMessageChars: number;
  processingReactions: ProcessingReactionsConfig;
}

export interface ReasoningConfig {
  enabled: boolean;
  /** Max characters per posted reasoning line. */
  truncateChars: number;
  /** Max reasoning/progress posts per second; 0 = unlimited. */
  perSecond: number;
  toolCalls: boolean;
  toolResults: boolean;
  /** Also post assistant interim text returned alongside tool calls. */
  interimContent: boolean;
  toolCallChars: number;
  toolResultChars: number;
  prefixes: {
    reasoning: string;
    toolCall: string;
    toolResult: string;
    toolError: string;
  };
}

export interface AgentConfig {
  toolResultChars: number;
  toolTimeoutMs: number;
  subAgentMaxSteps: number;
  scheduleMaxSteps: number;
}

export interface AutonomyConfig {
  enabled: boolean;
  tickSeconds: number;
  maxStepsPerMessage: number;
  historyLimit: number;
}

export interface ProfilesConfig {
  enabled: boolean;
  maxActive: number;
  maxCallsPerMinute: number;
  maxCodeBytes: number;
  startupTimeoutMs: number;
  httpTimeoutMs: number;
  httpMaxBytes: number;
  /** Minimum interval for ctx.every in seconds. */
  minTimerSeconds: number;
  /** Upper bound for ctx.after and ctx.sleep in milliseconds. */
  afterMaxMs: number;
}

export interface WebConfig {
  enabled: boolean;
  search: {
    enabled: boolean;
    maxResults: number;
    timeoutMs: number;
    /** Base HTML search endpoint queried with ?q=. */
    instanceUrl: string;
  };
  fetch: {
    maxChars: number;
    timeoutMs: number;
    userAgent: string;
  };
}

export interface SchedulerConfig {
  pollSeconds: number;
  minEverySeconds: number;
  maxSteps: number;
}

export interface LoggingConfig {
  level: "debug" | "info" | "warn" | "error";
  timestamps: boolean;
}

export interface McpConfig {
  servers: Record<string, McpServerConfig>;
  requestTimeoutMs: number;
}

export interface CaduceusConfig {
  token: string;
  provider: {
    active: string;
    policy: "rotate" | "never-stop";
    order: string[];
    retry: RetryOptions;
    providers: Record<string, ProviderConfig>;
  };
  discord: DiscordRestConfig;
  bot: BotConfig;
  reasoning: ReasoningConfig;
  agent: AgentConfig;
  autonomy: AutonomyConfig;
  profiles: ProfilesConfig;
  web: WebConfig;
  scheduler: SchedulerConfig;
  logging: LoggingConfig;
  mcp: McpConfig;
}

export function resolveHome(override?: string): string {
  return override || process.env.CADUCEUS_HOME || join(homedir(), ".caduceus");
}

const DEFAULT_PROVIDER: ProviderConfig = {
  type: "openai-compat",
  baseUrl: "",
  apiKey: "",
  model: "default",
  timeoutMs: 120000,
};

export function defaultConfig(): CaduceusConfig {
  return {
    token: "",
    provider: {
      active: "custom",
      policy: "rotate", // "rotate" | "never-stop"
      order: ["custom", "openrouter", "openai", "ollama"],
      retry: { baseMs: 1000, maxMs: 60000, jitter: 0.25 },
      providers: {
        custom: { ...DEFAULT_PROVIDER },
        openrouter: {
          type: "openai-compat",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "",
          model: "openai/gpt-4o-mini",
          timeoutMs: 120000,
        },
        openai: {
          type: "openai-compat",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "",
          model: "gpt-4o-mini",
          timeoutMs: 120000,
        },
        ollama: {
          type: "openai-compat",
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "ollama",
          model: "llama3.1",
          timeoutMs: 300000,
        },
      },
    },
    discord: {
      apiVersion: "v10",
      restTimeoutMs: 30000,
      restRetries: 4,
      maxRetryAfterMs: 15000,
    },
    bot: {
      prefix: "c!",
      respondToPrefix: true,
      respondToMention: true,
      respondToDMs: true,
      respondToReplies: true,
      replyInThreads: true,
      builtins: true,
      // When set, only this Discord user's DMs and messages that summon the
      // bot (mention, reply, prefix) reach it; its history is limited to that
      // user and the bot's own replies.
      ownerId: "",
      maxMessageChars: 1900,
      processingReactions: {
        enabled: true,
        processingEmoji: "🟡",
        doneEmoji: "🟢",
        errorEmoji: "🔴",
      },
    },
    reasoning: {
      enabled: true,
      truncateChars: 300,
      perSecond: 5,
      toolCalls: true,
      toolResults: true,
      interimContent: true,
      toolCallChars: 250,
      toolResultChars: 250,
      prefixes: {
        reasoning: "💭",
        toolCall: "🔧",
        toolResult: "↩",
        toolError: "⚠",
      },
    },
    agent: {
      toolResultChars: 8000,
      toolTimeoutMs: 30000,
      subAgentMaxSteps: 8,
      scheduleMaxSteps: 10,
    },
    autonomy: {
      enabled: true,
      // Profiles register onMessage / onTick handlers. Message handlers fire
      // immediately on every message; ticks poll at this cadence.
      tickSeconds: 30,
      maxStepsPerMessage: 12,
      historyLimit: 24,
    },
    profiles: {
      enabled: true,
      maxActive: 8,
      maxCallsPerMinute: 120,
      maxCodeBytes: 200000,
      startupTimeoutMs: 5000,
      httpTimeoutMs: 20000,
      httpMaxBytes: 200000,
      minTimerSeconds: 1,
      afterMaxMs: 604800000,
    },
    web: {
      enabled: true,
      search: {
        enabled: true,
        maxResults: 10,
        timeoutMs: 15000,
        instanceUrl: "https://html.duckduckgo.com/html/",
      },
      fetch: {
        maxChars: 50000,
        timeoutMs: 20000,
        userAgent: "Mozilla/5.0 (compatible; Caduceus/0.1; +https://github.com/aka-yoshihide/Caduceus)",
      },
    },
    scheduler: {
      pollSeconds: 5,
      minEverySeconds: 10,
      maxSteps: 10,
    },
    logging: {
      level: "info",
      timestamps: true,
    },
    mcp: {
      servers: {},
      requestTimeoutMs: 60000,
    },
  };
}

export { DEFAULT_PROVIDER };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function deepMerge<T>(base: T, over: unknown): T {
  if (!isObj(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) {
    const b = (base as Record<string, unknown>)?.[k];
    out[k] = isObj(v) && isObj(b) ? deepMerge(b, v) : v;
  }
  return out as T;
}

export function configPath(home: string): string {
  return join(home, "config.json");
}

export function loadConfig(home: string): CaduceusConfig {
  const file = configPath(home);
  let raw: unknown = {};
  if (existsSync(file)) {
    raw = JSON.parse(readFileSync(file, "utf8"));
  }
  return deepMerge(defaultConfig(), raw);
}

export function saveConfig(home: string, config: CaduceusConfig): void {
  mkdirSync(home, { recursive: true });
  const file = configPath(home);
  writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  try {
    // Windows ignores mode; no-op. POSIX re-asserts 0600 on existing files.
    chmodSync(file, 0o600);
  } catch {
    /* ignore */
  }
}

export function getPath(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((cur, key) => {
    if (cur === null || cur === undefined) return undefined;
    return (cur as Record<string, unknown>)[key];
  }, obj);
}

export function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split(".");
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!isObj(cur[keys[i]])) cur[keys[i]] = {};
    cur = cur[keys[i]] as Record<string, unknown>;
  }
  cur[keys[keys.length - 1]] = value;
}

export function deletePath(obj: Record<string, unknown>, path: string): void {
  const keys = path.split(".");
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const next = cur[keys[i]];
    if (!isObj(next)) return;
    cur = next;
  }
  delete cur[keys[keys.length - 1]];
}

const envKeyFor = (name: string) => `${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
const envUrlFor = (name: string) => `${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_BASE_URL`;

// Resolve the runnable provider settings, letting env vars override file values.
export function resolveProvider(config: CaduceusConfig, name?: string): ResolvedProvider | null {
  const providerName = name ?? config.provider.active;
  const p = config.provider.providers?.[providerName];
  if (!p) return null;
  return {
    name: providerName,
    type: p.type || "openai-compat",
    baseUrl: (process.env[envUrlFor(providerName)] || p.baseUrl || "").replace(/\/+$/, ""),
    apiKey: process.env[envKeyFor(providerName)] || p.apiKey || "",
    model: p.model || "",
    timeoutMs: Number(p.timeoutMs) || 120000,
    temperature: typeof p.temperature === "number" ? p.temperature : undefined,
    maxTokens: typeof p.maxTokens === "number" ? p.maxTokens : undefined,
    topP: typeof p.topP === "number" ? p.topP : undefined,
    topK: typeof p.topK === "number" ? p.topK : undefined,
    presencePenalty: typeof p.presencePenalty === "number" ? p.presencePenalty : undefined,
    frequencyPenalty: typeof p.frequencyPenalty === "number" ? p.frequencyPenalty : undefined,
    stop: Array.isArray(p.stop) ? p.stop : undefined,
    seed: typeof p.seed === "number" ? p.seed : undefined,
    extraHeaders: isObj(p.extraHeaders) ? (p.extraHeaders as Record<string, string>) : undefined,
  };
}

export interface ResolvedProvider {
  name: string;
  type: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  topK?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  stop?: string[];
  seed?: number;
  extraHeaders?: Record<string, string>;
}

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!isObj(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (/^(token|apiKey|api_key|secret)$/i.test(k) && typeof v === "string") {
      out[k] = v ? `••••${v.slice(-4)}` : "";
    } else if (isObj(v)) {
      out[k] = redact(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}
