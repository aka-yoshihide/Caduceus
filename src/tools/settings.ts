// Meta-bot tools: the model can read and change its own configuration live.
// Every catalogued setting in settings-schema.ts is writable except the
// Discord token (never readable or writable from chat). Validation runs
// against the catalog before the value touches app.config or disk.
import { getPath, setPath, saveConfig, redact, defaultConfig, DEFAULT_PROVIDER, type CaduceusConfig } from "../config.js";
import { listSettings, matchSettingSpec, validateSetting, defaultAtPath } from "../settings-schema.js";
import type { App } from "../types.js";
import type { ToolRegistry } from "./registry.js";

const isTokenPath = (p: string): boolean => p === "token" || /^token$/i.test(p);

function coerce(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (trimmed === "") return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function maskPath(path: string, value: unknown): unknown {
  if (/apiKey$/i.test(path) && typeof value === "string") return value ? `••••${value.slice(-4)}` : "";
  return value;
}

export function registerSettingsTools(registry: ToolRegistry, app: App): void {
  const writablePath = (path: unknown): { path: string; parsed: unknown } => {
    const p = String(path ?? "").trim();
    if (!p) throw new Error("path required");
    if (isTokenPath(p)) throw new Error("the discord token cannot be read or changed through tools");
    const spec = matchSettingSpec(p);
    if (!spec) throw new Error(`unknown setting path: ${p}. Use settings_list to see every path.`);
    return { path: p, parsed: undefined };
  };

  const applyOne = (path: string, raw: unknown): unknown => {
    const value = validateSetting(path, coerce(raw));
    if (path === "provider.active") {
      const names = Object.keys(app.config.provider.providers || {});
      if (!names.includes(value as string)) {
        throw new Error(`unknown provider "${String(value)}". Available: ${names.join(", ")}`);
      }
    }
    if (path === "provider.order") {
      const names = Object.keys(app.config.provider.providers || {});
      const unknown = (value as string[]).filter((n) => !names.includes(n));
      if (unknown.length) throw new Error(`provider.order references unknown providers: ${unknown.join(", ")}`);
    }
    setPath(app.config as unknown as Record<string, unknown>, path, value);
    return value;
  };

  registry
    .define("settings_list", {
      description:
        "List every Caduceus setting path with its type, range/values, live value and description. Optional prefix filters (e.g. 'reasoning', 'discord', 'provider.providers'). Secrets are masked.",
      parameters: {
        type: "object",
        properties: { prefix: { type: "string", description: "Optional dotted path prefix filter." } },
      },
      run: async (args) => {
        const prefix = String(args["prefix"] ?? "").trim();
        const all = listSettings(app.config);
        return {
          count: all.count,
          patterns: all.patterns,
          settings: all.settings.filter(
            (s) =>
              s.path !== "token" &&
              (!prefix || s.path === prefix || s.path.startsWith(prefix + ".")),
          ),
        };
      },
    })
    .define("settings_get", {
      description:
        "Read Caduceus's own configuration (secrets redacted). Pass a dotted path to read one value, e.g. 'provider.active', 'reasoning.perSecond', 'provider.providers.openai.model'.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Optional dotted path; omit for the full config." } },
      },
      run: async (args) => {
        const path = String(args["path"] ?? "").trim();
        if (!path) return redact(app.config);
        if (isTokenPath(path)) throw new Error("token is not readable");
        const value = getPath(app.config, path);
        return { path, value: maskPath(path, value) ?? null };
      },
    })
    .define("settings_set", {
      description:
        "Change a Caduceus setting live and persist it. Any path from settings_list is writable except token. Examples: provider.active='openrouter'; provider.policy='never-stop'; reasoning.perSecond=10; reasoning.truncateChars=500; bot.prefix='!'; autonomy.tickSeconds=15; profiles.maxCallsPerMinute=500; mcp.servers.fs.enabled=true; add a provider with provider_add.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Dotted config path." },
          value: { description: "New value (booleans/numbers/arrays/objects accepted raw or as JSON text)." },
        },
        required: ["path", "value"],
      },
      run: async (args) => {
        const { path } = writablePath(args["path"]);
        const saved = applyOne(path, args["value"]);
        saveConfig(app.home, app.config);
        app.onConfigChange?.(path);
        app.log.info(`settings_set ${path} = ${/apiKey$/i.test(path) ? "••••" : JSON.stringify(saved)}`);
        return { path, value: maskPath(path, saved), saved: true };
      },
    })
    .define("settings_set_many", {
      description:
        "Change several Caduceus settings in one call. All paths are validated before any is applied; then every value is saved and live-applied.",
      parameters: {
        type: "object",
        properties: {
          changes: {
            type: "array",
            description: "Array of {path, value} objects.",
            items: {
              type: "object",
              properties: { path: { type: "string" }, value: {} },
              required: ["path", "value"],
            },
          },
        },
        required: ["changes"],
      },
      run: async (args) => {
        const raw = args["changes"];
        const list = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (!Array.isArray(list) || !list.length) throw new Error("changes must be a non-empty array of {path, value}");
        const prepared = list.map((item) => {
          const { path } = writablePath((item as Record<string, unknown>)["path"]);
          const value = validateSetting(path, coerce((item as Record<string, unknown>)["value"]));
          if (path === "provider.active") {
            const names = Object.keys(app.config.provider.providers || {});
            if (!names.includes(value as string)) throw new Error(`unknown provider "${String(value)}". Available: ${names.join(", ")}`);
          }
          if (path === "provider.order") {
            const names = Object.keys(app.config.provider.providers || {});
            const unknown = (value as string[]).filter((n) => !names.includes(n));
            if (unknown.length) throw new Error(`provider.order references unknown providers: ${unknown.join(", ")}`);
          }
          return { path, value };
        });
        for (const { path, value } of prepared) setPath(app.config as unknown as Record<string, unknown>, path, value);
        saveConfig(app.home, app.config);
        for (const { path } of prepared) app.onConfigChange?.(path);
        return { updated: prepared.map((p) => ({ path: p.path, value: maskPath(p.path, p.value) })), saved: true };
      },
    })
    .define("settings_reset", {
      description: "Reset one setting back to its built-in default value, persist, and apply live.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      run: async (args) => {
        const path = String(args["path"] ?? "").trim();
        if (isTokenPath(path)) throw new Error("the discord token has no resettable value from chat");
        if (!matchSettingSpec(path)) throw new Error(`unknown setting path: ${path}`);
        const found = defaultAtPath(path);
        if (!found.found) {
          // Provider-specific fields default to undefined: remove the key.
          const fallback = defaultConfig();
          const exists = getPath(fallback, path) !== undefined;
          if (!exists) throw new Error(`no default recorded for ${path}`);
        }
        setPath(app.config as unknown as Record<string, unknown>, path, found.value);
        saveConfig(app.home, app.config);
        app.onConfigChange?.(path);
        return { path, value: maskPath(path, found.value), saved: true };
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
          ...DEFAULT_PROVIDER,
          type: "openai-compat",
          baseUrl: String(args["baseUrl"]).replace(/\/+$/, ""),
          apiKey: String(args["apiKey"] ?? ""),
          model: String(args["model"]),
        };
        if (!app.config.provider.order.includes(key)) app.config.provider.order.push(key);
        if (args["makeActive"]) app.config.provider.active = key;
        saveConfig(app.home, app.config);
        app.onConfigChange?.(`provider.providers.${key}`);
        return { provider: key, active: app.config.provider.active };
      },
    });
}