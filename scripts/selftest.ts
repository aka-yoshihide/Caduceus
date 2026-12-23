// Self-test. No network, no Discord: spins a mock OpenAI-compatible server on
// localhost and exercises provider routing/retry, the agent tool loop, the
// sandboxed profile runtime, and settings persistence against a temp home.
// Run: npm test  (builds first via pretest)
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import type { App } from "../src/types.js";

const log = { debug() {}, info() {}, warn() {}, error() {} };
let pass = 0;
let fail = 0;
const check = (name: string, cond: unknown, detail = "") => {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name} ${detail}`);
  }
};

// Controller the mock server asks how to answer each request.
let responder: (body: any, count: number) => { status?: number; body?: any } = () => ({
  status: 200,
  body: { choices: [{ message: { role: "assistant", content: "hi" } }] },
});
const requests: { url: string; body: unknown; auth: unknown }[] = [];

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      /* ignore */
    }
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-model" }] }));
      return;
    }
    requests.push({ url: req.url ?? "", body, auth: req.headers.authorization });
    const out = responder(body, requests.length);
    res.writeHead(out.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(out.body ?? { error: { message: "mock error" } }));
  });
});

await new Promise((r) => server.listen(0, "127.0.0.1", () => r(null)));
const port = (server.address() as { port: number }).port;
const baseUrl = `http://127.0.0.1:${port}/v1`;
const home = mkdtempSync(join(tmpdir(), "caduceus-selftest-"));

const app = createApp({ home, log }) as unknown as App;
app.config.provider.providers.mock = { type: "openai-compat", baseUrl, apiKey: "test-key", model: "mock-model", timeoutMs: 5000 };
app.config.provider.providers.mockdown = { type: "openai-compat", baseUrl: `http://127.0.0.1:${port}/down/v1`, apiKey: "test-key", model: "mock-model", timeoutMs: 5000 };

function defaultReply(content: string) {
  return { status: 200, body: { choices: [{ message: { role: "assistant", content } }] } };
}

console.log("\nprovider: never-stop retries 429 until success");
{
  app.config.provider.active = "mock";
  app.config.provider.policy = "never-stop";
  app.config.provider.retry = { baseMs: 5, maxMs: 20 };
  let n = 0;
  responder = () => {
    n++;
    if (n <= 2) return { status: 429, body: { error: { message: "rate limited" } } };
    return defaultReply("recovered");
  };
  requests.length = 0;
  const out = await app.pool.chat([{ role: "user", content: "hi" }], {});
  check("eventually succeeds", (out.message as { content?: string }).content === "recovered", JSON.stringify(out));
  check("took 3 requests", requests.length === 3, `got ${requests.length}`);
  check("carried bearer key", requests[0].auth === "Bearer test-key");
}

console.log("\nprovider: rotate moves to next provider on 500");
{
  app.config.provider.policy = "rotate";
  app.config.provider.active = "mockdown";
  app.config.provider.order = ["mockdown", "mock"];
  app.config.provider.retry = { baseMs: 5, maxMs: 20 };
  app.config.provider.providers.mockdown.baseUrl = `http://127.0.0.1:${port}/fail/v1`;
  responder = () => defaultReply("second provider answered");
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((url: unknown, opts?: unknown) => {
    if (String(url).includes("/fail/v1")) {
      return Promise.resolve(new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500, headers: { "content-type": "application/json" } }));
    }
    return realFetch(url as URL, opts as RequestInit);
  }) as typeof fetch;
  const out = await app.pool.chat([{ role: "user", content: "rotate-me" }], {});
  globalThis.fetch = realFetch;
  check("rotated to mock", out.provider === "mock" && (out.message as { content?: string }).content === "second provider answered", `${out.provider}`);
}

