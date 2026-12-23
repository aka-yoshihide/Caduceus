// Meta-bot tools: the model can read and change its own configuration live.
// The token is never exposed, and only paths that make sense to change from
// chat are writable. Provider edits take effect on the next model call since
// the pool reads app.config directly.
import { getPath, setPath, saveConfig, redact, type CaduceusConfig } from "../config.js";
import type { App } from "../types.js";
import type { ToolRegistry } from "./registry.js";

const ALLOWED: RegExp[] = [
  /^provider\.active$/,
  /^provider\.policy$/,
  /^provider\.order$/,
  /^provider\.retry\.(baseMs|maxMs)$/,
  /^provider\.providers\.[a-zA-Z0-9_-]+\.(baseUrl|apiKey|model|timeoutMs|temperature)$/,
  /^bot\.(prefix|respondToMention|respondToDMs|replyInThreads)$/,
  /^autonomy\.(enabled|tickSeconds|maxStepsPerMessage|historyLimit)$/,
  /^profiles\.(enabled|maxActive|maxCallsPerMinute)$/,
  /^web\.(enabled|search\.enabled)$/,
  /^mcp\.servers\.[a-zA-Z0-9_-]+\.(enabled|command|args|cwd|env)$/,
];

function parseValue(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

export function registerSettingsTools(registry: ToolRegistry, app: App): void {
  const ensureAllowed = (path: unknown): string => {
    const p = String(path ?? "");
    if (!p) throw new Error("path required");
    if (/token$/i.test(p)) throw new Error("the discord token cannot be read or changed through tools");
    if (!ALLOWED.some((re) => re.test(p))) throw new Error(`path not writable from chat: ${p}`);
    return p;
  };

  registry
    .define("settings_get", {
      description:
        "Read Caduceus's own configuration (secrets redacted). Pass a dotted path to read one value, e.g. 'provider.active', 'provider.providers.openai.model', 'autonomy.tickSeconds'.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Optional dotted path; omit for the full config." } },
      },
      run: async (args) => {
        const path = String(args["path"] ?? "");
        if (!path) return redact(app.config);
        if (String(path).startsWith("token") || /\.token$/i.test(String(path))) throw new Error("token is not readable");
        const value = getPath(app.config, path);
        const masked = /apiKey$/i.test(path) ? (value ? `••••${String(value).slice(-4)}` : "") : value;
        return { path, value: masked === undefined ? null : masked };
      },
    })
    .define("settings_set", {
      description:
        "Change a Caduceus setting live and persist it. Examples: set provider.active to 'openrouter'; provider.policy to 'never-stop'; provider.providers.openai.model to 'gpt-4o-mini'; bot.prefix to '!'; autonomy.tickSeconds to 15. Boolean/number/JSON values are parsed automatically.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Dotted config path." },
          value: { description: "New value (string; booleans/numbers/JSON parsed if valid)." },
        },
        required: ["path", "value"],
      },
      run: async (args) => {
        const path = ensureAllowed(args["path"]);
        const parsed = parseValue(args["value"]);
        // Guardrail: switching active provider to a name that doesn't exist
        // would silently kill model calls — reject with the available names.
        if (path === "provider.active") {
          const names = Object.keys(app.config.provider.providers || {});
          if (!names.includes(parsed as string)) {
            throw new Error(`unknown provider "${String(parsed)}". Available: ${names.join(", ")}`);
          }
        }
        if (path === "provider.policy" && !["rotate", "never-stop"].includes(parsed as string)) {
          throw new Error("provider.policy must be 'rotate' or 'never-stop'");
        }
        setPath(app.config as unknown as Record<string, unknown>, path, parsed);
        saveConfig(app.home, app.config);
        app.onConfigChange?.(path);
        app.log.info(`settings_set ${path} = ${/apiKey$/i.test(path) ? "••••" : JSON.stringify(parsed)}`);
        return { path, value: /apiKey$/i.test(path) ? "••••" : parsed, saved: true };
      },
    })
    .define("provider_add", {
      description:
        "Add or update an OpenAI-compatible model provider (name, baseUrl, apiKey, model). Optionally switch to it immediately with makeActive=true.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Provider key, e.g. 'deepseek'." },
          baseUrl: { type: "string", description: "Base URL ending at /v1, e.g. https://api.deepseek.com/v1" },
          apiKey: { type: "string" },
          model: { type: "string" },
          makeActive: { type: "boolean" },
        },
        required: ["name", "baseUrl", "model"],
      },
      run: async (args) => {
        const key = String(args["name"]).toLowerCase().replace(/[^a-z0-9_-]/g, "");
        if (!key) throw new Error("invalid provider name");
        app.config.provider.providers[key] = {
          type: "openai-compat",
          baseUrl: String(args["baseUrl"]).replace(/\/+$/, ""),
          apiKey: String(args["apiKey"] ?? ""),
          model: String(args["model"]),
          timeoutMs: 120000,
        };
        if (!app.config.provider.order.includes(key)) app.config.provider.order.push(key);
        if (args["makeActive"]) app.config.provider.active = key;
        saveConfig(app.home, app.config);
        app.onConfigChange?.(`provider.providers.${key}`);
        return { provider: key, active: app.config.provider.active };
      },
    });
}
