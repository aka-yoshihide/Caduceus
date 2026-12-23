// Discord intake: built-in commands (work without a model), mention/prefix/
// reply routing to the agent, profile event fan-out (messages, reactions,
// joins, deletes, ready, interactions, raw gateway dispatches), processing
// reactions, reasoning progress feed, chunked replies.
import {
  Client,
  GatewayIntentBits,
  Events,
  Partials,
  type Message,
  type PartialMessage,
  type MessageReaction,
  type PartialMessageReaction,
  type User,
  type PartialUser,
  type GuildMember,
  type PartialGuildMember,
} from "discord.js";
import { historyFromChannel } from "../agent/agent.js";
import { discordRest } from "../discord/rest.js";
import type { App } from "../types.js";
import type { ProfileReaction, ProfileMember, ProfileInteraction } from "../profiles/runtime.js";

const DEFAULT_CHUNK = 1900;

const trunc = (s: string, n: number): string => {
  const clean = String(s ?? "").replace(/\s+/g, " ").trim();
  return clean.length > n ? clean.slice(0, n) + "…" : clean;
};

function chunkSize(app: App): number {
  return Math.max(200, Math.min(2000, Number(app.config.bot?.maxMessageChars) || DEFAULT_CHUNK));
}

function chunkText(text: string, size = DEFAULT_CHUNK): string[] {
  const chunk = Math.max(200, Math.min(2000, size));
  const clean = (text ?? "").trim() || "(empty reply)";
  if (clean.length <= chunk) return [clean];
  const out: string[] = [];
  let rest = clean;
  while (rest.length) {
    let cut = rest.lastIndexOf("\n", chunk);
    if (cut < chunk * 0.5) cut = rest.lastIndexOf(" ", chunk);
    if (cut < chunk * 0.5) cut = chunk;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return out;
}

async function react(app: App, channelId: string, messageId: string, emoji: string): Promise<void> {
  try {
    await discordRest(
      app.config.token,
      "PUT",
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
      {},
      app.config.discord,
    );
  } catch {
    /* missing permissions on reactions must not break processing */
  }
}

async function unreact(app: App, channelId: string, messageId: string, emoji: string): Promise<void> {
  try {
    await discordRest(
      app.config.token,
      "DELETE",
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
      {},
      app.config.discord,
    );
  } catch {
    /* ignore */
  }
}

function reactionPayload(reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser): ProfileReaction {
  const msg = reaction.message as Message | PartialMessage;
  const emoji = reaction.emoji;
  return {
    messageId: msg.id,
    channelId: msg.channelId ?? (reaction as { message?: { channelId?: string } }).message?.channelId ?? null,
    guildId: msg.guildId ?? null,
    messageAuthorId: msg.author?.id ?? null,
    userId: user.id,
    username: user.username ?? "",
    bot: Boolean(user.bot),
    emoji: emoji?.id ? `<:${emoji.name}:${emoji.id}>` : (emoji?.name ?? ""),
    emojiName: emoji?.name ?? "",
    emojiId: emoji?.id ?? null,
    custom: Boolean(emoji?.id),
    animated: Boolean((emoji as { animated?: boolean } | undefined)?.animated),
  };
}

// Reaction events often arrive on uncached messages/reactions. Fetch the
// partials before building the payload so profiles always get channel and
// message author even after a restart.
async function hydrateReaction(reaction: MessageReaction | PartialMessageReaction): Promise<void> {
  try {
    if (reaction.partial) await reaction.fetch();
    const msg = reaction.message as Message | PartialMessage;
    if (msg.partial) await msg.fetch();
  } catch {
    /* deleted or inaccessible — payload uses what's cached */
  }
}

function memberPayload(member: GuildMember | PartialGuildMember): ProfileMember {
  const roles = [...(member.roles?.cache?.keys?.() ?? [])].filter((id) => id !== member.guild?.id);
  return {
    id: member.id,
    username: member.user?.username ?? "",
    displayName: member.displayName ?? member.user?.username ?? "",
    bot: Boolean(member.user?.bot),
    guildId: member.guild?.id ?? null,
    joinedAt: member.joinedAt?.toISOString() ?? null,
    accountCreated: member.user?.createdAt?.toISOString() ?? null,
    roles,
  };
}

function messagePayload(message: Message | PartialMessage): {
  id: string;
  content: string;
  channelId: string | null;
  guildId: string | null;
  authorId: string | null;
  authorName: string;
  isBot: boolean;
  createdAt: string | null;
} {
  return {
    id: message.id,
    content: message.content ?? "",
    channelId: message.channelId ?? null,
    guildId: message.guildId ?? null,
    authorId: message.author?.id ?? null,
    authorName: message.author?.username ?? "",
    isBot: Boolean(message.author?.bot),
    createdAt: message.createdAt?.toISOString() ?? null,
  };
}

export function createClient(app: App): Client {
  const client = new Client({
    // Every non-privileged intent plus Message Content and Server Members.
    // Presence is deliberately omitted: it needs portal approval and a
    // denied privileged intent closes the gateway with 4014.
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildModeration,
      GatewayIntentBits.GuildEmojisAndStickers,
      GatewayIntentBits.GuildIntegrations,
      GatewayIntentBits.GuildWebhooks,
      GatewayIntentBits.GuildInvites,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.GuildMessageTyping,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.DirectMessageReactions,
      GatewayIntentBits.DirectMessageTyping,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildScheduledEvents,
      GatewayIntentBits.AutoModerationConfiguration,
      GatewayIntentBits.AutoModerationExecution,
      GatewayIntentBits.GuildMessagePolls,
      GatewayIntentBits.DirectMessagePolls,
    ],
    // Partials keep reaction/member/message events working for objects that
    // were not in cache (typical after a restart or on older messages).
    partials: [Partials.User, Partials.Channel, Partials.Message, Partials.Reaction, Partials.GuildMember],
  });

  client.once(Events.ClientReady, (c) => {
    app.log.info(`Caduceus online as ${c.user.tag} (${c.user.id}) — ${c.guilds.cache.size} guild(s)`);
    app.startedAt = Date.now();
    app.profiles.dispatchEvent("ready", {
      user: { id: c.user.id, username: c.user.username, tag: c.user.tag },
      guilds: c.guilds.cache.map((g) => ({ id: g.id, name: g.name })),
      at: new Date().toISOString(),
    });
    app.onReady?.(client);
  });

  // ── raw gateway fan-out ────────────────────────────────────────────────
  // Profiles subscribe with ctx.onRaw("MESSAGE_CREATE", fn) or ctx.onRaw("*").
  // Every dispatch the gateway sends after the identify handshake arrives here.
  client.on(Events.Raw, (packet: unknown) => {
    const p = packet as { t?: string; d?: unknown };
    if (!p?.t || p.d === undefined) return;
    app.profiles.dispatchEvent(`raw:${p.t}`, p.d);
    app.profiles.dispatchEvent("raw", { t: p.t, d: p.d });
  });

  // ── profile events ──────────────────────────────────────────────────────
  client.on(Events.InteractionCreate, (interaction) => {
    const i = interaction as unknown as Record<string, any>;
    const payload: ProfileInteraction = {
      id: i.id,
      token: i.token,
      type: i.type,
      data: i.data ?? null,
      guildId: i.guildId ?? i.guild_id ?? null,
      channelId: i.channelId ?? i.channel_id ?? null,
      userId: i.user?.id ?? i.member?.user?.id ?? null,
      username: i.user?.username ?? i.member?.user?.username ?? "",
      member: i.member ? { roles: i.member.roles ?? [], nick: i.member.nick ?? null } : null,
      message: i.message ? { id: i.message.id, content: i.message.content ?? "" } : null,
      customId: i.customId ?? i.data?.custom_id ?? null,
      commandName: i.commandName ?? i.data?.name ?? null,
      componentType: i.componentType ?? i.data?.component_type ?? null,
      values: i.values ?? i.data?.values ?? null,
    };
    app.profiles.dispatchEvent("interaction", payload);
  });

  client.on(Events.MessageReactionAdd, async (reaction, user) => {
    if (user.bot) return;
    await hydrateReaction(reaction);
    app.profiles.dispatchEvent("reactionAdd", reactionPayload(reaction, user));
  });

  client.on(Events.MessageReactionRemove, async (reaction, user) => {
    if (user.bot) return;
    await hydrateReaction(reaction);
    app.profiles.dispatchEvent("reactionRemove", reactionPayload(reaction, user));
  });

  client.on(Events.GuildMemberAdd, (member) => {
    app.profiles.dispatchEvent("memberJoin", memberPayload(member));
  });

  client.on(Events.GuildMemberRemove, (member) => {
    app.profiles.dispatchEvent("memberLeave", memberPayload(member));
  });

  client.on(Events.MessageUpdate, (oldMessage, newMessage) => {
    if (newMessage.author?.bot) return;
    const payload = messagePayload(newMessage);
    const oldContent = oldMessage?.content ?? "";
    if (oldContent && oldContent === payload.content) return;
    app.profiles.dispatchEvent("messageUpdate", { ...payload, previousContent: oldContent });
  });

  client.on(Events.MessageDelete, (message) => {
    if (message.author?.bot) return;
    app.profiles.dispatchEvent("messageDelete", messagePayload(message));
  });

  // ── message routing ─────────────────────────────────────────────────────
  client.on(Events.MessageCreate, async (message) => {
    let statusStarted = false;
    let statusFailed = false;
    let processingEmoji = "";
    const channelId = message.channelId;
    const messageId = message.id;
    try {
      if (message.author?.bot) return;
      // Profiles see every non-bot message first, whatever routing decides.
      app.profiles.dispatchMessage({
        id: message.id,
        content: message.content ?? "",
        channelId: message.channelId,
        guildId: message.guildId ?? null,
        authorId: message.author?.id ?? "",
        authorName: message.author?.username ?? "",
        isBot: false,
        createdAt: message.createdAt?.toISOString() ?? new Date().toISOString(),
      });

      const content = (message.content ?? "").trim();
      if (!content) return;
      const config = app.config;
      // Owner lock: with bot.ownerId set, the bot's entire context is that
      // user's DMs and messages that summon it (mention, reply, prefix).
      // Everyone else's messages still fan out to profiles above.
      const ownerId = String(config.bot?.ownerId ?? "").trim();
      if (ownerId && message.author?.id !== ownerId) return;
      const botId = client.user?.id ?? null;
      const mention = botId ? `<@${botId}>` : null;
      const mentionRaw = botId ? `<@!${botId}>` : null;
      const isMention = Boolean(
        config.bot?.respondToMention !== false && mention &&
          (content.startsWith(mention) || content.startsWith(mentionRaw ?? "")),
      );
      const prefix = config.bot?.prefix || "c!";
      const isPrefix = config.bot?.respondToPrefix !== false && content.startsWith(prefix);
      const isDM = !message.guildId;

      // Reply directly to a message the bot sent = a summon, same as mention.
      let isReplyToBot = false;
      const refId = message.reference?.messageId;
      if (!isMention && !isPrefix && refId && botId && config.bot?.respondToReplies !== false) {
        try {
          const ref = await discordRest(
            config.token,
            "GET",
            `/channels/${channelId}/messages/${refId}`,
            {},
            config.discord,
          );
          isReplyToBot = ref.ok && ref.data?.author?.id === botId;
        } catch {
          /* reference gone or unreadable */
        }
      }

      let text: string | null = null;
      if (isMention) {
        text = content.replace(/^<@!?\d+>\s*/i, "").trim();
      } else if (isPrefix) {
        text = content.slice(prefix.length).trim();
      } else if (isReplyToBot) {
        text = content;
      } else if (isDM && config.bot?.respondToDMs) {
        text = content;
      } else {
        return;
      }

      // Processing indicator: configurable emoji while working, swapped for
      // the done or error emoji once the reply has been sent (cleanup in finally).
      const reactions = config.bot?.processingReactions;
      if (reactions?.enabled !== false) {
        processingEmoji = reactions?.processingEmoji || "🟡";
        await react(app, channelId, messageId, processingEmoji);
        statusStarted = true;
      }

      if (!text) {
        const p = app.pool.status();
        await message.reply({
          content: `Caduceus online — provider ${p.active} (${p.policy}), profiles ${app.profiles.status().filter((x) => x.active).length} active. Say something or use c!help.`,
          allowedMentions: { parse: [] },
        });
        return;
      }

      if (config.bot?.builtins !== false && (text === "help" || text.startsWith("help "))) {
        await message.reply({ content: helpText(), allowedMentions: { parse: [] } });
        return;
      }
      if (config.bot?.builtins !== false && (text === "status" || text.startsWith("status"))) {
        await message.reply({ content: statusText(app), allowedMentions: { parse: [] } });
        return;
      }
      if (config.bot?.builtins !== false && (text === "profiles" || text.startsWith("profiles"))) {
        await message.reply({ content: profilesText(app), allowedMentions: { parse: [] } });
        return;
      }
      if (config.bot?.builtins !== false && (text === "settings" || text.startsWith("settings"))) {
        const { redact } = await import("../config.js");
        await message.reply({ content: "```json\n" + JSON.stringify(redact(app.config), null, 2).slice(0, 1500) + "\n```", allowedMentions: { parse: [] } });
        return;
      }
      if (config.bot?.builtins !== false && text.startsWith("provider")) {
        await message.reply({ content: await providerCommand(app, text), allowedMentions: { parse: [] } });
        return;
      }
      if (config.bot?.builtins !== false && text === "ping") {
        const ws = client.ws.ping;
        await message.reply({ content: `pong (ws ${Number.isFinite(ws) ? Math.round(ws) + "ms" : "measuring"})`, allowedMentions: { parse: [] } });
        return;
      }

      // Model turn. History is filtered to the owner and the bot so context
      // stays limited to the owner's DMs and summoning messages.
      const history = await historyFromChannel(
        message.channel as unknown as Parameters<typeof historyFromChannel>[0],
        Number(config.autonomy?.historyLimit) || 24,
        botId,
        message.id,
        ownerId || null,
      );

      // Reasoning feed: every reasoning snippet / tool call / result goes to
      // the channel truncated and rate-limited, in order, before the final
      // reply. All knobs live under reasoning.* so settings_set changes them.
      const reasoningCfg = config.reasoning || {};
      const feedEnabled = reasoningCfg.enabled !== false;
      const perSecond = Math.max(0, Number(reasoningCfg.perSecond) || 0);
      const maxPostChars = chunkSize(app);
      const reasoningChars = Math.max(40, Number(reasoningCfg.truncateChars) || 300);
      const toolCallChars = Math.max(40, Number(reasoningCfg.toolCallChars) || 250);
      const toolResultChars = Math.max(40, Number(reasoningCfg.toolResultChars) || 250);
      const prefixes = reasoningCfg.prefixes || ({} as Record<string, string>);
      const preReason = prefixes.reasoning ?? "💭";
      const preToolCall = prefixes.toolCall ?? "🔧";
      const preToolResult = prefixes.toolResult ?? "↩";
      const preToolError = prefixes.toolError ?? "⚠";
      let nextSlot = 0;
      let progressChain: Promise<void> = Promise.resolve();
      const postProgress = (line: string) => {
        if (!feedEnabled) return;
        progressChain = progressChain.then(async () => {
          if (perSecond > 0) {
            const now = Date.now();
            const wait = Math.max(0, nextSlot - now);
            nextSlot = Math.max(now, nextSlot) + 1000 / perSecond;
            if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          }
          try {
            await discordRest(config.token, "POST", `/channels/${channelId}/messages`, {
              body: { content: line.slice(0, maxPostChars), allowed_mentions: { parse: [] } },
            }, config.discord);
          } catch {
            /* progress is best-effort */
          }
        });
      };

      const out = await app.agent.run({
        text,
        history,
        guild: message.guild ? { id: message.guild.id, name: message.guild.name } : null,
        channel: { id: message.channelId, name: (message.channel as { name?: string }).name ?? undefined },
        onProgress: (ev) => {
          if (ev.kind === "reasoning") {
            if (ev.source === "interim" && reasoningCfg.interimContent === false) return;
            postProgress(`${preReason} ${trunc(ev.text, reasoningChars)}`);
          } else if (ev.kind === "tool_call") {
            if (reasoningCfg.toolCalls === false) return;
            postProgress(`${preToolCall} ${ev.name}(${trunc(ev.arguments, toolCallChars)})`);
          } else {
            if (reasoningCfg.toolResults === false) return;
            postProgress(`${ev.ok ? preToolResult : preToolError} ${ev.name} ${trunc(ev.preview, toolResultChars)}`);
          }
        },
      });
      await progressChain;
      for (const part of chunkText(out.text, chunkSize(app))) {
        await message.reply({ content: part, allowedMentions: { parse: [] } });
      }
    } catch (err) {
      statusFailed = true;
      app.log.error(`message handler error: ${(err as Error)?.stack ?? err}`);
      try {
        await message.reply({ content: `Handler error: ${(err as Error)?.message ?? err}`.slice(0, 1900), allowedMentions: { parse: [] } });
      } catch {
        /* channel gone */
      }
    } finally {
      if (statusStarted) {
        await unreact(app, channelId, messageId, processingEmoji);
        const r = app.config.bot?.processingReactions;
        if (r?.enabled !== false) {
          await react(app, channelId, messageId, statusFailed ? r?.errorEmoji || "🔴" : r?.doneEmoji || "🟢");
        }
      }
    }
  });

  client.on(Events.Error, (err) => app.log.warn(`discord client error: ${err.message}`));
  return client;
}