console.log("\nagent: tool loop executes settings_set and returns final text");
{
  app.config.provider.active = "mock";
  app.config.provider.policy = "rotate";
  app.config.provider.order = ["mock"];
  responder = (body) => {
    const toolMsg = (body?.messages as { role: string; content?: string }[] | undefined)?.find((m) => m.role === "tool");
    if (!toolMsg) {
      return {
        status: 200,
        body: {
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "settings_set", arguments: JSON.stringify({ path: "bot.prefix", value: "!" }) },
                  },
                ],
              },
            },
          ],
        },
      };
    }
    return defaultReply(`tool said ${toolMsg.content}`);
  };
  const out = await app.agent.run({ text: "change prefix to !", history: [] });
  check("final text includes tool result", out.text.startsWith("tool said {"), out.text);
  check("config mutated", app.config.bot.prefix === "!", app.config.bot.prefix);
  check("settings persisted", JSON.parse((await import("node:fs")).readFileSync(join(home, "config.json"), "utf8")).bot.prefix === "!");
}

console.log("\nprofiles: sandboxed code, ctx tools, onMessage dispatch, persistent");
{
  const code = `
    ctx.state.set("proc", typeof process);
    ctx.state.set("req", typeof require);
    ctx.onMessage(async (msg) => {
      if (!/needle/.test(msg.content)) return;
      await ctx.tools.settings_set({ path: "bot.respondToMention", value: false });
      const n = ctx.state.get("hits") || 0;
      ctx.state.set("hits", n + 1);
    });
  `;
  const created = await app.registry.call("profile_create", { name: "tally", description: "test", code, persistent: true, activate: true }, {});
  check("profile created + activated", created.ok, created.error);
  app.profiles.dispatchMessage({ id: "1", content: "hello world", channelId: "c", guildId: "g", authorId: "u", authorName: "a", isBot: false, createdAt: new Date().toISOString() });
  app.profiles.dispatchMessage({ id: "2", content: "needle here", channelId: "c", guildId: "g", authorId: "u", authorName: "a", isBot: false, createdAt: new Date().toISOString() });
  await new Promise((r) => setTimeout(r, 250));
  const store = app.profiles.store;
  const state = store.readState("tally");
  check("process is undefined in sandbox", state.proc === "undefined", String(state.proc));
  check("require is undefined in sandbox", state.req === "undefined", String(state.req));
  check("handler fired once on match", state.hits === 1, `hits=${state.hits}`);
  check("settings_set from profile applied", app.config.bot.respondToMention === false);

  const list = await app.registry.call("profile_list", {}, {});
  check("profile_list shows it active", list.ok && (list.result as { name: string; active: boolean }[]).some((p) => p.name === "tally" && p.active), JSON.stringify(list));

  const merged = await app.registry.call("profile_merge", { target: "tally", sources: ["tally"], deleteSources: false }, {});
  check("self-merge is a no-op-ish success", merged.ok, merged.error);

  const bad = await app.registry.call("profile_create", { name: "broken", code: "function (", activate: true }, {});
  check("bad code rejected", !bad.ok, JSON.stringify(bad));

  const del = await app.registry.call("profile_delete", { name: "tally" }, {});
  check("profile deleted and deactivated", del.ok && !app.profiles.active.has("tally"), JSON.stringify(del));
}

console.log("\nprofiles: reaction/member events, ctx.after, state helpers");
{
  const code = `
    ctx.onReactionAdd(async (r) => {
      const list = ctx.state.get("reactions") || [];
      list.push(r.emojiName + ":" + r.messageId + ":" + r.userId);
      ctx.state.set("reactions", list);
    });
    ctx.onMemberJoin((m) => {
      const list = ctx.state.get("joined") || [];
      list.push(m.id);
      ctx.state.set("joined", list);
    });
    ctx.after(10, () => ctx.state.set("afterFired", true));
  `;
  const c = await app.registry.call("profile_create", { name: "events", description: "events test", code, activate: true }, {});
  check("event profile created + activated", c.ok, c.error);
  app.profiles.dispatchEvent("reactionAdd", {
    messageId: "m1", channelId: "c", guildId: "g", messageAuthorId: "bot", userId: "u1", username: "u",
    bot: false, emoji: "🔥", emojiName: "🔥", emojiId: null, custom: false, animated: false,
  });
  app.profiles.dispatchEvent("memberJoin", {
    id: "u2", username: "n", displayName: "n", bot: false, guildId: "g", joinedAt: null, accountCreated: null, roles: [],
  });
  await new Promise((r) => setTimeout(r, 60));
  const s = app.profiles.store.readState("events");
  check("onReactionAdd received payload", Array.isArray(s.reactions) && s.reactions[0] === "🔥:m1:u1", JSON.stringify(s));
  check("onMemberJoin received payload", Array.isArray(s.joined) && s.joined[0] === "u2", JSON.stringify(s));
  check("ctx.after fired", s.afterFired === true, JSON.stringify(s));
  check("ctx.state.keys works", (await app.registry.call("profile_get", { name: "events" }, {})).ok);
  const d = await app.registry.call("profile_delete", { name: "events" }, {});
  check("event profile deleted", d.ok && !app.profiles.active.has("events"), d.error);
}

