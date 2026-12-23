# Caduceus

A configurable Discord bot that the model can run and reconfigure itself.

Caduceus gives a model a Discord server and a tool surface: every action the Discord gateway/API allows — messages with embeds, components, polls and stickers; channels, permission overwrites, threads and forum posts; roles, members, timeouts, kicks, bans and prunes; emojis, stickers, invites, webhooks; slash commands and interaction callbacks; audit logs; plus raw REST through `discord_api` for anything without a named tool. It also changes its own settings on request, routes between model providers, writes sandboxed JavaScript profiles that run inside the bot, schedules recurring prompts, searches the web, and calls any MCP server you connect.

```bash
caduceus start
# paste your Discord bot token, confirm, running
```

---

## Get started

**Requirements:** Node.js 20 or newer, a Discord bot application, an OpenAI-compatible model provider.

1. Have an OpenAI-compatible model endpoint ready: base URL, API key, model name.
2. Create an application at <https://discord.com/developers/applications> → **Bot** → **Reset Token** → copy the token.
3. Under **Bot → Privileged Gateway Intents**, enable **Message Content Intent**. **Server Members Intent** is needed for member-listing and role tools.
4. Install and run:

```bash
git clone https://github.com/aka-yoshihide/Caduceus.git
cd Caduceus
npm install
npm run build        # tsc → dist/
npm link             # gives you the `caduceus` command (or run: node dist/bin/caduceus.js)
caduceus start
```

First run walks through the model provider first (base URL, API key, model) and saves it, then asks for the bot token (hidden input), shows it masked, asks you to confirm, and saves it to `~/.caduceus/config.json`, then asks for your Discord user ID. With the user ID saved, the bot only answers that user's DMs and messages that summon it (mention, reply, or prefix) — and its conversation history only includes that user and its own replies; leave it blank to let anyone trigger it. It prints an invite link and starts. Later `caduceus start` boots straight away.

5. Invite the bot with the printed link (or `caduceus invite`).

The provider can also be set or changed up front — any OpenAI-compatible endpoint:

```bash
caduceus provider set <name> --base-url <endpoint>/v1 --api-key <key> --model <model>
caduceus provider use <name>

# or a built-in preset
caduceus provider use openrouter && caduceus provider set openrouter --api-key <key>

# or via env vars, nothing written to the config file
# OPENROUTER_API_KEY=... caduceus provider use openrouter
```

Check the install:

```bash
caduceus doctor     # node, token, provider reachability, profiles, mcp
```

---

## How it works

```
Discord message ──► active profiles' onMessage handlers   (immediate)
       │
       └──► mention / reply / prefix / DM ──► 🟡 reaction ──► Agent loop
                                        │  system prompt + recent channel history
                                        │  reasoning + tool steps mirrored to channel
                                        ▼
                                 ProviderPool.chat()
                     rotate:     active → next → ring retry
                     never-stop: active only, retry forever
                                        │
                                        ▼
                                 tool_calls ──► ToolRegistry
                                        │       discord_* (full gateway surface) | web_*
                                        │       settings_* | profile_* | schedule_* | mcp__*
                                        └──► results back to model ──► final reply ──► 🟢
```

**Providers.** Every provider uses the OpenAI `/chat/completions` wire format. The pool has two policies:

- `rotate` (default) — try the active provider; on failure cool it down and move through `provider.order`. When the whole ring is cooling down it sleeps until the earliest expiry and repeats. Rate limits, 5xx and network errors are handled inside the pool.
- `never-stop` — stay on the active provider and retry forever with exponential backoff and jitter, including on 429. Switch live with `c!provider policy never-stop` or the `settings_set` tool.

**Profiles.** A profile is a piece of JavaScript the bot can write, edit, merge, delete and activate from chat. On disk: `~/.caduceus/profiles/<name>/profile.json`, `index.js`, `state.json`. It runs in a fresh `node:vm` context with code generation disabled and no `process`, `require`, `import`, `fs` or `fetch`. Everything it can do arrives through one `ctx` argument:

