// Command line interface.
//   caduceus start      first-run wizard (provider, then token) then run the bot
//   caduceus setup      wizard only
//   caduceus status     config + profile summary
//   caduceus invite     print the OAuth2 invite URL
//   caduceus provider … manage model providers and policy
//   caduceus profile …  list / show / delete profiles on disk
//   caduceus mcp …      list / enable / disable / add MCP servers
//   caduceus doctor     environment and config health checks
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import {
  loadConfig,
  saveConfig,
  resolveHome,
  resolveProvider,
  configPath,
  redact,
  type CaduceusConfig,
} from "./config.js";
import { createApp, inviteUrl } from "./app.js";
import { log } from "./logger.js";
import { ProfileStore } from "./profiles/store.js";

const VERSION = "0.1.0";

function flag(args: string[], name: string): string | boolean | null {
  const i = args.indexOf(name);
  if (i === -1) return null;
  const v = args[i + 1];
  args.splice(i, v && !v.startsWith("--") ? 2 : 1);
  return v && !v.startsWith("--") ? v : true;
}

function positional(args: string[]): string[] {
  return args.filter((a) => !a.startsWith("--"));
}

function clientIdFromToken(token: string): string | null {
  try {
    const first = String(token).split(".")[0];
    const decoded = Buffer.from(first, "base64").toString("utf8");
    return /^\d{15,25}$/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function createPrompter() {
  const isTTY = Boolean(process.stdin.isTTY);
  // Non-TTY (piped stdin): readline emits 'line' for every line as soon as
  // the chunk arrives, before the next question is asked. Queue lines and
  // resolve questions from the queue so piped wizard input never gets lost.
  let rl: ReturnType<typeof createInterface> | null = null;
  const pending: ((v: string) => void)[] = [];
  const queued: string[] = [];
  const ensurePipe = () => {
    if (rl) return rl;
    rl = createInterface({ input: process.stdin, terminal: false });
    rl.on("line", (line: string) => {
      const value = String(line).trim();
      const next = pending.shift();
      if (next) next(value);
      else queued.push(value);
    });
    rl.on("close", () => {
      while (pending.length) {
        const next = pending.shift();
        if (next) next("");
      }
    });
    return rl;
  };
  const askPiped = (question: string) => {
    ensurePipe();
    process.stdout.write(question);
    if (queued.length) {
      process.stdout.write("\n");
      return Promise.resolve(queued.shift()!);
    }
    return new Promise<string>((resolve) => pending.push(resolve));
  };

  const ask = (question: string): Promise<string> => {
    if (!isTTY) return askPiped(question);
    return new Promise((resolve) => {
      const r = createInterface({ input: process.stdin, output: process.stdout });
      r.question(question, (answer: string) => {
        r.close();
        resolve(String(answer).trim());
      });
    });
  };

  const askHidden = (question: string): Promise<string> => {
    if (!isTTY) return ask(question);
    return new Promise((resolve) => {
      const stdin = process.stdin;
      const stdout = process.stdout;
      stdout.write(question);
      const wasRaw = stdin.isRaw;
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding("utf8");
      let value = "";
      const cleanup = () => {
        stdin.off("data", onData);
        stdin.setRawMode(Boolean(wasRaw));
        stdin.pause();
      };
      const onData = (ch: string) => {
        for (const c of ch) {
          if (c === "\u0003") {
            cleanup();
            stdout.write("\n");
            process.exit(130);
          }
          if (c === "\r" || c === "\n") {
            cleanup();
            stdout.write("\n");
            resolve(value);
            return;
          }
          if (c === "\u007f" || c === "\b") {
            if (value) {
              value = value.slice(0, -1);
              stdout.write("\b \b");
            }
            continue;
          }
          if (c >= " ") {
            value += c;
            stdout.write("*");
          }
        }
      };
      stdin.on("data", onData);
    });
  };

  const close = () => {
    if (rl) rl.close();
    rl = null;
  };

  return { ask, askHidden, close };
}

async function wizardProvider(p: ReturnType<typeof createPrompter>, config: CaduceusConfig): Promise<void> {
  const providers = config.provider.providers;
  const current = config.provider.active || Object.keys(providers)[0] || "custom";
  console.log("");
  console.log("Model provider — any OpenAI-compatible endpoint.");
  console.log("");
  let name = "";
  for (;;) {
    const answer = (await p.ask(`Provider name (${Object.keys(providers).join(", ")}) [${current}]: `)).trim();
    name = answer || current;
    if (/^[A-Za-z0-9_-]+$/.test(name)) break;
    console.log("Use letters, digits, dashes or underscores.");
  }
  if (!providers[name]) {
    providers[name] = { type: "openai-compat", baseUrl: "", apiKey: "", model: "default", timeoutMs: 120000 };
  }
  const entry = providers[name];
  let baseUrl = "";
  for (;;) {
    baseUrl = (await p.ask(`Base URL${entry.baseUrl ? ` [${entry.baseUrl}]` : ""}: `)).trim() || entry.baseUrl;
    if (/^https?:\/\/\S+$/i.test(baseUrl)) break;
    console.log("Base URL must start with http:// or https://");
  }
  entry.baseUrl = baseUrl;
  const key = (
    await p.askHidden(`API key${entry.apiKey ? " (leave blank to keep saved key)" : ""} (input hidden): `)
  ).trim();
  if (key) entry.apiKey = key;
  const model = (await p.ask(`Model [${entry.model || "default"}]: `)).trim();
  if (model) entry.model = model;
  config.provider.active = name;
  if (!config.provider.order.includes(name)) config.provider.order.unshift(name);
}

async function wizard(home: string) {
  const p = createPrompter();
  try {
    let config = loadConfig(home);
    console.log("");
    console.log("Caduceus first-run setup");
    await wizardProvider(p, config);
    saveConfig(home, config);
    console.log(`Provider "${config.provider.active}" saved to ${configPath(home)}`);

    let replaceToken = true;
    if (config.token) {
      const keep = await p.ask("A Discord bot token is already saved. Replace it? [y/N] ");
      replaceToken = /^y/i.test(keep);
    }
    if (replaceToken) {
      console.log("");
      console.log("Create an application at https://discord.com/developers/applications");
      console.log("→ Bot → Reset Token → copy the token, then paste it here.");
      console.log("");

      let token = "";
      for (;;) {
        token = (await p.askHidden("Discord bot token (input hidden): ")).trim();
        if (!token) {
          console.log("Nothing entered. Try again.");
          continue;
        }
        if (!/^[A-Za-z0-9_.-]{20,}$/.test(token)) {
          console.log("That does not look like a Discord bot token. Try again.");
          continue;
        }
        const masked = token.slice(0, 6) + "…" + token.slice(-4);
        const ok = await p.ask(`Save token ${masked} to ${configPath(home)}? [Y/n] `);
        if (/^n/i.test(ok)) {
          console.log("Not saved. Paste again.");
          continue;
        }
        break;
      }

      config.token = token;
      saveConfig(home, config);
      console.log(`Saved to ${configPath(home)}`);
      const id = clientIdFromToken(token);
      if (id) {
        console.log("");
        console.log("Invite Caduceus to your server with this link:");
        console.log(inviteUrl(id));
        console.log("");
      }
    }

    if (!config.bot.ownerId) {
      console.log("");
      console.log("Your Discord user ID restricts the bot to your DMs and mentions.");
      console.log("Discord → Settings → Advanced → Developer Mode on, right-click your name → Copy User ID.");
      for (;;) {
        const answer = (await p.ask("Your Discord user ID (leave blank to allow anyone): ")).trim();
        if (!answer) break;
        if (!/^\d{15,25}$/.test(answer)) {
          console.log("A user ID is 15–25 digits.");
          continue;
        }
        config.bot.ownerId = answer;
        saveConfig(home, config);
        console.log(`Owner set to ${answer}`);
        break;
      }
    }
    return config;
  } finally {
    p.close();
  }
}

function providerHint(config: ReturnType<typeof loadConfig>) {
  const st = resolveProvider(config);
  if (!st) return;
  if (!st.baseUrl) {
    console.log("");
    console.log(`Provider "${st.name}" has no baseUrl set yet.`);
    console.log("Set it once (any OpenAI-compatible endpoint works):");
    console.log(`  caduceus provider set ${st.name} --base-url https://your-router/v1 --api-key <key> --model <model>`);
    console.log(`or use a preset:  caduceus provider use openrouter   (or openai, ollama)`);
    console.log(`or env vars:      ${st.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_BASE_URL / ${st.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`);
  } else if (!st.apiKey && st.name !== "ollama") {
    console.log(`Provider "${st.name}" has no api key. Set with: caduceus provider set ${st.name} --api-key <key>`);
  }
}

async function cmdStart(args: string[], home: string) {
  let config = loadConfig(home);
  if (!config.token || flag(args.slice(), "--setup") === true) {
    config = await wizard(home);
  }
  providerHint(config);

  const app = createApp({ home, log });
  app.onReady = (client) => {
    if (client.guilds.cache.size === 0) {
      const id = client.user?.id || clientIdFromToken(app.config.token);
      if (id) {
        console.log("");
        console.log("Not in any server yet. Invite link:");
        console.log(inviteUrl(id));
        console.log("");
      }
    }
  };

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log("\nStopping Caduceus…");
    try {
      await app.stop();
    } catch {
      /* best effort */
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await app.start();
  console.log("Caduceus is running. Press Ctrl+C to stop.");
  // Keep alive even if no handles are ref'd.
  setInterval(() => {}, 1 << 30);
}

async function cmdDoctor(home: string) {
  const config = loadConfig(home);
  const checks: { name: string; ok: boolean; detail?: string }[] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

  add("node version", Number(process.versions.node.split(".")[0]) >= 20, process.versions.node);
  add("discord token", Boolean(config.token), config.token ? `saved (${config.token.slice(0, 6)}…)` : "missing — run caduceus setup");
  add(
    "owner id",
    true,
    config.bot.ownerId ? `set (${config.bot.ownerId}) — only this user's DMs/mentions` : "unset — anyone can DM or mention",
  );
  const st = resolveProvider(config);
  add("provider baseUrl", Boolean(st?.baseUrl), st?.baseUrl || `unset (${st?.name})`);
  add("provider apiKey", Boolean(st?.apiKey), st?.apiKey ? "present" : "missing");
  add("provider model", Boolean(st?.model), st?.model || "unset");

  // Live check of the configured provider.
  if (st?.baseUrl) {
    try {
      const res = await fetch(`${st.baseUrl}/models`, {
        headers: { authorization: `Bearer ${st.apiKey || "none"}` },
        signal: AbortSignal.timeout(8000),
      });
      add("provider reachable", res.status < 500, `GET /models → HTTP ${res.status}`);
    } catch (err) {
      add("provider reachable", false, (err as Error)?.message ?? "fetch failed");
    }
  }

  const store = new ProfileStore(`${home}/profiles`);
  const profiles = store.list();
  let broken = 0;
  for (const p of profiles) {
    try {
      const { validateProfileCode } = await import("./profiles/store.js");
      validateProfileCode(p.codeLength ? store.get(p.slug)!.code : "");
    } catch {
      broken++;
    }
  }
  add("profiles", broken === 0, `${profiles.length} on disk${broken ? `, ${broken} broken` : ""}`);

  const mcpServers = config.mcp?.servers || {};
  add("mcp servers", true, Object.keys(mcpServers).length ? Object.keys(mcpServers).join(", ") : "none configured");

  try {
    // cli.js lives in dist/src (built) or src (source); package.json is two
    // levels up in both cases relative to the project root.
    const candidates = ["../../package.json", "../package.json"];
    let pkg: { name: string; version: string } | null = null;
    for (const rel of candidates) {
      try {
        pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
        break;
      } catch {
        /* try next */
      }
    }
    if (!pkg) throw new Error("not found");
    add("package", pkg.name === "caduceus", `${pkg.name}@${pkg.version}`);
  } catch {
    add("package", false, "package.json unreadable");
  }

  console.log(`Caduceus doctor — home ${home}`);
  for (const c of checks) console.log(`  ${c.ok ? "✓" : "✗"} ${c.name.padEnd(20)} ${c.detail ?? ""}`);
  const failed = checks.filter((c) => !c.ok);
  console.log(failed.length ? `\n${failed.length} check(s) failed.` : "\nAll checks passed.");
  if (failed.length) process.exitCode = 1;
}

function cmdProvider(args: string[], home: string) {
  const config = loadConfig(home);
  const [sub, name] = positional(args);
  const subL = (sub || "list").toLowerCase();
  if (subL === "list") {
    for (const n of Object.keys(config.provider.providers)) {
      const p = config.provider.providers[n];
      const active = n === config.provider.active ? "*" : " ";
      console.log(`${active} ${n.padEnd(12)} model=${p.model || "unset"} baseUrl=${p.baseUrl || "unset"} key=${p.apiKey ? "set" : "unset"}`);
    }
    console.log(`policy: ${config.provider.policy}   order: ${config.provider.order.join(" → ")}`);
    return;
  }
  if (subL === "use") {
    if (!name || !config.provider.providers[name]) {
      console.error(`unknown provider. Available: ${Object.keys(config.provider.providers).join(", ")}`);
      process.exitCode = 1;
      return;
    }
    config.provider.active = name;
    saveConfig(home, config);
    console.log(`active provider → ${name}`);
    return;
  }
  if (subL === "policy") {
    if (name !== "rotate" && name !== "never-stop") {
      console.error("usage: caduceus provider policy <rotate|never-stop>");
      process.exitCode = 1;
      return;
    }
    config.provider.policy = name;
    saveConfig(home, config);
    console.log(`provider policy → ${name}`);
    return;
  }
  if (subL === "set") {
    if (!name) {
      console.error("usage: caduceus provider set <name> --base-url <url> --api-key <key> --model <model>");
      process.exitCode = 1;
      return;
    }
    const rest = args.filter((a) => a !== "set" && a !== name);
    const baseUrl = flag(rest, "--base-url");
    const apiKey = flag(rest, "--api-key");
    const model = flag(rest, "--model");
    if (typeof baseUrl !== "string" && typeof apiKey !== "string" && typeof model !== "string") {
      console.error("nothing to set — pass --base-url, --api-key and/or --model");
      process.exitCode = 1;
      return;
    }
    const key = name.toLowerCase();
    const existing = config.provider.providers[key] || { type: "openai-compat", baseUrl: "", apiKey: "", model: "", timeoutMs: 120000 };
    if (typeof baseUrl === "string") existing.baseUrl = baseUrl.replace(/\/+$/, "");
    if (typeof apiKey === "string") existing.apiKey = apiKey;
    if (typeof model === "string") existing.model = model;
    config.provider.providers[key] = existing;
    if (!config.provider.order.includes(key)) config.provider.order.push(key);
    saveConfig(home, config);
    console.log(`provider ${key} updated (model=${existing.model || "unset"} baseUrl=${existing.baseUrl || "unset"} key=${existing.apiKey ? "set" : "unset"})`);
    return;
  }
  console.error("usage: caduceus provider list|use <name>|policy <rotate|never-stop>|set <name> --base-url --api-key --model");
  process.exitCode = 1;
}

function cmdProfile(args: string[], home: string) {
  const store = new ProfileStore(`${home}/profiles`);
  const [sub, name] = positional(args);
  const subL = (sub || "list").toLowerCase();
  if (subL === "list") {
    const list = store.list();
    if (!list.length) return console.log("no profiles on disk");
    for (const p of list) console.log(`${p.persistent ? "*" : " "} ${p.slug.padEnd(20)} ${String(p.codeLength).padStart(5)}b  ${p.description || ""}`);
    return;
  }
  if (subL === "show") {
    const p = name ? store.get(name) : null;
    if (!p) {
      console.error(`profile not found: ${name}`);
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify({ name: p.name, description: p.description, persistent: p.persistent, updatedAt: p.updatedAt }, null, 2));
    console.log("--- code ---");
    console.log(p.code);
    return;
  }
  if (subL === "delete") {
    const r = store.remove(name ?? "");
    console.log(`removed ${r.removed}`);
    return;
  }
  console.error("usage: caduceus profile list|show <name>|delete <name>");
  process.exitCode = 1;
}

function cmdMcp(args: string[], home: string) {
  const config = loadConfig(home);
  config.mcp ||= { servers: {}, requestTimeoutMs: 60000 };
  const [sub, name] = positional(args);
  const subL = (sub || "list").toLowerCase();
  if (subL === "list") {
    const entries = Object.entries(config.mcp.servers || {});
    if (!entries.length) return console.log("no mcp servers configured. Add one: caduceus mcp add <name> --command <cmd> --args a,b");
    for (const [n, s] of entries) {
      console.log(`${s.enabled === false ? " " : "*"} ${n.padEnd(16)} ${s.command} ${(s.args || []).join(" ")}`);
    }
    return;
  }
  if (subL === "enable" || subL === "disable") {
    const server = name ? config.mcp.servers[name] : undefined;
    if (!server) {
      console.error(`unknown mcp server: ${name}`);
      process.exitCode = 1;
      return;
    }
    server.enabled = subL === "enable";
    saveConfig(home, config);
    console.log(`mcp ${name} ${server.enabled ? "enabled" : "disabled"}`);
    return;
  }
  if (subL === "add") {
    const rest = args.filter((a) => a !== "add" && a !== name);
    const command = flag(rest, "--command");
    const argStr = flag(rest, "--args");
    const envStr = flag(rest, "--env");
    if (!name || typeof command !== "string") {
      console.error("usage: caduceus mcp add <name> --command <cmd> [--args \"a,b,c\"] [--env \"K=V,K2=V2\"]");
      process.exitCode = 1;
      return;
    }
    const env: Record<string, string> = {};
    if (typeof envStr === "string") {
      for (const pair of envStr.split(",")) {
        const i = pair.indexOf("=");
        if (i > 0) env[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
      }
    }
    config.mcp.servers[name] = {
      enabled: true,
      command,
      args: typeof argStr === "string" ? argStr.split(",").map((s) => s.trim()).filter(Boolean) : [],
      env,
    };
    saveConfig(home, config);
    console.log(`mcp server ${name} added`);
    return;
  }
  console.error("usage: caduceus mcp list|enable <name>|disable <name>|add <name> --command <cmd> [--args a,b]");
  process.exitCode = 1;
}

function cmdInvite(home: string) {
  const config = loadConfig(home);
  const id = clientIdFromToken(config.token);
  if (!id) {
    console.error("no saved token — run caduceus setup first");
    process.exitCode = 1;
    return;
  }
  console.log(inviteUrl(id));
}

function printHelp() {
  console.log(`Caduceus ${VERSION} — configurable Discord bot with self-editing profiles

Usage: caduceus <command> [options]

Commands:
  start                          Run Caduceus (first-run asks for provider, token, user id)
  setup                          Run the setup wizard (provider, token, user id)
  status                         Show home, config summary, profiles
  invite                         Print the OAuth2 invite link for the saved token
  provider list                  List model providers and policy
  provider use <name>            Set the active provider
  provider policy <rotate|never-stop>
  provider set <name> [--base-url <url>] [--api-key <key>] [--model <model>]
  profile list|show <name>|delete <name>
  mcp list|enable <name>|disable <name>|add <name> --command <cmd> [--args a,b]
  doctor                         Environment and config health checks
  version                        Print version

Global option: --home <dir> (default $CADUCEUS_HOME or ~/.caduceus)
`);
}

export async function main(argv: string[]) {
  const raw = [...argv];
  let finalHome = resolveHome();
  const homeIdx = raw.indexOf("--home");
  if (homeIdx !== -1 && raw[homeIdx + 1] && !raw[homeIdx + 1].startsWith("--")) {
    finalHome = resolveHome(raw[homeIdx + 1]);
    raw.splice(homeIdx, 2);
  }
  const args = raw;

  const cmd = (positional(args)[0] || "help").toLowerCase();

  switch (cmd) {
    case "start":
      return cmdStart(args.slice(1), finalHome);
    case "setup":
      await wizard(finalHome);
      providerHint(loadConfig(finalHome));
      return;
    case "status": {
      const config = loadConfig(finalHome);
      console.log(`home: ${finalHome}`);
      console.log(`token: ${config.token ? "saved" : "missing"}`);
      console.log(`provider: ${config.provider.active} (policy ${config.provider.policy})`);
      const store = new ProfileStore(`${finalHome}/profiles`);
      const ps = store.list();
      console.log(`profiles: ${ps.length} on disk${ps.length ? " — " + ps.map((p) => `${p.slug}${p.persistent ? "*" : ""}`).join(", ") : ""}`);
      console.log(`config: ${configPath(finalHome)}`);
      return;
    }
    case "invite":
      return cmdInvite(finalHome);
    case "provider":
      return cmdProvider(args.slice(1), finalHome);
    case "profile":
      return cmdProfile(args.slice(1), finalHome);
    case "mcp":
      return cmdMcp(args.slice(1), finalHome);
    case "doctor":
      return cmdDoctor(finalHome);
    case "version":
      console.log(VERSION);
      return;
    case "config": {
      const config = loadConfig(finalHome);
      console.log(JSON.stringify(redact(config), null, 2));
      return;
    }
    case "help":
    default:
      printHelp();
  }
}
