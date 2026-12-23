// Config lives at <CADUCEUS_HOME or ~/.caduceus>/config.json.
// Secrets (discord token, provider api keys) can come from env vars; env always
// wins over the file so a shared config.json never has to hold a key.
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function resolveHome(override) {
  return override || process.env.CADUCEUS_HOME || join(homedir(), ".caduceus");
}

export function defaultConfig() {
  return {
    token: "",
    provider: {
      active: "omniroute",
      policy: "rotate", // "rotate" | "never-stop"
      order: ["omniroute", "openrouter", "openai", "ollama"],
      retry: { baseMs: 1000, maxMs: 60000 },
      providers: {
        omniroute: {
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

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

export function deepMerge(base, over) {
  if (!isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isObj(v) && isObj(base?.[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

export function configPath(home) {
  return join(home, "config.json");
}

export function loadConfig(home) {
  const file = configPath(home);
  let raw = {};
  if (existsSync(file)) {
    raw = JSON.parse(readFileSync(file, "utf8"));
  }
  return deepMerge(defaultConfig(), raw);
}

export function saveConfig(home, config) {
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

export function has(path, obj = {}) {
  let cur = obj;
  for (const key of path.split(".")) {
    if (!isObj(cur) || !(key in cur)) return false;
    cur = cur[key];
  }
  return true;
}

export function getPath(obj, path) {
  return path.split(".").reduce((cur, key) => (cur == null ? undefined : cur[key]), obj);
}

export function setPath(obj, path, value) {
  const keys = path.split(".");
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!isObj(cur[keys[i]])) cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
}

// Resolve the runnable provider settings, letting env vars override file values.
export function resolveProvider(config, name = config.provider.active) {
  const p = config.provider.providers?.[name];
  if (!p) return null;
  const envKey = process.env[`${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`];
  const envUrl = process.env[`${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_BASE_URL`];
  return {
    name,
    type: p.type || "openai-compat",
    baseUrl: (envUrl || p.baseUrl || "").replace(/\/+$/, ""),
    apiKey: envKey || p.apiKey || "",
    model: p.model || "",
    timeoutMs: Number(p.timeoutMs) || 120000,
    temperature: p.temperature,
  };
}

export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!isObj(value)) return value;
  const out = {};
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