function helpText(): string {
  return [
    "**Caduceus built-ins** (work without a model configured):",
    "`c!status` — provider, policy, uptime, profiles",
    "`c!profiles` — profile list with active state",
    "`c!settings` — redacted config",
    "`c!provider list` — providers, model, key presence",
    "`c!provider use <name>` — switch active provider",
    "`c!provider policy <rotate|never-stop>` — routing policy",
    "`c!ping` — gateway latency",
    "",
    "Address the bot by mention, reply to one of its messages, or DM it. Everything else goes to the model.",
  ].join("\n");
}

function statusText(app: App): string {
  const p = app.pool.status();
  const up = app.startedAt ? Math.round((Date.now() - app.startedAt) / 1000) : 0;
  const activeProfiles = app.profiles.status().filter((x) => x.active).map((x) => x.name);
  const mcp = app.mcp.status();
  const lines = [
    `home: ${app.home}`,
    `uptime: ${up}s`,
    `provider: ${p.active} (policy ${p.policy}, model ${p.model ?? "unset"})`,
    `order: ${p.order.join(" → ")}`,
    `profiles: ${activeProfiles.length ? activeProfiles.join(", ") : "none active"}`,
    `mcp: ${mcp.filter((s) => s.connected).length}/${mcp.length} connected`,
  ];
  return "```\n" + lines.join("\n") + "\n```";
}