console.log("\nsettings guardrails");
{
  const tokenRead = await app.registry.call("settings_get", { path: "token" }, {});
  check("token read blocked", !tokenRead.ok);
  const tokenWrite = await app.registry.call("settings_set", { path: "token", value: "x" }, {});
  check("token write blocked", !tokenWrite.ok);
  const bogus = await app.registry.call("settings_set", { path: "provider.active", value: "nope" }, {});
  check("unknown provider rejected", !bogus.ok);
  const web = await app.registry.call("web_search", { query: "anything" }, {});
  check("web tool shape (enabled: network-dependent)", web.ok || typeof web.error === "string");
}

console.log("\ndiscord: full gateway surface registered");
{
  const names = app.registry.names();
  const expected = [
    "discord_api",
    "discord_respond_interaction",
    "discord_register_commands",
    "discord_create_forum_post",
    "discord_edit_channel_permissions",
    "discord_ban_member",
    "discord_execute_webhook",
    "discord_audit_log",
    "discord_create_emoji",
    "discord_create_invite",
    "discord_send_message",
    "discord_modify_guild",
    "discord_create_thread",
    "discord_followup_interaction",
    "discord_prune_members",
  ];
  const missing = expected.filter((n) => !names.includes(n));
  check("gateway tools registered", missing.length === 0, `missing: ${missing.join(", ")}`);
  check("discord tool count covers full surface", names.filter((n) => n.startsWith("discord_")).length >= 50, String(names.filter((n) => n.startsWith("discord_")).length));
  const sendTool = app.registry.specs().find((t) => t.function.name === "discord_send_message");
  const props = Object.keys((sendTool?.function.parameters as { properties?: Record<string, unknown> })?.properties ?? {});
  check("send_message exposes embeds/components/poll", ["embeds", "components", "poll"].every((k) => props.includes(k)), props.join(","));
}

console.log("\nagent: progress feed emits reasoning and tool events");
{
  app.config.provider.active = "mock";
  app.config.provider.policy = "rotate";
  app.config.provider.order = ["mock"];
  responder = (body) => {
    const hasTool = (body?.messages as { role: string }[] | undefined)?.some((m) => m.role === "tool");
    if (!hasTool) {
      return {
        status: 200,
        body: {
          choices: [
            {
              message: {
                role: "assistant",
                content: "checking provider",
                reasoning_content: "step one reasoning",
                tool_calls: [
                  {
                    id: "call_p",
                    type: "function",
                    function: { name: "settings_get", arguments: JSON.stringify({ path: "provider.active" }) },
                  },
                ],
              },
            },
          ],
        },
      };
    }
    return defaultReply("done");
  };
  const events: { kind: string; name?: string; text?: string; ok?: boolean }[] = [];
  const out = await app.agent.run({ text: "go", history: [], onProgress: (ev) => { events.push(ev as { kind: string; name?: string; text?: string; ok?: boolean }); } });
  check("final answer returned", out.text === "done", out.text);
  check("reasoning emitted", events.some((e) => e.kind === "reasoning" && Boolean(e.text?.includes("step one reasoning"))), JSON.stringify(events));
  check("tool call emitted", events.some((e) => e.kind === "tool_call" && e.name === "settings_get"), JSON.stringify(events));
  check("tool result emitted", events.some((e) => e.kind === "tool_result" && e.name === "settings_get" && e.ok === true), JSON.stringify(events));
}

