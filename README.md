# Caduceus

A Discord bot that runs itself.

Caduceus is a self-hosted Discord agent. It moderates and manages a server on its own, watches chat overnight through profiles it writes itself, changes its own settings when you ask it to in plain language, routes between model providers however you configure, and calls external tools — web search, URL fetch, and any MCP server you plug in.

```bash
caduceus start
# paste your Discord bot token, confirm, done
```

---

## Get started

**Requirements:** Node.js 20 or newer, a Discord bot application.

1. Create an application at <https://discord.com/developers/applications> → **Bot** → **Reset Token** → copy the token.
2. Under **Bot → Privileged Gateway Intents**, enable **Message Content Intent** (and Server Members Intent is optional but recommended for member tools).
3. Install and run:

```bash
git clone https://github.com/aka-yoshihide/Caduceus.git
cd Caduceus
npm install
npm link            # gives you the `caduceus` command (or run: node bin/caduceus.js)
caduceus start
```

On first run Caduceus asks for the bot token, shows it masked, asks you to confirm, saves it to `~/.caduceus/config.json`, and prints an invite link. After that `caduceus start` just starts the bot.

4. Invite it to your server with the printed link (or run `caduceus invite`).
5. Give it a model provider (one command, any OpenAI-compatible endpoint):

```bash
# Omniroute (default preset, set your endpoint once)
caduceus provider set omniroute --base-url https://your-router/v1 --api-key <key> --model <model>

# or a built-in preset
caduceus provider use openrouter && caduceus provider set openrouter --api-key <key>

# or key via environment variable, no file writes:
#   OPENROUTER_API_KEY=... caduceus provider use openrouter
```

Then mention the bot in Discord (or prefix with `c!`) and talk to it normally.

```bash
caduceus doctor     # checks node, token, provider reachability, profiles, mcp
```

---

## How it works

```
Discord message ──► profiles.onMessage()  (immediate, no polling)
       │
       └──► mention / prefix / DM ──► Agent loop
                                        │  system prompt + channel history
                                        ▼
                                 ProviderPool.chat()
                    rotate: active → next → ring retry
                    never-stop: active only, retry forever
                                        │
                                        ▼
                                 tool_calls ──► ToolRegistry
                                        │       discord_* | web_* | settings_*
                                        │       profile_* | schedule_* | mcp__*
                                        └──► results back to model ──► final reply
```

**Providers.** Every provider is OpenAI-compatible (`/chat/completions`). The pool has two policies:

- `rotate` (default) — try the active provider, on failure cool it down and move through `provider.order`. When the whole ring is on cooldown, it waits for the earliest one and starts again. Rate limits, 5xx and network errors never reach the caller.
- `never-stop` — stay on the active provider and retry forever with exponential backoff and jitter, including on 429. The switch is live: `c!provider policy never-stop` or `settings_set`.

**Profiles.** A profile is a small piece of JavaScript the bot writes for itself. On disk it is `~/.caduceus/profiles/<name>/index.js` plus `profile.json` and `state.json`. It runs in a fresh `node:vm` context with code generation disabled and no `process`, `require`, `import`, `fs` or `fetch`. Its entire surface is one `ctx` object passed as an argument:

```js
// body of an async function (ctx) => { ... }
ctx.onMessage(async (msg) => {
  // msg: { id, content, channelId, guildId, authorId, authorName, isBot, createdAt }
  if (msg.isBot) return;
  if (/free\s+nitro/i.test(msg.content)) {
    await ctx.tools.discord_delete_message({ channelId: msg.channelId, messageId: msg.id, reason: "scam" });
    await ctx.tools.discord_timeout_member({ guildId: msg.guildId, userId: msg.authorId, minutes: 60, reason: "scam" });
  }
});

ctx.every(300, async () => {
  // timer; cleared on deactivate. Or use ctx.onTick() for the autonomy cadence.
});

// Also on ctx:
//   await ctx.tools.<anyTool>(args)  call any Caduceus tool (see tool list below)
//   ctx.state.get(key) / ctx.state.set(key, value)   persistent across restarts
//   await ctx.ask(prompt)            one-shot model call, returns text
//   await ctx.agent(task)            sub-agent with every tool, returns final text
//   ctx.log(...args)
```

