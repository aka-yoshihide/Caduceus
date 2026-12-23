// Discord front end: message intake, built-in commands that work without a
// model (so you can always fix provider config from chat), profile fan-out,
// and the model turn with typing indicator and chunked replies.
import { Client, GatewayIntentBits, Events, ActivityType } from "discord.js";
import { historyFromChannel } from "../agent/agent.js";
import { saveConfig, redact } from "../config.js";

const MAX_MESSAGE = 1900; // discord limit is 2000; keep margin

export function chunkText(text, size = MAX_MESSAGE) {
  const out = [];
  let rest = String(text ?? "");
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size * 0.5) cut = rest.lastIndexOf(" ", size);
    if (cut < size * 0.5) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest.trim()) out.push(rest);
  return out;
}

export function createDiscordClient(app) {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMembers,
    ],
    // Respond to DMs and messages normally; no need for privileged partials.
    allowedMentions: { parse: ["users"], repliedUser: false },
  });

  const queues = new Map(); // channelId -> promise tail, serializes agent turns

  const enqueue = (channelId, task) => {
    const prev = queues.get(channelId) ?? Promise.resolve();
    const next = prev.then(task, task);
    queues.set(
      channelId,
      next.catch(() => {}).finally(() => {
        if (queues.get(channelId) === next) queues.delete(channelId);
      }),
    );
    return next;
  };

  client.once(Events.ClientReady, () => {
    app.log.info(`Caduceus online as ${client.user.tag} (${client.user.id}) — ${client.guilds.cache.size} guild(s)`);
    client.user.setPresence({ activities: [{ name: "over this server", type: ActivityType.Watching }], status: "online" });
    app.onReady?.(client);
  });

  client.on(Events.Error, (err) => app.log.error(`discord client error: ${err?.message ?? err}`));

  client.on(Events.MessageCreate, async (message) => {
    try {
      await handleMessage(app, client, message, enqueue);
    } catch (err) {
      app.log.error(`message handler error: ${err?.message ?? err}`);
    }
  });

  return client;
}

async function handleMessage(app, client, message, enqueue) {
  if (!client.user || message.author?.id === client.user.id || message.author?.bot) return;

  const config = app.config;
  const content = message.content ?? "";

  // Every user message reaches active profiles first — an immediate reaction,
  // no polling interval. isBot filters keep profiles from reacting to bots.
  app.profiles.dispatchMessage({
    id: message.id,
    content,
    channelId: message.channelId,
    guildId: message.guildId ?? null,
    authorId: message.author.id,
    authorName: message.member?.displayName ?? message.author.username,
    isBot: Boolean(message.author.bot),
    createdAt: new Date(message.createdTimestamp).toISOString(),
  });

  const prefix = config.bot?.prefix || "c!";
  const isDM = !message.guildId;
  const mentionsMe = Boolean(client.user && message.mentions?.users?.has(client.user.id));
  const hasPrefix = content.startsWith(prefix);

  if (isDM && config.bot?.respondToDMs === false) return;
  if (message.guildId && !isDM && !hasPrefix && !(mentionsMe && config.bot?.respondToMention !== false)) return;

  let text = content;
  if (hasPrefix) text = content.slice(prefix.length).trim();
  else if (mentionsMe) text = content.replace(/<@!?\d+>/g, "").trim();

  // Empty mention / bare prefix → status card, no model call needed.
  if (!text) {
    await safeSend(message, builtinStatus(app, client));
    return;
  }

  // Built-ins work with no model configured — that is deliberate: if the
  // provider is broken, the operator can still fix it from chat.
  if (hasPrefix) {
    const [head, ...rest] = text.split(/\s+/);
    const cmd = head.toLowerCase();
    const builtin = handleBuiltin(app, client, cmd, rest);
    if (builtin !== null) {
      await safeSend(message, builtin);
      return;
    }
  }

  await enqueue(message.channelId, async () => {
    if (message.channel?.sendTyping) await message.channel.sendTyping().catch(() => {});
    const historyLimit = app.config.autonomy?.historyLimit || 24;
    const history = await historyFromChannel(message.channel, historyLimit, client.user.id, message.id);

    const out = await app.agent.run({
      text,
      history,
      guild: message.guild ?? null,
      channel: message.channel ?? null,
    });
    const reply = (out.text || "").trim() || "Done.";
    for (const chunk of chunkText(reply)) {
      await message.channel.send({ content: chunk, allowedMentions: { parse: [] } });
    }
  });
}