```js
// body of an async function (ctx) => { ... }
ctx.onMessage(async (msg) => {
  // msg: { id, content, channelId, guildId, authorId, authorName, isBot, createdAt }
});
ctx.onMessageUpdate(async (msg) => { /* same + previousContent */ });
ctx.onMessageDelete(async (msg) => {});
ctx.onReactionAdd(async (r) => {
  // r: { messageId, channelId, guildId, messageAuthorId, userId, username, bot,
  //      emoji, emojiName, emojiId, custom, animated }
});
ctx.onReactionRemove(async (r) => {});
ctx.onMemberJoin(async (m) => {
  // m: { id, username, displayName, bot, guildId, joinedAt, accountCreated, roles }
});
ctx.onMemberLeave(async (m) => {});
ctx.onReady(async (info) => { /* info: { user, guilds, at } */ });
ctx.onTick(async (info) => { /* autonomy.tickSeconds cadence */ });
ctx.onInteraction(async (i) => {
  // i: { id, token, type, data, guildId, channelId, userId, username, member,
  //      message, customId, commandName, componentType, values }
});
ctx.onRaw("MESSAGE_CREATE", async (d) => { /* any gateway dispatch, case-insensitive */ });
ctx.onRaw("*", async (packet) => { /* { t, d } for every dispatch */ });

ctx.every(300, async () => { /* repeating timer, seconds; cleared on deactivate */ });
ctx.after(5000, async () => { /* one-shot timer, milliseconds */ });
await ctx.sleep(1000);      // tracked delay, ms

// Tools & I/O:
//   await ctx.tools.<anyTool>(args)   call any registered Caduceus tool (throws on error)
//   await ctx.http.get/post/put/patch/del/fetch(url, options)
//                                     sandboxed fetch: http(s) only, timeout + size cap,
//                                     returns { status, headers, body, json?, truncated }
//   await ctx.send(channelId, content, extra?)
//   await ctx.reply(msg, content)    // extra carries embeds, components, poll, ...
//   ctx.discord.guild(id) / .channels(guildId) / .roles(guildId) / .members(guildId, limit?)
//   ctx.discord.member(guildId, userId) / .messages(channelId, limit?)
//   ctx.discord.send(channelId, payload) / .respond(interactionId, token, body)
//   await ctx.discord.api(method, path, body?, reason?)   raw Discord REST, any endpoint
//   ctx.state.get(key) / .set(key, value) / .delete(key) / .keys() / .all() / .clear()
//                                     persisted to disk, survives restarts
//   await ctx.ask(prompt)             one-shot model call, returns text
//   await ctx.agent(task)             sub-agent with every tool, returns final text
//   ctx.settings()                    redacted config snapshot
//   ctx.uuid() / ctx.now() / ctx.random() / ctx.randomInt(min, max) / ctx.log(...args)
//   ctx.profile                       { name, slug }
```