console.log("\nagent: history limited to owner + bot when ownerId set");
{
  const { historyFromChannel } = await import("../src/agent/agent.js");
  const rows: [string, { createdTimestamp: number; author: { id: string; username: string; bot: boolean }; content: string }][] = [
    ["1", { createdTimestamp: 1, author: { id: "bot", username: "cad", bot: true }, content: "bot reply" }],
    ["2", { createdTimestamp: 2, author: { id: "other", username: "stranger", bot: false }, content: "stranger chatter" }],
    ["3", { createdTimestamp: 3, author: { id: "owner", username: "owner", bot: false }, content: "owner msg" }],
  ];
  const channel = { messages: { fetch: async () => new Map(rows) } };
  const filtered = await historyFromChannel(channel as never, 24, "bot", null, "owner");
  check("stranger dropped under owner lock", filtered.length === 2 && filtered[0].role === "assistant" && filtered[1].content === "owner: owner msg", JSON.stringify(filtered));
  const all = await historyFromChannel(channel as never, 24, "bot", null, null);
  check("all speakers kept without owner lock", all.length === 3, JSON.stringify(all));
}

console.log("\nprofiles: interaction and raw gateway events reach handlers");
{
  const code = `
    ctx.onInteraction((i) => {
      const list = ctx.state.get("interactions") || [];
      list.push(i.customId + ":" + i.commandName + ":" + (i.values || []).join("+"));
      ctx.state.set("interactions", list);
    });
    const pushRaw = (label, value) => {
      const list = ctx.state.get("raw") || [];
      list.push(label + ":" + value);
      ctx.state.set("raw", list);
    };
    ctx.onRaw("MESSAGE_CREATE", (d) => pushRaw("typed", d.id));
    ctx.onRaw("*", (p) => pushRaw("all", p.t));
  `;
  const c = await app.registry.call("profile_create", { name: "gw-events", description: "gateway events test", code, activate: true }, {});
  check("gateway event profile created", c.ok, c.error);
  app.profiles.dispatchEvent("interaction", {
    id: "i1", token: "tok", type: 2, data: { name: "poll" }, guildId: "g", channelId: "c",
    userId: "u", username: "u", member: null, message: null, customId: "submit", commandName: "poll",
    componentType: null, values: ["yes", "no"],
  });
  app.profiles.dispatchEvent("raw:MESSAGE_CREATE", { id: "m1" });
  app.profiles.dispatchEvent("raw", { t: "GUILD_CREATE", d: { id: "g" } });
  await new Promise((r) => setTimeout(r, 120));
  const s = app.profiles.store.readState("gw-events");
  check("onInteraction received payload", Array.isArray(s.interactions) && s.interactions[0] === "submit:poll:yes+no", JSON.stringify(s));
  check("onRaw typed + wildcard received", Array.isArray(s.raw) && s.raw.includes("typed:m1") && s.raw.includes("all:GUILD_CREATE"), JSON.stringify(s));
  const d = await app.registry.call("profile_delete", { name: "gw-events" }, {});
  check("gateway event profile deleted", d.ok && !app.profiles.active.has("gw-events"), d.error);
}

