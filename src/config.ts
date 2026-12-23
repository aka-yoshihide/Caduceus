// Config lives at <CADUCEUS_HOME or ~/.caduceus>/config.json.
// Secrets (discord token, provider api keys) can come from env vars; env always
// wins over the file so a shared config.json never has to hold a key.
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface RetryOptions {
  baseMs?: number;
  maxMs?: number;
}

export interface ProviderConfig {
  type?: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  temperature?: number;
}

export interface McpServerConfig {
  enabled?: boolean;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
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
  bot: {
    prefix: string;
    respondToMention: boolean;
    respondToDMs: boolean;
    replyInThreads: boolean;
    ownerId: string;
  };
  autonomy: {
    enabled: boolean;
    tickSeconds: number;
    maxStepsPerMessage: number;
    historyLimit: number;
  };
  profiles: {
    enabled: boolean;
    maxActive: number;
    maxCallsPerMinute: number;
  };
  web: {
    enabled: boolean;
    search: { enabled: boolean };
  };
  mcp: { servers: Record<string, McpServerConfig> };
}

export function resolveHome(override?: string): string {
  return override || process.env.CADUCEUS_HOME || join(homedir(), ".caduceus");
}

export function defaultConfig(): CaduceusConfig {
  return {
    token: "",
    provider: {
      active: "custom",
      policy: "rotate", // "rotate" | "never-stop"
      order: ["custom", "openrouter", "openai", "ollama"],
      retry: { baseMs: 1000, maxMs: 60000 },
      providers: {
        custom: {
          type: "openai-compat",
          baseUrl: "",
          apiKey: "",
          model: "default",
          timeoutMs: 120000,
        },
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
    bot: {
      prefix: "c!",
      respondToMention: true,
      respondToDMs: true,
      replyInThreads: true,
      // When set, only this Discord user's DMs and mentions reach the bot.
      ownerId: "",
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
    },
    web: {
      enabled: true,
      search: { enabled: true },
    },
    mcp: {
      servers: {},
    },
  };
}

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
    temperature: p.temperature,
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
