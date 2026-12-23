// Discord tool surface. Every call goes through the live discord.js client so
// permission errors, missing channels and rate limits surface as tool errors
// the model can read and react to, instead of crashing the bot.
import {
  ChannelType,
  type Client,
  type Guild,
  type GuildMember,
  type MessageManager,
  type TextBasedChannel,
} from "discord.js";
import type { App } from "../types.js";
import type { ToolRegistry } from "./registry.js";

const S = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

const str = (args: Record<string, unknown>, key: string): string => S(args[key]);
const num = (args: Record<string, unknown>, key: string, fallback: number): number => {
  const n = Number(args[key]);
  return Number.isFinite(n) ? n : fallback;
};

export function registerDiscordTools(registry: ToolRegistry, app: App): void {
  const needClient = (): Client => {
    const client = app.client;
    if (!client) throw new Error("discord client not ready");
    return client;
  };

  const fetchGuild = async (guildId: string): Promise<Guild> => {
    const client = needClient();
    const guild = await client.guilds.fetch(S(guildId));
    if (!guild) throw new Error(`guild not found: ${guildId}`);
    return guild;
  };

  const fetchTextChannel = async (channelId: string): Promise<TextBasedChannel & { messages: MessageManager }> => {
    const client = needClient();
    const channel = await client.channels.fetch(S(channelId));
    if (!channel) throw new Error(`channel not found: ${channelId}`);
    if (!channel.isTextBased() || !("messages" in channel)) {
      throw new Error(`channel ${channelId} is not a text channel`);
    }
    return channel as TextBasedChannel & { messages: MessageManager };
  };

  const fetchMember = async (guildId: string, userId: string): Promise<GuildMember> => {
    const guild = await fetchGuild(guildId);
    return guild.members.fetch(S(userId));
  };

  registry
    .define("discord_list_guilds", {
      description: "List every Discord server this bot is in, with id, name, and member count.",
      parameters: { type: "object", properties: {} },
      run: async () => {
        const client = needClient();
        return client.guilds.cache.map((g) => ({ id: g.id, name: g.name, members: g.memberCount }));
      },
    })
    .define("discord_guild_info", {
      description: "Get details of a server: name, owner, member count, channel count, description.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string", description: "Server id." } },
        required: ["guildId"],
      },
      run: async (args) => {
        const guild = await fetchGuild(str(args, "guildId"));
        return {
          id: guild.id,
          name: guild.name,
          ownerId: guild.ownerId,
          description: guild.description,
          memberCount: guild.memberCount,
          channels: guild.channels.cache.size,
          roles: guild.roles.cache.size,
          createdAt: guild.createdAt?.toISOString(),
        };
      },
    })
    .define("discord_list_channels", {
      description: "List channels in a server (or all servers when guildId omitted): id, name, type, parent, topic.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string", description: "Server id; optional." } },
      },
      run: async (args) => {
        const client = needClient();
        const guildId = str(args, "guildId");
        const guilds = guildId ? [await fetchGuild(guildId)] : [...client.guilds.cache.values()];
        const out: unknown[] = [];
        for (const guild of guilds) {
          const channels = await guild.channels.fetch();
          for (const ch of channels.values()) {
            if (!ch) continue;
            out.push({
              id: ch.id,
              guildId: guild.id,
              name: ch.name,
              type: ch.type,
              parentId: ch.parentId,
              topic: "topic" in ch ? ((ch as { topic?: string | null }).topic ?? null) : null,
            });
          }
        }
        return out;
      },
    })
    .define("discord_get_messages", {
      description: "Read the most recent messages in a channel, oldest first. Each has id, author, content, timestamp.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        },
        required: ["channelId"],
      },
      run: async (args) => {
        const channel = await fetchTextChannel(str(args, "channelId"));
        const limit = Math.min(100, Math.max(1, num(args, "limit", 20)));
        const fetched = await channel.messages.fetch({ limit });
        return [...fetched.values()]
          .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
          .map((m) => ({
            id: m.id,
            authorId: m.author?.id,
            author: m.author?.username,
            bot: Boolean(m.author?.bot),
            content: m.content,
            createdAt: m.createdAt?.toISOString(),
            attachments: m.attachments?.size ?? 0,
          }));
      },
    })
    .define("discord_send_message", {
      description: "Send a message to a text channel. Content longer than 2000 chars is cut — keep messages concise.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          content: { type: "string" },
          replyToMessageId: { type: "string", description: "Optional message id to reply to." },
        },
        required: ["channelId", "content"],
      },
      run: async (args) => {
        const channel = await fetchTextChannel(str(args, "channelId"));
        const replyToMessageId = str(args, "replyToMessageId");
        const body: Record<string, unknown> = {
          content: S(args["content"]).slice(0, 2000),
          allowedMentions: { parse: [] },
        };
        if (replyToMessageId) body.reply = { messageReference: replyToMessageId, failIfNotExists: false };
        const sent = await (channel as unknown as { send: (body: unknown) => Promise<{ id: string; channel_id?: string; channelId?: string; content: string }> }).send(body);
        return { id: sent.id, channelId: sent.channelId ?? sent.channel_id ?? null, content: sent.content };
      },
    })
    .define("discord_edit_message", {
      description: "Edit a message the bot sent. Only pass messages authored by this bot.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          messageId: { type: "string" },
          content: { type: "string" },
        },
        required: ["channelId", "messageId", "content"],
      },
      run: async (args) => {
        const channel = await fetchTextChannel(str(args, "channelId"));
        const msg = await channel.messages.fetch(str(args, "messageId"));
        if (msg.author?.id !== needClient().user?.id) throw new Error("can only edit the bot's own messages");
        const edited = await msg.edit(S(args["content"]).slice(0, 2000));
        return { id: edited.id, content: edited.content };
      },
    })
    .define("discord_delete_message", {
      description: "Delete a message in a channel. Bot needs Manage Messages to delete other users' messages.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          messageId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["channelId", "messageId"],
      },
      run: async (args) => {
        const channel = await fetchTextChannel(str(args, "channelId"));
        const msg = await channel.messages.fetch(str(args, "messageId"));
        await (msg as unknown as { delete: (reason?: string) => Promise<unknown> }).delete(str(args, "reason") ? `[caduceus] ${str(args, "reason")}` : undefined);
        return { deleted: msg.id };
      },
    })
    .define("discord_add_reaction", {
      description: "Add an emoji reaction to a message. Unicode emoji or custom emoji id.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          messageId: { type: "string" },
          emoji: { type: "string" },
        },
        required: ["channelId", "messageId", "emoji"],
      },
      run: async (args) => {
        const channel = await fetchTextChannel(str(args, "channelId"));
        const msg = await channel.messages.fetch(str(args, "messageId"));
        await msg.react(str(args, "emoji"));
        return { reacted: true };
      },
    })
    .define("discord_list_roles", {
      description: "List roles in a server: id, name, color, position, members with the role.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" } },
        required: ["guildId"],
      },
      run: async (args) => {
        const guild = await fetchGuild(str(args, "guildId"));
        const roles = await guild.roles.fetch();
        return [...roles.values()]
          .sort((a, b) => b.position - a.position)
          .map((r) => ({
            id: r.id,
            name: r.name,
            color: r.hexColor,
            position: r.position,
            members: r.members?.size ?? 0,
            managed: r.managed,
          }));
      },
    })
    .define("discord_create_role", {
      description: "Create a role. Optional hex color like #ffcc00 and hoist flag.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          name: { type: "string" },
          color: { type: "string" },
          hoist: { type: "boolean" },
          mentionable: { type: "boolean" },
        },
        required: ["guildId", "name"],
      },
      run: async (args) => {
        const guild = await fetchGuild(str(args, "guildId"));
        const role = await guild.roles.create({
          name: str(args, "name"),
          color: (str(args, "color") || undefined) as never,
          hoist: Boolean(args["hoist"]),
          mentionable: Boolean(args["mentionable"]),
          reason: "[caduceus] create_role",
        });
        return { id: role.id, name: role.name };
      },
    })
    .define("discord_add_role", {
      description: "Give a role to a member.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          userId: { type: "string" },
          roleId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["guildId", "userId", "roleId"],
      },
      run: async (args) => {
        const member = await fetchMember(str(args, "guildId"), str(args, "userId"));
        await member.roles.add(str(args, "roleId"), str(args, "reason") ? `[caduceus] ${str(args, "reason")}` : undefined);
        return { ok: true };
      },
    })
    .define("discord_remove_role", {
      description: "Remove a role from a member.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          userId: { type: "string" },
          roleId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["guildId", "userId", "roleId"],
      },
      run: async (args) => {
        const member = await fetchMember(str(args, "guildId"), str(args, "userId"));
        await member.roles.remove(str(args, "roleId"), str(args, "reason") ? `[caduceus] ${str(args, "reason")}` : undefined);
        return { ok: true };
      },
    })
    .define("discord_list_members", {
      description: "List server members with id, username, nickname, bot flag, joined timestamp, and roles.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        },
        required: ["guildId"],
      },
      run: async (args) => {
        const guild = await fetchGuild(str(args, "guildId"));
        const limit = Math.min(200, Math.max(1, num(args, "limit", 50)));
        const members = await guild.members.fetch({ limit });
        return [...members.values()].map((m) => ({
          id: m.id,
          username: m.user?.username,
          displayName: m.displayName,
          bot: Boolean(m.user?.bot),
          joinedAt: m.joinedAt?.toISOString(),
          roles: [...m.roles.cache.keys()].filter((id) => id !== guild.id),
        }));
      },
    })
    .define("discord_member_info", {
      description: "Get one member: roles, join date, account creation date, timeout status.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" }, userId: { type: "string" } },
        required: ["guildId", "userId"],
      },
      run: async (args) => {
        const m = await fetchMember(str(args, "guildId"), str(args, "userId"));
        return {
          id: m.id,
          username: m.user?.username,
          displayName: m.displayName,
          bot: Boolean(m.user?.bot),
          accountCreated: m.user?.createdAt?.toISOString(),
          joinedAt: m.joinedAt?.toISOString(),
          roles: [...m.roles.cache.keys()],
          timedOutUntil: m.communicationDisabledUntil?.toISOString() ?? null,
        };
      },
    })
    .define("discord_timeout_member", {
      description: "Time a member out (cannot send messages) for N minutes. minutes=0 removes an existing timeout. Max 40320 minutes (28 days).",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          userId: { type: "string" },
          minutes: { type: "integer", minimum: 0, maximum: 40320 },
          reason: { type: "string" },
        },
        required: ["guildId", "userId", "minutes"],
      },
      run: async (args) => {
        const member = await fetchMember(str(args, "guildId"), str(args, "userId"));
        const minutes = Math.min(40320, Math.max(0, num(args, "minutes", 0)));
        const ms = minutes * 60_000;
        await member.timeout(ms > 0 ? ms : null, str(args, "reason") ? `[caduceus] ${str(args, "reason")}` : undefined);
        return { ok: true, minutes };
      },
    })
    .define("discord_kick_member", {
      description: "Kick a member from the server. Needs Kick Members and a role above theirs.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          userId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["guildId", "userId"],
      },
      run: async (args) => {
        const member = await fetchMember(str(args, "guildId"), str(args, "userId"));
        await member.kick(str(args, "reason") ? `[caduceus] ${str(args, "reason")}` : undefined);
        return { ok: true };
      },
    })
    .define("discord_create_channel", {
      description: "Create a channel. type is 'text' (default), 'voice', 'category', or 'announcement'.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          name: { type: "string" },
          type: { type: "string", enum: ["text", "voice", "category", "announcement"], default: "text" },
          topic: { type: "string" },
          parentId: { type: "string" },
        },
        required: ["guildId", "name"],
      },
      run: async (args) => {
        const guild = await fetchGuild(str(args, "guildId"));
        const types: Record<string, ChannelType> = {
          text: ChannelType.GuildText,
          voice: ChannelType.GuildVoice,
          category: ChannelType.GuildCategory,
          announcement: ChannelType.GuildAnnouncement,
        };
        const ch = (await guild.channels.create({
          name: str(args, "name"),
          type: (types[str(args, "type")] ?? ChannelType.GuildText) as never,
          topic: str(args, "topic") || undefined,
          parent: str(args, "parentId") || undefined,
          reason: "[caduceus] create_channel",
        })) as { id: string; name: string; type: string };
        return { id: ch.id, name: ch.name, type: ch.type };
      },
    })
    .define("discord_delete_channel", {
      description: "Delete a channel by id. Needs Manage Channels. Use only when the user asked or a profile rule demands it.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["channelId"],
      },
      run: async (args) => {
        const client = needClient();
        const ch = await client.channels.fetch(str(args, "channelId"));
        if (!ch) throw new Error(`channel not found: ${args["channelId"]}`);
        await ch.delete(str(args, "reason") ? `[caduceus] ${str(args, "reason")}` : undefined);
        return { deleted: str(args, "channelId") };
      },
    })
    .define("discord_rename_channel", {
      description: "Rename a channel or change its topic.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          name: { type: "string" },
          topic: { type: "string" },
        },
        required: ["channelId"],
      },
      run: async (args) => {
        const client = needClient();
        const ch = await client.channels.fetch(str(args, "channelId"));
        if (!ch) throw new Error(`channel not found: ${args["channelId"]}`);
        const patch: Record<string, unknown> = {};
        const name = str(args, "name");
        if (name) patch.name = name;
        if (args["topic"] !== undefined) patch.topic = args["topic"];
        const updated = await (ch as unknown as { edit: (patch: unknown) => Promise<{ id: string; name: string; topic?: string | null }> }).edit(patch);
        return { id: updated.id, name: updated.name, topic: (updated as { topic?: string | null }).topic ?? null };
      },
    })
    .define("discord_send_dm", {
      description: "Direct-message a server member by user id. Use sparingly; some users disable DMs.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          userId: { type: "string" },
          content: { type: "string" },
        },
        required: ["guildId", "userId", "content"],
      },
      run: async (args) => {
        const member = await fetchMember(str(args, "guildId"), str(args, "userId"));
        const sent = await member.send({ content: S(args["content"]).slice(0, 2000), allowedMentions: { parse: [] } });
        return { id: sent.id };
      },
    });
}