The model manages profiles with tools: `profile_create`, `profile_update`, `profile_delete`, `profile_merge` (concatenates source code into a target), `profile_activate`, `profile_deactivate`, `profile_list`, `profile_get`, `profile_test`, `profile_template`. Profiles flagged `persistent` re-activate on every boot — that is how an overnight watchdog survives a restart.

**Autonomy.** Two mechanisms, both on by default:

- Every incoming message fans out to active profiles immediately — a profile written to watch chat reacts on the message, no polling delay.
- A tick loop (default every 30s, `autonomy.tickSeconds`) fires every `ctx.onTick` handler and the scheduler runs any `schedule_add` prompts, optionally posting results to a channel.

**Tools.** Registered by category; the system prompt lists what is available live, including MCP tools:

| group | tools |
| --- | --- |
| Discord | `discord_list_guilds`, `discord_guild_info`, `discord_list_channels`, `discord_get_messages`, `discord_send_message`, `discord_edit_message`, `discord_delete_message`, `discord_add_reaction`, `discord_list_roles`, `discord_create_role`, `discord_add_role`, `discord_remove_role`, `discord_list_members`, `discord_member_info`, `discord_timeout_member`, `discord_kick_member`, `discord_create_channel`, `discord_delete_channel`, `discord_rename_channel`, `discord_send_dm` |
| Web | `web_search` (DuckDuckGo HTML endpoint, no key), `fetch_url` (HTML stripped) |
| Self-config | `settings_get`, `settings_set`, `provider_add` |
| Profiles | `profile_list`, `profile_get`, `profile_create`, `profile_template`, `profile_update`, `profile_delete`, `profile_merge`, `profile_activate`, `profile_deactivate`, `profile_test` |
| Schedules | `schedule_add`, `schedule_list`, `schedule_remove` |
| MCP | `mcp__<server>__<tool>` for every tool an enabled connected server advertises |

**MCP.** Configure stdio servers in `~/.caduceus/config.json` under `mcp.servers`, or with the CLI:

```bash
caduceus mcp add fs --command npx --args -y,@modelcontextprotocol/server-filesystem,C:\data
caduceus mcp disable fs
```

Each server's tools are registered into the same registry the agent and profiles use. Toggling `mcp.servers.<name>.enabled` from chat via `settings_set` reconnects that server live.

**Files** (under `~/.caduceus/` or `$CADUCEUS_HOME`):

```
config.json            token, providers, policy, bot, autonomy, web, mcp
profiles/<name>/       profile.json, index.js, state.json
schedules.json         scheduled prompts
```

---

## How to use

Talk to Caduceus by mentioning it, DMing it, or prefixing with `c!`. Anything that is not a built-in command goes to the model.

**Server management — plain language**

- "Clean up #general — delete anything older than a week that has no replies."
- "Make a role called Regular for people who joined over a month ago and aren't bots."
- "Create a #rules channel and post a short rule list."
- "This member is spamming invite links, time them out for an hour."

**Change the bot itself**

- "Switch your model provider to openrouter / use `never-stop` policy from now on."
- "Show me your settings." / "Change your prefix to `!`."
- "Set your autonomy tick to 15 seconds."

The same operations work even when the model is down, via built-ins:

```
c!status
c!profiles
c!settings
c!provider list | use <name> | policy <rotate|never-stop>
c!help
```

**Profiles — write its own code**

- "Make a profile that deletes scam links and times out accounts younger than a week. Activate it and keep it persistent."
- "Merge the link-filter profile into the watchdog profile and delete the old one."
- "Show me the watchdog profile's code and add a check for repeated caps spam."

**Overnight watch**

Ask for a profile (persistent, activated) or a schedule. Example: *"Run overnight. Watch #general and #support: remove scam links, warn on harassment, and every hour post a summary in #mod-log."* The model creates an `onMessage` handler plus an `every(...)` or `schedule_add` timer; profiles keep running across restarts; the tick loop keeps them alive.

**CLI reference**