Profiles are managed by tools: `profile_create`, `profile_update`, `profile_delete`, `profile_merge` (concatenates source profiles' code into a target), `profile_activate`, `profile_deactivate`, `profile_list`, `profile_get`, `profile_test`, `profile_template`. `persistent: true` re-activates a profile on every boot. Active profiles receive every non-bot message, plus reaction, member, interaction, ready, tick and raw gateway dispatch events the bot can see; each profile filters what it cares about. `profile_template` prints the full live surface.

**Autonomy.** Two loops you configure:

- Message fan-out — every incoming message goes to active profiles' `onMessage` handlers immediately.
- Tick loop — every `autonomy.tickSeconds` (default 30) fires `ctx.onTick` handlers; the scheduler also checks `schedules.json` on a 5-second poll and fires due scheduled prompts.

**Self-configuration.** The model can read and change its own config through tools: `settings_list`, `settings_get`, `settings_set`, `settings_set_many`, `settings_reset`, `provider_add`. Every catalogued path in `settings_list` is writable except the Discord token: provider routing and sampling (`baseUrl`, `apiKey`, `model`, `timeoutMs`, `temperature`, `maxTokens`, `topP`, `topK`, presence/frequency penalty, `stop`, `seed`, `extraHeaders`), Discord REST version/timeouts/retries, bot intake and processing reactions, message chunk size, the reasoning feed (enabled, truncation limit, per-second rate limit, tool call/result/interim toggles, per-line truncation, prefixes), agent loop (tool result truncation, tool timeout, sub-agent/schedule step limits), autonomy, profiles sandbox (active cap, call budget, code size, startup/http timeouts, http size cap, timer bounds), web search/fetch limits and endpoints, scheduler, logging, and MCP servers. Changes validate against the catalog, persist to `config.json`, and apply live: MCP edits reconnect or re-register servers, tick and scheduler cadence changes restart their timers, logging changes take effect on the next line, and everything else is read on the next call.

**Tools.** Registered by category; the live list is embedded in the system prompt on every call, including MCP tools:

| group | tools |
| --- | --- |
| Discord | Full gateway surface over REST: guilds (`discord_list_guilds`, `discord_guild_info`, `discord_modify_guild`, `discord_audit_log`, `discord_list_voice_regions`), channels and permission overwrites (`discord_list_channels`, `discord_get_channel`, `discord_create_channel`, `discord_modify_channel`, `discord_rename_channel`, `discord_delete_channel`, `discord_edit_channel_permissions`, `discord_delete_channel_permissions`), messages (`discord_get_messages`, `discord_fetch_message`, `discord_send_message`, `discord_edit_message`, `discord_delete_message`, `discord_bulk_delete_messages`, `discord_add_reaction`, `discord_remove_reaction`, `discord_pin_message`, `discord_unpin_message`, `discord_list_pins`, `discord_crosspost_message`, `discord_trigger_typing`), interactions and slash commands (`discord_respond_interaction`, `discord_followup_interaction`, `discord_edit_interaction_response`, `discord_delete_interaction_response`, `discord_register_commands`, `discord_list_commands`, `discord_delete_command`), threads and forums (`discord_start_thread_from_message`, `discord_create_thread`, `discord_create_forum_post`, `discord_list_active_threads`, `discord_list_archived_threads`, `discord_join_thread`, `discord_leave_thread`, `discord_list_thread_members`, `discord_add_thread_member`, `discord_remove_thread_member`), roles and members (`discord_list_roles`, `discord_create_role`, `discord_edit_role`, `discord_delete_role`, `discord_add_role`, `discord_remove_role`, `discord_list_members`, `discord_member_info`, `discord_modify_member`, `discord_timeout_member`, `discord_kick_member`, `discord_ban_member`, `discord_unban_member`, `discord_list_bans`, `discord_prune_members`), emojis/stickers/invites/webhooks (`discord_list_emojis`, `discord_create_emoji`, `discord_delete_emoji`, `discord_list_stickers`, `discord_list_invites`, `discord_create_invite`, `discord_delete_invite`, `discord_list_webhooks`, `discord_create_webhook`, `discord_delete_webhook`, `discord_execute_webhook`), DMs (`discord_send_dm`), and the escape hatch `discord_api` for any REST endpoint the bot token can reach |
| Web | `web_search` (DuckDuckGo HTML endpoint, no key), `fetch_url` (HTML stripped, capped) |
| Self-config | `settings_list`, `settings_get`, `settings_set`, `settings_set_many`, `settings_reset`, `provider_add` |
| Profiles | `profile_list`, `profile_get`, `profile_create`, `profile_template`, `profile_update`, `profile_delete`, `profile_merge`, `profile_activate`, `profile_deactivate`, `profile_test` |
| Schedules | `schedule_add`, `schedule_list`, `schedule_remove` |
| MCP | `mcp__<server>__<tool>` for every tool an enabled connected server advertises |

**MCP.** Stdio servers configured under `mcp.servers` in `config.json`, or with the CLI:

```bash
caduceus mcp add fs --command npx --args -y,@modelcontextprotocol/server-filesystem,C:\data
caduceus mcp list
caduceus mcp disable fs
```

Each server's tools are registered into the shared registry, so both the agent and profiles can call them. Toggling `mcp.servers.<name>.enabled` via `settings_set` disconnects/reconnects that server live.

**Files** (under `~/.caduceus/` or `$CADUCEUS_HOME`):

```
config.json            token, providers, routing, discord, bot, reasoning, agent, autonomy, profiles, web, scheduler, logging, mcp
profiles/<name>/       profile.json, index.js, state.json
schedules.json         scheduled prompts
```

**Sandbox note.** The vm context removes every route to the host (no `require`, `import`, `process`, `fs`, `fetch`), but `node:vm` is not a security boundary against a hostile process or a compromised model provider. Treat the provider you configure as the trust boundary.

---

## How to use

Address the bot by mention, by replying to one of its messages, by DM, or with the configured prefix (default `c!`). Anything that is not a built-in command goes to the model, which sees the server context, recent channel history (limited to the owner's messages and the bot's own when `bot.ownerId` is set), the tool list, active profiles and current config. While a request is processing, the bot reacts 🟡 to the message (emoji and enable/disable under `bot.processingReactions`); each reasoning snippet, tool call and tool result is posted into the channel as it happens under `reasoning.*` (truncation limit, per-second rate limit, toggles, prefixes), and the reaction becomes 🟢 once the reply is sent (🔴 on error).

**Things you can ask it to do** — these are examples of the tool surface, not defaults:

| area | what to say | what it uses |
| --- | --- | --- |
| messages | "Post a summary of today's #general in #mod-log", "Read the last 50 messages in #support and answer the open questions" | `discord_get_messages`, `discord_send_message` |
| channel layout | "Create a #projects category with two text channels and a voice channel", "Rename #old to #archive" | `discord_create_channel`, `discord_rename_channel`, `discord_delete_channel` |
| roles | "Make a role 'Contributor' with color #2ecc71 and give it to the listed members", "Remove @Muted from this user" | `discord_list_roles`, `discord_create_role`, `discord_add_role`, `discord_remove_role` |
| members | "Who joined this week?", "Time out this user for 30 minutes", "Kick this account" | `discord_list_members`, `discord_member_info`, `discord_timeout_member`, `discord_kick_member`, `discord_send_dm` |
| own settings | "Switch your provider to openrouter", "Raise reasoning to 10 posts per second and truncate at 500 chars", "Turn off tool-result posts in the reasoning feed", "Set your prefix to !", "Add a provider: name, baseUrl, key, model" | `settings_list`, `settings_get`, `settings_set`, `settings_set_many`, `settings_reset`, `provider_add` |
| web | "Look up the latest release notes for X and post a summary", "Fetch this URL and extract the table" | `web_search`, `fetch_url` |
| profiles | "Write a profile that does X on every message in #y, activate it, make it persistent", "Merge profile A into B", "Show me profile A's code" | `profile_*` tools |
| recurring | "Every 10 minutes check #support and answer anything unanswered", "Every hour post a status summary" | `schedule_add` / profiles with `ctx.every` |
| external tools | "Use the filesystem MCP to list C:\data" | `mcp__*` tools |
| embeds & components | "Post the changelog as an embed with two buttons", "Add a select menu with the project list" | `discord_send_message` with `embeds` / `components` |
| slash commands & interactions | "Register a /poll slash command", "Handle the button custom_id and reply with a modal" | `discord_register_commands`, `discord_respond_interaction`, profiles with `ctx.onInteraction` / `ctx.onRaw` |
| threads & forums | "Start a thread on that message", "Create a forum post tagged 'help'" | `discord_start_thread_from_message`, `discord_create_forum_post` |
| moderation & layout | "Ban this user and clear the last day of messages", "Give @Mods Send Messages here, deny it to @new" | `discord_ban_member`, `discord_bulk_delete_messages`, `discord_edit_channel_permissions` |
| webhooks & invites | "Create a webhook here and post through it", "Make an invite that expires in 1 hour" | `discord_create_webhook`, `discord_execute_webhook`, `discord_create_invite` |
| anything else Discord allows | "Call POST /guilds/{id}/scheduled-events with this body" | `discord_api` |

**Built-in commands** (work without a model configured):

```
c!status                              uptime, provider, policy, active profiles
c!profiles                            list profiles with state
c!settings                            redacted config
c!provider list                       providers, model, baseUrl, key presence
c!provider use <name>                 switch active provider
c!provider policy <rotate|never-stop> switch routing policy
c!help                                command list
```

**CLI reference**

```
caduceus start                      run the bot (first-run asks for the token)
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

**Config reference** (`~/.caduceus/config.json`; env vars override keys):

```json
{
  "token": "",
  "provider": {
    "active": "custom",
    "policy": "rotate",
    "order": ["custom", "openrouter", "openai", "ollama"],
    "retry": { "baseMs": 1000, "maxMs": 60000, "jitter": 0.25 },
    "providers": {
      "custom": {
        "type": "openai-compat", "baseUrl": "", "apiKey": "", "model": "default", "timeoutMs": 120000,
        "temperature": 0.7, "maxTokens": 4096, "topP": 1, "topK": 0,
        "presencePenalty": 0, "frequencyPenalty": 0, "stop": ["..."], "seed": 0,
        "extraHeaders": { "x-example": "value" }
      },
      "openrouter": { "type": "openai-compat", "baseUrl": "https://openrouter.ai/api/v1", "apiKey": "", "model": "openai/gpt-4o-mini", "timeoutMs": 120000 },
      "openai": { "type": "openai-compat", "baseUrl": "https://api.openai.com/v1", "apiKey": "", "model": "gpt-4o-mini", "timeoutMs": 120000 },
      "ollama": { "type": "openai-compat", "baseUrl": "http://127.0.0.1:11434/v1", "apiKey": "ollama", "model": "llama3.1", "timeoutMs": 300000 }
    }
  },
  "discord": { "apiVersion": "v10", "restTimeoutMs": 30000, "restRetries": 4, "maxRetryAfterMs": 15000 },
  "bot": {
    "prefix": "c!", "respondToPrefix": true, "respondToMention": true, "respondToDMs": true, "respondToReplies": true,
    "replyInThreads": true, "builtins": true, "ownerId": "", "maxMessageChars": 1900,
    "processingReactions": { "enabled": true, "processingEmoji": "🟡", "doneEmoji": "🟢", "errorEmoji": "🔴" }
  },
  "reasoning": {
    "enabled": true, "truncateChars": 300, "perSecond": 5,
    "toolCalls": true, "toolResults": true, "interimContent": true,
    "toolCallChars": 250, "toolResultChars": 250,
    "prefixes": { "reasoning": "💭", "toolCall": "🔧", "toolResult": "↩", "toolError": "⚠" }
  },
  "agent": { "toolResultChars": 8000, "toolTimeoutMs": 30000, "subAgentMaxSteps": 8, "scheduleMaxSteps": 10 },
  "autonomy": { "enabled": true, "tickSeconds": 30, "maxStepsPerMessage": 12, "historyLimit": 24 },
  "profiles": {
    "enabled": true, "maxActive": 8, "maxCallsPerMinute": 120, "maxCodeBytes": 200000,
    "startupTimeoutMs": 5000, "httpTimeoutMs": 20000, "httpMaxBytes": 200000,
    "minTimerSeconds": 1, "afterMaxMs": 604800000
  },
  "web": {
    "enabled": true,
    "search": { "enabled": true, "maxResults": 10, "timeoutMs": 15000, "instanceUrl": "https://html.duckduckgo.com/html/" },
    "fetch": { "maxChars": 50000, "timeoutMs": 20000, "userAgent": "Mozilla/5.0 (compatible; Caduceus/0.1; +https://github.com/aka-yoshihide/Caduceus)" }
  },
  "scheduler": { "pollSeconds": 5, "minEverySeconds": 10, "maxSteps": 10 },
  "logging": { "level": "info", "timestamps": true },
  "mcp": {
    "requestTimeoutMs": 60000,
    "servers": {
      "fs": { "enabled": true, "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\data"], "env": {}, "cwd": "" }
    }
  }
}
```

Every field above (except `token`) is listed, validated and writable live by the model through `settings_list` / `settings_set` / `settings_set_many` / `settings_reset`. Provider-specific optional fields (`temperature`, `maxTokens`, `topP`, `topK`, penalties, `stop`, `seed`, `extraHeaders`) only appear in requests when set; `skipped` keys fall back to provider defaults. The schema, ranges and descriptions live in `src/settings-schema.ts`.

Provider env overrides: `<PROVIDER>_BASE_URL` and `<PROVIDER>_API_KEY` (e.g. `OPENROUTER_API_KEY`, `CUSTOM_BASE_URL`).

---

## Permission

**You can run Caduceus in any Discord server, for public use, with no credit required.** No attribution in your server, bot bio, README, or anywhere else. Fork it, rebrand it, modify it, run it commercially, host it for others — the MIT License below grants it.

The only requirement is the ordinary MIT one: redistributing the source (or a substantial portion of it) keeps the license notice. Running the bot does not.

Caduceus acts with the permissions you grant its Discord role. `caduceus invite` uses Administrator for a one-step invite; remove permissions from the role or use `src/app.ts`'s narrower `inviteUrl(id, { administrator: false })` if you want a minimal role. Actions the role cannot perform return tool errors the model reads and reports.

---

## Contributing

Issues and pull requests are welcome.

- Fork, branch, make the change, open a PR against `main`.
- Run `npm run check` (`tsc --noEmit`) and `npm test` (builds, then offline self-test: mock provider, agent loop, sandbox, profiles, events, settings) before pushing.
- Style: ESM, TypeScript strict, no build output committed (`dist/` is generated), one runtime dependency (`discord.js`), comments explain *why*.
- New tools: register in `src/tools/*.ts`, write a description the model can act on, return JSON-serializable values, add a line to the README's tool table.
- Provider behavior lives in `src/providers/`.
- Discord actions live in `src/tools/discord.ts` so the agent and profiles share one surface.
- Keep settings validation in `src/settings-schema.ts`; every writable path goes through the catalog, and the token stays unreadable and unwritable from tools.

---

## Building

TypeScript compiled with `tsc` to `dist/`. Node 20+.

```bash
git clone https://github.com/aka-yoshihide/Caduceus.git
cd Caduceus
npm install
npm run build     # tsc -p tsconfig.json → dist/
npm run check     # tsc --noEmit
npm test          # builds, then offline self-test
npm link          # exposes the `caduceus` binary (dist/bin/caduceus.js)
caduceus --help
```

Without linking: `node dist/bin/caduceus.js start`.

Layout:

```
bin/caduceus.ts           entrypoint
src/cli.ts                CLI, token wizard, subcommands
src/app.ts                wiring: config, pool, registry, profiles, scheduler, MCP, inviteUrl
src/config.ts             defaults, merge, redaction, env overrides
src/logger.ts             log levels + JSONL file sink
src/types.ts              shared app/config types
src/agent/agent.ts        tool-call loop + channel history
src/agent/prompt.ts       live system prompt (tools, profiles, config)
src/providers/            OpenAI-compatible client + rotate/never-stop pool
src/tools/                registry + discord, web, settings, profiles, schedule
src/profiles/             store, vm sandbox, http, runtime (activation, events, dispatch)
src/mcp/client.ts         stdio JSON-RPC MCP client + manager
src/bot/bot.ts            Discord intake, built-in commands, event fan-out
src/bot/scheduler.ts      scheduled prompts
scripts/check.js          typecheck wrapper
scripts/selftest.ts       offline test suite
```

---

## License

MIT — [LICENSE](LICENSE)
Copyright (c) 2026 Yoshihide
