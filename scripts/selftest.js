// Self-test. No network, no Discord: spins a mock OpenAI-compatible server on
// localhost and exercises provider routing/retry, the agent tool loop, the
// sandboxed profile runtime, and settings persistence against a temp home.
// Run: node scripts/selftest.js
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";

const log = { debug() {}, info() {}, warn() {}, error() {} };
let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name} ${detail}`);
  }
};

// Controller the mock server asks how to answer each request.
let responder = () => ({ status: 200, body: { choices: [{ message: { role: "assistant", content: "hi" } }] } });
const requests = [];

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
    if (req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-model" }] }));
      return;
    }
    requests.push({ url: req.url, body, auth: req.headers.authorization });
    const out = responder(body, requests.length);
    res.writeHead(out.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(out.body ?? { error: { message: "mock error" } }));
  });
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/v1`;
const home = mkdtempSync(join(tmpdir(), "caduceus-selftest-"));

const app = createApp({ home, log });
app.config.provider.providers.mock = { type: "openai-compat", baseUrl, apiKey: "test-key", model: "mock-model", timeoutMs: 5000 };
app.config.provider.providers.mockdown = { type: "openai-compat", baseUrl: `http://127.0.0.1:${port}/down/v1`, apiKey: "test-key", model: "mock-model", timeoutMs: 5000 };
app.config.provider.providers.mock.retry = undefined;

function defaultReply(content) {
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
  check("eventually succeeds", out.message.content === "recovered", JSON.stringify(out));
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
  responder = (body, count) => {
    // First call hits /fail/... and gets 500; subsequent call on mock answers.
    const last = body?.messages?.at(-1)?.content ?? "";
    if (last === "rotate-me") return count === 1 ? { status: 500, body: { error: { message: "boom" } } } : defaultReply("second provider answered");
    return defaultReply("ok");
  };
  // Route failures by URL, not count: simpler responder keyed on req.url.
  responder = (body) => defaultReply("second provider answered");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => {
    if (String(url).includes("/fail/v1")) {
      return Promise.resolve(new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500, headers: { "content-type": "application/json" } }));
    }
    return realFetch(url, opts);
  };
  const out = await app.pool.chat([{ role: "user", content: "rotate-me" }], {});
  globalThis.fetch = realFetch;
  check("rotated to mock", out.provider === "mock" && out.message.content === "second provider answered", `${out.provider}`);
}

console.log("\nagent: tool loop executes settings_set and returns final text");
{
  app.config.provider.active = "mock";
  app.config.provider.policy = "rotate";
  app.config.provider.order = ["mock"];
  let call = 0;
  responder = (body) => {
    call++;
    const toolMsg = body.messages.find((m) => m.role === "tool");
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
      if (!/scam/.test(msg.content)) return;
      await ctx.tools.settings_set({ path: "bot.respondToMention", value: false });
      const n = ctx.state.get("hits") || 0;
      ctx.state.set("hits", n + 1);
    });
  `;
  const created = await app.registry.call("profile_create", { name: "watchdog", description: "test", code, persistent: true, activate: true }, {});
  check("profile created + activated", created.ok, created.error);
  app.profiles.dispatchMessage({ id: "1", content: "hello world", channelId: "c", guildId: "g", authorId: "u", authorName: "a", isBot: false });
  app.profiles.dispatchMessage({ id: "2", content: "scam link here", channelId: "c", guildId: "g", authorId: "u", authorName: "a", isBot: false });
  await new Promise((r) => setTimeout(r, 250));
  const store = app.profiles.store;
  const state = store.readState("watchdog");
  check("process is undefined in sandbox", state.proc === "undefined", state.proc);
  check("require is undefined in sandbox", state.req === "undefined", state.req);
  check("handler fired once on match", state.hits === 1, `hits=${state.hits}`);
  check("settings_set from profile applied", app.config.bot.respondToMention === false);

  const list = await app.registry.call("profile_list", {}, {});
  check("profile_list shows it active", list.ok && list.result.some((p) => p.name === "watchdog" && p.active), JSON.stringify(list));

  const merged = await app.registry.call("profile_merge", { target: "watchdog", sources: ["watchdog"], deleteSources: false }, {});
  check("self-merge is a no-op-ish success", merged.ok, merged.error);

  const bad = await app.registry.call("profile_create", { name: "broken", code: "function (", activate: true }, {});
  check("bad code rejected", !bad.ok, JSON.stringify(bad));

  const del = await app.registry.call("profile_delete", { name: "watchdog" }, {});
  check("profile deleted and deactivated", del.ok && !app.profiles.active.has("watchdog"), JSON.stringify(del));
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

app.profiles.deactivate("watchdog");
rmSync(home, { recursive: true, force: true });
server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
