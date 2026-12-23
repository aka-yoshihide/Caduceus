// Discord tool surface. Every call goes through the live discord.js client so
// permission errors, missing channels and rate limits surface as tool errors
// the model can read and react to, instead of crashing the bot.
import { ChannelType } from "discord.js";

const S = (v) => (v === undefined || v === null ? "" : String(v));

export function registerDiscordTools(registry, app) {
  const getClient = () => app.client;

  const needClient = () => {
    const client = getClient();
    if (!client) throw new Error("discord client not ready");
    return client;
  };

  const fetchGuild = async (guildId) => {
    const client = needClient();
    const guild = await client.guilds.fetch(S(guildId));
    if (!guild) throw new Error(`guild not found: ${guildId}`);
    return guild;
  };

  const fetchTextChannel = async (channelId) => {
    const client = needClient();
    const channel = await client.channels.fetch(S(channelId));
    if (!channel) throw new Error(`channel not found: ${channelId}`);
    if (!("messages" in channel) || typeof channel.send !== "function") {
      throw new Error(`channel ${channelId} is not a text channel`);
    }
    return channel;
  };

  const fetchMember = async (guildId, userId) => {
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
      run: async ({ guildId }) => {
        const guild = await fetchGuild(guildId);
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
      run: async ({ guildId }) => {
        const client = needClient();
        const guilds = guildId ? [await fetchGuild(guildId)] : [...client.guilds.cache.values()];
        const out = [];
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
              topic: "topic" in ch ? ch.topic ?? null : null,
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
      run: async ({ channelId, limit = 20 }) => {
        const channel = await fetchTextChannel(channelId);
        const fetched = await channel.messages.fetch({ limit: Math.min(100, Math.max(1, Number(limit) || 20)) });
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
      description: "Send a message to a text channel. Skips content longer than 2000 chars — keep messages concise.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          content: { type: "string" },
          replyToMessageId: { type: "string", description: "Optional message id to reply to." },
        },
        required: ["channelId", "content"],
      },
      run: async ({ channelId, content, replyToMessageId }) => {
        const channel = await fetchTextChannel(channelId);
        const body = { content: S(content).slice(0, 2000), allowedMentions: { parse: [] } };
        if (replyToMessageId) body.reply = { messageReference: S(replyToMessageId), failIfNotExists: false };
        const sent = await channel.send(body);
        return { id: sent.id, channelId: sent.channelId, content: sent.content };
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
      run: async ({ channelId, messageId, content }) => {
        const channel = await fetchTextChannel(channelId);
        const msg = await channel.messages.fetch(S(messageId));
        if (msg.author?.id !== needClient().user?.id) throw new Error("can only edit the bot's own messages");
        const edited = await msg.edit(S(content).slice(0, 2000));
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
      run: async ({ channelId, messageId, reason }) => {
        const channel = await fetchTextChannel(channelId);
        const msg = await channel.messages.fetch(S(messageId));
        await msg.delete(reason ? `[caduceus] ${reason}` : undefined);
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
      run: async ({ channelId, messageId, emoji }) => {
        const channel = await fetchTextChannel(channelId);
        const msg = await channel.messages.fetch(S(messageId));
        await msg.react(S(emoji));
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
      run: async ({ guildId }) => {
        const guild = await fetchGuild(guildId);
        const roles = await guild.roles.fetch();
        return [...roles.values()]
          .sort((a, b) => b.position - a.position)
          .map((r) => ({ id: r.id, name: r.name, color: r.hexColor, position: r.position, members: r.members?.size ?? 0, managed: r.managed }));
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
      run: async ({ guildId, name, color, hoist, mentionable }) => {
        const guild = await fetchGuild(guildId);
        const role = await guild.roles.create({
          name: S(name),
          color: color || undefined,
          hoist: Boolean(hoist),
          mentionable: Boolean(mentionable),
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
      run: async ({ guildId, userId, roleId, reason }) => {
        const member = await fetchMember(guildId, userId);
        await member.roles.add(S(roleId), reason ? `[caduceus] ${reason}` : undefined);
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
      run: async ({ guildId, userId, roleId, reason }) => {
        const member = await fetchMember(guildId, userId);
        await member.roles.remove(S(roleId), reason ? `[caduceus] ${reason}` : undefined);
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
      run: async ({ guildId, limit = 50 }) => {
        const guild = await fetchGuild(guildId);
        const members = await guild.members.fetch({ limit: Math.min(200, Math.max(1, Number(limit) || 50)) });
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
      run: async ({ guildId, userId }) => {
        const m = await fetchMember(guildId, userId);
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
      run: async ({ guildId, userId, minutes, reason }) => {
        const member = await fetchMember(guildId, userId);
        const ms = Math.min(40320, Math.max(0, Number(minutes) || 0)) * 60_000;
        await member.timeout(ms > 0 ? ms : null, reason ? `[caduceus] ${reason}` : undefined);
        return { ok: true, minutes: ms / 60_000 };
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
      run: async ({ guildId, userId, reason }) => {
        const member = await fetchMember(guildId, userId);
        await member.kick(reason ? `[caduceus] ${reason}` : undefined);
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
      run: async ({ guildId, name, type = "text", topic, parentId }) => {
        const guild = await fetchGuild(guildId);
        const types = {
          text: ChannelType.GuildText,
          voice: ChannelType.GuildVoice,
          category: ChannelType.GuildCategory,
          announcement: ChannelType.GuildAnnouncement,
        };
        const ch = await guild.channels.create({
          name: S(name),
          type: types[type] ?? ChannelType.GuildText,
          topic: topic || undefined,
          parent: parentId || undefined,
          reason: "[caduceus] create_channel",
        });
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
      run: async ({ channelId, reason }) => {
        const client = needClient();
        const ch = await client.channels.fetch(S(channelId));
        if (!ch) throw new Error(`channel not found: ${channelId}`);
        await ch.delete(reason ? `[caduceus] ${reason}` : undefined);
        return { deleted: channelId };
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
      run: async ({ channelId, name, topic }) => {
        const client = needClient();
        const ch = await client.channels.fetch(S(channelId));
        if (!ch) throw new Error(`channel not found: ${channelId}`);
        const patch = {};
        if (name) patch.name = S(name);
        if (topic !== undefined) patch.topic = topic;
        const updated = await ch.edit(patch);
        return { id: updated.id, name: updated.name, topic: updated.topic ?? null };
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
      run: async ({ guildId, userId, content }) => {
        const member = await fetchMember(guildId, userId);
        const sent = await member.send({ content: S(content).slice(0, 2000), allowedMentions: { parse: [] } });
        return { id: sent.id };
      },
    });
}