```
caduceus start                      run the bot (asks for the token on first run)
caduceus setup                      token wizard only
caduceus status                     home, token present, provider, profiles
caduceus invite                     print the OAuth2 invite link
caduceus provider list              providers + policy + order
caduceus provider use <name>        set active provider
caduceus provider policy <rotate|never-stop>
caduceus provider set <name> --base-url <url> --api-key <key> --model <model>
caduceus profile list|show <name>|delete <name>
caduceus mcp list|enable <name>|disable <name>|add <name> --command <cmd> [--args a,b] [--env K=V]
caduceus doctor                     health checks
caduceus config                     print redacted config
```

**Config example** (`~/.caduceus/config.json`; env vars override keys):

```json
{
  "token": "",
  "provider": {
    "active": "omniroute",
    "policy": "rotate",
    "order": ["omniroute", "openrouter", "openai", "ollama"],
    "retry": { "baseMs": 1000, "maxMs": 60000 },
    "providers": {
      "omniroute": { "type": "openai-compat", "baseUrl": "https://your-router/v1", "apiKey": "", "model": "your-model", "timeoutMs": 120000 },
      "openrouter": { "type": "openai-compat", "baseUrl": "https://openrouter.ai/api/v1", "apiKey": "", "model": "openai/gpt-4o-mini", "timeoutMs": 120000 }
    }
  },
  "bot": { "prefix": "c!", "respondToMention": true, "respondToDMs": true },
  "autonomy": { "enabled": true, "tickSeconds": 30, "maxStepsPerMessage": 12, "historyLimit": 24 },
  "profiles": { "enabled": true, "maxActive": 8, "maxCallsPerMinute": 120 },
  "web": { "enabled": true, "search": { "enabled": true } },
  "mcp": { "servers": {} }
}
```

Environment variables: `<PROVIDER>_BASE_URL` and `<PROVIDER>_API_KEY` override the matching provider entry (e.g. `OPENROUTER_API_KEY`, `OMNIROUTE_BASE_URL`).

---

## Permission

**You can run Caduceus in any Discord server, for public use, with no credit required.** No attribution in your server, bot bio, README, or anywhere else. Fork it, rebrand it, modify it, run it commercially, host it for others — the MIT License below grants it.

The only requirement is the ordinary MIT one: redistributing the source (or a substantial portion of it) keeps the license notice. Running the bot does not.

Caduceus acts with the permissions you grant its Discord role. When inviting with Administrator (`caduceus invite`) it can do anything your server allows; if you want a narrower role, use the non-admin scopes or remove permissions from the role — actions it lacks permission for return tool errors the model sees and reports.

---

## Contributing

Issues and pull requests are welcome.

- Fork, branch, make the change, open a PR against `main`.
- Run `npm run check` (syntax check) and `npm test` (offline self-test: mock provider, agent loop, sandbox, profiles, settings) before pushing.
- Keep the style of the codebase: ESM, no build step, one dependency (`discord.js`), comments explain *why*.
- New tools: register in `src/tools/`, add a short description the model can act on, return JSON-serializable results, add a line to the README's tool table.
- New provider behavior belongs in `src/providers/`.
- Roles, channel, moderation and other server actions go through `src/tools/discord.js` so profiles and agent share one surface.
- Do not weaken the settings tool path allowlist or expose the token to tools.

---

## Building

There is no compile step. The source is plain ES modules.

```bash
git clone https://github.com/aka-yoshihide/Caduceus.git
cd Caduceus
npm install
npm link          # exposes the `caduceus` binary
npm run check     # node --check across bin/, src/, scripts/
npm test          # offline self-test
caduceus --help
```

To run without linking: `node bin/caduceus.js start`.

Package layout:

```
bin/caduceus.js           entrypoint
src/cli.js                CLI, token wizard, subcommands
src/app.js                wiring: config, pool, registry, profiles, scheduler, MCP
src/config.js             defaults, merge, redaction, env overrides
src/agent/agent.js        tool-call loop + channel history
src/agent/prompt.js       live system prompt (tools, profiles, config)
src/providers/            OpenAI-compatible client + rotate/never-stop pool
src/tools/                registry + discord, web, settings, profiles, schedule
src/profiles/             store, vm sandbox, runtime (activation, dispatch)
src/mcp/client.js         stdio JSON-RPC MCP client + manager
src/bot/bot.js            Discord message intake, built-in commands
src/bot/scheduler.js      scheduled prompts
scripts/check.js          syntax check
scripts/selftest.js       offline test suite
```

---

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 aka-yoshihide.