async function safeSend(message, text) {
  const payload = { content: String(text).slice(0, 1990), allowedMentions: { parse: [] } };
  try {
    await message.reply(payload);
  } catch {
    try {
      await message.channel.send(payload);
    } catch (err) {
      logWarn(err);
    }
  }
}

function logWarn(err) {
  // Lazy import avoided: console is fine here, rare path.
  console.error(`reply failed: ${err?.message ?? err}`);
}

function builtinStatus(app, client) {
  const pool = app.pool.status();
  const profiles = app.profiles.status();
  const active = profiles.filter((p) => p.active).map((p) => p.name);
  const up = Math.floor(process.uptime() / 60);
  return [
    `**Caduceus** — up ${up}m — ${client.guilds.cache.size} guild(s)`,
    `provider: \`${pool.active}\` / \`${pool.model ?? "no model"}\` — policy \`${pool.policy}\`${pool.hasKey ? "" : " (no key set)"}`,
    `profiles: ${active.length ? active.join(", ") : "none active"} (${profiles.length} on disk)`,
    `prefix: \`${app.config.bot.prefix}\` — \`${app.config.bot.prefix}help\` for commands`,
  ].join("\n");
}

function handleBuiltin(app, client, cmd, args) {
  const config = app.config;
  switch (cmd) {
    case "help":
      return [
        "**Caduceus commands**",
        `Talk to me naturally: mention me or prefix with \`${config.bot.prefix}\` (anything not listed here goes to the model).`,
        `\`${config.bot.prefix}status\` — uptime, provider, active profiles`,
        `\`${config.bot.prefix}profiles\` — list profiles`,
        `\`${config.bot.prefix}settings\` — redacted config`,
        `\`${config.bot.prefix}provider list|use <name>|policy <rotate|never-stop>\` — model routing`,
        "Or just ask in plain language: \"watch chat overnight and delete scam links\".",
      ].join("\n");
    case "status":
      return builtinStatus(app, client);
    case "profiles": {
      const list = app.profiles.status();
      if (!list.length) return "No profiles yet. Ask me to create one, e.g. \"make a watchdog profile for scam links\".";
      return list.map((p) => `• **${p.name}** ${p.active ? "🟢 active" : "⚪ idle"}${p.persistent ? " [persistent]" : ""} — ${p.description || "no description"}`).join("\n").slice(0, 1990);
    }
    case "settings":
      return "```json\n" + JSON.stringify(redact(config), null, 1).slice(0, 1800) + "\n```";
    case "provider": {
      const sub = (args[0] || "list").toLowerCase();
      if (sub === "list") {
        const names = Object.keys(config.provider.providers || {});
        return names
          .map((n) => {
            const p = config.provider.providers[n];
            const mark = n === config.provider.active ? "→" : " ";
            return `${mark} **${n}** — model \`${p.model || "unset"}\` @ \`${p.baseUrl || "baseUrl unset"}\`${p.apiKey ? "" : " (no key)"}`;
          })
          .join("\n") + `\npolicy: \`${config.provider.policy}\` — order: ${config.provider.order.join(" → ")}`;
      }
      if (sub === "use") {
        const name = (args[1] || "").toLowerCase();
        if (!config.provider.providers[name]) return `unknown provider. Available: ${Object.keys(config.provider.providers).join(", ")}`;
        config.provider.active = name;
        saveConfig(app.home, config);
        return `active provider → **${name}**`;
      }
      if (sub === "policy") {
        const policy = (args[1] || "").toLowerCase();
        if (!["rotate", "never-stop"].includes(policy)) return "usage: provider policy <rotate|never-stop>";
        config.provider.policy = policy;
        saveConfig(app.home, config);
        return `provider policy → **${policy}**`;
      }
      return "usage: provider list | use <name> | policy <rotate|never-stop>";
    }
    case "ping":
      return "pong";
    default:
      return null;
  }
}