function profilesText(app: App): string {
  const list = app.profiles.status();
  if (!list.length) return "No profiles yet. Ask the model to create one — e.g. \"create a profile that ...\".";
  const lines = list.map(
    (p) => `${p.active ? "●" : "○"} ${p.name}${p.persistent ? " [persistent]" : ""} — ${p.description || "(no description)"}`,
  );
  return "```\n" + lines.join("\n").slice(0, 1800) + "\n```";
}

async function providerCommand(app: App, text: string): Promise<string> {
  const [, sub, name] = text.split(/\s+/);
  const config = app.config;
  if (!sub || sub === "list") {
    const lines = Object.entries(config.provider.providers).map(([key, p]) => {
      const envKey = `${key.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
      const hasKey = Boolean(p.apiKey || process.env[envKey]);
      return `${key === config.provider.active ? "→" : " "} ${key} — model ${p.model || "unset"}, ${p.baseUrl || "no baseUrl"}, key ${hasKey ? "set" : "missing"}`;
    });
    return ["```", `policy: ${config.provider.policy}`, `order: ${config.provider.order.join(" → ")}`, ...lines, "```"].join("\n");
  }
  if (sub === "use") {
    const key = String(name || "").trim();
    if (!config.provider.providers[key]) return `Unknown provider \`${key}\`. Have: ${Object.keys(config.provider.providers).join(", ")}.`;
    config.provider.active = key;
    const { saveConfig } = await import("../config.js");
    saveConfig(app.home, config);
    app.onConfigChange?.("provider.active");
    return `Active provider: **${key}**.`;
  }
  if (sub === "policy") {
    const policy = String(name || "").trim();
    if (policy !== "rotate" && policy !== "never-stop") return "Policy must be `rotate` or `never-stop`.";
    config.provider.policy = policy;
    const { saveConfig } = await import("../config.js");
    saveConfig(app.home, config);
    app.onConfigChange?.("provider.policy");
    return `Provider policy: **${policy}**.`;
  }
  return "Usage: `c!provider list | use <name> | policy <rotate|never-stop>`";
}