console.log("\nconfig: comprehensive settings surface + live self-modification");
{
  const list = await app.registry.call("settings_list", {}, {});
  const paths = new Set(((list.result as { settings: { path: string }[] })?.settings ?? []).map((s) => s.path));
  const required = [
    "reasoning.enabled",
    "reasoning.truncateChars",
    "reasoning.perSecond",
    "reasoning.toolCalls",
    "reasoning.toolResults",
    "reasoning.interimContent",
    "reasoning.prefixes.reasoning",
    "discord.apiVersion",
    "discord.restTimeoutMs",
    "discord.restRetries",
    "discord.maxRetryAfterMs",
    "bot.maxMessageChars",
    "bot.processingReactions.enabled",
    "bot.processingReactions.processingEmoji",
    "agent.toolResultChars",
    "agent.toolTimeoutMs",
    "agent.subAgentMaxSteps",
    "profiles.httpTimeoutMs",
    "profiles.minTimerSeconds",
    "profiles.afterMaxMs",
    "web.search.maxResults",
    "web.search.instanceUrl",
    "web.fetch.maxChars",
    "scheduler.pollSeconds",
    "logging.level",
    "mcp.requestTimeoutMs",
  ];
  const missing = required.filter((p) => !paths.has(p));
  check("settings_list covers every tunable family", missing.length === 0, `missing: ${missing.join(", ")}`);
  check("settings_list hides token path", !paths.has("token"), "token present");
  const wildcard = ((list.result as { settings: { path: string }[] })?.settings ?? []).map((s) => s.path);
  check("wildcard provider/server paths expanded", wildcard.includes("provider.providers.mock.model") && wildcard.includes("provider.providers.mock.maxTokens"), wildcard.filter((p) => p.startsWith("provider.providers.mock")).join(","));

  // Writes apply live and persist with type coercion.
  const set1 = await app.registry.call("settings_set", { path: "reasoning.perSecond", value: "12" }, {});
  check("reasoning.perSecond set + parsed", set1.ok && app.config.reasoning.perSecond === 12, JSON.stringify(set1));
  const set2 = await app.registry.call("settings_set", { path: "reasoning.truncateChars", value: 450 }, {});
  check("reasoning.truncateChars set", set2.ok && app.config.reasoning.truncateChars === 450, JSON.stringify(set2));
  const set3 = await app.registry.call("settings_set", { path: "profiles.maxCallsPerMinute", value: "500" }, {});
  check("profiles.maxCallsPerMinute set", set3.ok && app.config.profiles.maxCallsPerMinute === 500, JSON.stringify(set3));
  const set4 = await app.registry.call("settings_set", { path: "provider.providers.mock.stop", value: JSON.stringify(["STOP", "END"]) }, {});
  check("array setting accepts JSON string", set4.ok && Array.isArray(app.config.provider.providers.mock.stop) && app.config.provider.providers.mock.stop!.length === 2, JSON.stringify(set4));
  const set5 = await app.registry.call("settings_set", { path: "provider.providers.mock.extraHeaders", value: '{"x-test":"yes"}' }, {});
  check("object setting accepts JSON string", set5.ok && (app.config.provider.providers.mock.extraHeaders as Record<string, string>)?.["x-test"] === "yes", JSON.stringify(set5));

  const bad = await app.registry.call("settings_set", { path: "reasoning.perSecond", value: -5 }, {});
  check("out-of-range value rejected", !bad.ok, JSON.stringify(bad));
  const unknown = await app.registry.call("settings_set", { path: "does.not.exist", value: 1 }, {});
  check("unknown path rejected", !unknown.ok, JSON.stringify(unknown));

  const many = await app.registry.call("settings_set_many", {
    changes: [
      { path: "reasoning.toolCalls", value: false },
      { path: "agent.subAgentMaxSteps", value: 14 },
    ],
  }, {});
  check("settings_set_many applies all", many.ok && app.config.reasoning.toolCalls === false && app.config.agent.subAgentMaxSteps === 14, JSON.stringify(many));

  const reset = await app.registry.call("settings_reset", { path: "reasoning.perSecond" }, {});
  check("settings_reset restores default", reset.ok && app.config.reasoning.perSecond === 5, JSON.stringify(reset));

  const getKey = await app.registry.call("settings_get", { path: "provider.providers.mock.apiKey" }, {});
  check("settings_get masks apiKey", getKey.ok && String((getKey.result as { value: unknown }).value).startsWith("••••"), JSON.stringify(getKey));
  const persisted = JSON.parse((await import("node:fs")).readFileSync(join(home, "config.json"), "utf8"));
  check("new settings persisted to disk", persisted.reasoning.truncateChars === 450 && persisted.profiles.maxCallsPerMinute === 500, JSON.stringify(persisted.reasoning));

  // Sampling parameters and extra headers ride the provider request body.
  app.config.provider.active = "mock";
  app.config.provider.policy = "rotate";
  app.config.provider.order = ["mock"];
  app.config.provider.providers.mock.maxTokens = 64;
  app.config.provider.providers.mock.topP = 0.9;
  app.config.provider.providers.mock.seed = 7;
  requests.length = 0;
  responder = () => defaultReply("sampled");
  await app.pool.chat([{ role: "user", content: "hi" }], {});
  const sent = requests[requests.length - 1]?.body as Record<string, unknown>;
  check("provider sampling fields sent", sent?.max_tokens === 64 && sent?.top_p === 0.9 && sent?.seed === 7 && Array.isArray(sent?.stop), JSON.stringify(sent));
}

app.profiles.deactivate("tally");
rmSync(home, { recursive: true, force: true });
server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
