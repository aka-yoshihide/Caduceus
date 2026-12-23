// Discord tool surface. Every call goes through Discord's REST API with the
// bot token so permission errors, missing channels and rate limits surface as
// tool errors the model can read and react to. discord_api is the raw escape
// hatch: any endpoint the bot token can reach (everything a Discord gateway /
// bot app allows), while the named tools cover the common surface directly.
import type { App } from "../types.js";
import type { ToolRegistry } from "./registry.js";
import { discordRest, discordRestOrThrow, discordErrorMessage } from "../discord/rest.js";

const S = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

const str = (args: Record<string, unknown>, key: string): string => S(args[key]);
const num = (args: Record<string, unknown>, key: string, fallback: number): number => {
  const n = Number(args[key]);
  return Number.isFinite(n) ? n : fallback;
};
// Model-facing JSON params (embeds, components, poll, patch) may arrive as an
// object or as a JSON string depending on the provider's tool-call encoding.
const obj = (args: Record<string, unknown>, key: string): any => {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      throw new Error(`${key} must be valid JSON`);
    }
  }
  return v;
};
const bool = (args: Record<string, unknown>, key: string): boolean | undefined =>
  args[key] === undefined || args[key] === null ? undefined : Boolean(args[key]) && args[key] !== "false";

export function registerDiscordTools(registry: ToolRegistry, app: App): void {
  const api = async (method: string, path: string, body?: unknown, reason?: string): Promise<any> => {
    return discordRestOrThrow(app.config.token, method, path, {
      body,
      reason: reason ? `[caduceus] ${reason}` : "[caduceus]",
    }, app.config.discord);
  };

  const qs = (params: Record<string, unknown>): string => {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === "") continue;
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    }
    return parts.length ? `?${parts.join("&")}` : "";
  };

  // Message payload shared by send/edit/webhook/forum: content, embeds,
  // components (buttons/selects), poll, sticker_ids, tts, allowed mentions.
  const messageBody = (args: Record<string, unknown>): Record<string, unknown> => {
    const body: Record<string, unknown> = {};
    const content = str(args, "content");
    if (content) body.content = content.slice(0, 2000);
    const embeds = obj(args, "embeds");
    if (embeds) body.embeds = embeds;
    const components = obj(args, "components");
    if (components) body.components = components;
    const poll = obj(args, "poll");
    if (poll) body.poll = poll;
    const stickers = obj(args, "stickerIds");
    if (stickers) body.sticker_ids = stickers;
    if (bool(args, "tts")) body.tts = true;
    const allowed = obj(args, "allowedMentions");
    body.allowed_mentions = allowed ?? { parse: [] };
    const flags = args["flags"];
    if (flags !== undefined) body.flags = Number(flags);
    return body;
  };

  registry
    // ── guild / server ────────────────────────────────────────────────────
    .define("discord_list_guilds", {
      description: "List every Discord server this bot is in, with id, name, owner flag, and permissions.",
      parameters: { type: "object", properties: {} },
      run: async () => {
        const list = await api("GET", "/users/@me/guilds");
        return (list || []).map((g: any) => ({ id: g.id, name: g.name, owner: g.owner, permissions: g.permissions }));
      },
    })
    .define("discord_guild_info", {
      description: "Get full details of a server: name, owner, counts, description, features, verification level, locale.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string", description: "Server id." } },
        required: ["guildId"],
      },
      run: async (args) => {
        const g = await api("GET", `/guilds/${str(args, "guildId")}?with_counts=true`);
        return {
          id: g.id,
          name: g.name,
          ownerId: g.owner_id,
          description: g.description,
          memberCount: g.approximate_member_count ?? g.member_count,
          onlineCount: g.approximate_presence_count ?? null,
          channels: g.channels?.length ?? null,
          roles: g.roles?.length ?? null,
          emojis: g.emojis?.length ?? null,
          features: g.features,
          verificationLevel: g.verification_level,
          defaultMessageNotifications: g.default_message_notifications,
          explicitContentFilter: g.explicit_content_filter,
          preferredLocale: g.preferred_locale,
          premiumTier: g.premium_tier,
          systemChannelId: g.system_channel_id,
          afkChannelId: g.afk_channel_id,
          createdAt: g.id ? new Date(Number((BigInt(g.id) >> 22n) + 1420070400000n)).toISOString() : null,
        };
      },
    })
    .define("discord_modify_guild", {
      description:
        "Edit server settings. Pass `patch` as JSON using Discord PATCH /guilds/{id} fields: name, description, verification_level, default_message_notifications, explicit_content_filter, afk_channel_id, afk_timeout, system_channel_id, preferred_locale, icon (data URI), splash, discovery_splash, banner, rules_channel_id, public_updates_channel_id, premium_progress_bar_enabled.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" }, patch: { type: "object" }, reason: { type: "string" } },
        required: ["guildId", "patch"],
      },
      run: async (args) => {
        const g = await api("PATCH", `/guilds/${str(args, "guildId")}`, obj(args, "patch"), str(args, "reason"));
        return { id: g.id, name: g.name };
      },
    })
    .define("discord_audit_log", {
      description: "Read the server audit log. Optional actionType (numeric Discord audit log event), userId, before, limit (1-100).",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          limit: { type: "integer" },
          actionType: { type: "integer" },
          userId: { type: "string" },
          before: { type: "string" },
        },
        required: ["guildId"],
      },
      run: async (args) => {
        const data = await api(
          "GET",
          `/guilds/${str(args, "guildId")}/audit-logs${qs({
            limit: num(args, "limit", 50),
            action_type: args["actionType"],
            user_id: str(args, "userId"),
            before: str(args, "before"),
          })}`,
        );
        return { entries: data?.audit_log_entries ?? [], users: data?.users ?? [], webhooks: data?.webhooks ?? [] };
      },
    })
    .define("discord_list_voice_regions", {
      description: "List voice regions available for a server.",
      parameters: { type: "object", properties: { guildId: { type: "string" } }, required: ["guildId"] },
      run: async (args) => api("GET", `/guilds/${str(args, "guildId")}/regions`),
    })
    .define("discord_get_user", {
      description: "Fetch a Discord user by id: username, global name, bot flag, avatar, banner, createdAt.",
      parameters: { type: "object", properties: { userId: { type: "string" } }, required: ["userId"] },
      run: async (args) => {
        const u = await api("GET", `/users/${str(args, "userId")}`);
        return {
          id: u.id,
          username: u.username,
          globalName: u.global_name,
          discriminator: u.discriminator,
          bot: u.bot,
          avatar: u.avatar,
          banner: u.banner,
          accentColor: u.accent_color,
        };
      },
    })

    // ── channels ──────────────────────────────────────────────────────────
    .define("discord_list_channels", {
      description: "List channels in a server with full Discord channel fields: id, name, type, parent_id, topic, position, nsfw, bitrate, user_limit, permission_overwrites, flags, available_tags, default_reaction_emoji, etc.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string", description: "Server id; optional (all guilds if omitted)." } },
      },
      run: async (args) => {
        const guildId = str(args, "guildId");
        if (guildId) return api("GET", `/guilds/${guildId}/channels`);
        const guilds = await api("GET", "/users/@me/guilds");
        const out: unknown[] = [];
        for (const g of guilds || []) {
          const chs = await api("GET", `/guilds/${g.id}/channels`);
          for (const ch of chs || []) out.push({ ...ch, guild_id: g.id });
        }
        return out;
      },
    })
    .define("discord_get_channel", {
      description: "Fetch one channel by id with all fields.",
      parameters: { type: "object", properties: { channelId: { type: "string" } }, required: ["channelId"] },
      run: async (args) => api("GET", `/channels/${str(args, "channelId")}`),
    })
    .define("discord_create_channel", {
      description:
        "Create a channel. type: 'text' (default), 'voice', 'category', 'announcement', 'stage', 'forum'. Optional topic, parentId, position, nsfw, bitrate, userLimit, rateLimitPerUser, permissionOverwrites (array JSON), availableTags (forum).",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          name: { type: "string" },
          type: { type: "string", enum: ["text", "voice", "category", "announcement", "stage", "forum"], default: "text" },
          topic: { type: "string" },
          parentId: { type: "string" },
          position: { type: "integer" },
          nsfw: { type: "boolean" },
          bitrate: { type: "integer" },
          userLimit: { type: "integer" },
          rateLimitPerUser: { type: "integer" },
          permissionOverwrites: { type: "array" },
          availableTags: { type: "array" },
          reason: { type: "string" },
        },
        required: ["guildId", "name"],
      },
      run: async (args) => {
        const types: Record<string, number> = {
          text: 0,
          voice: 2,
          category: 4,
          announcement: 5,
          stage: 13,
          forum: 15,
        };
        const body: Record<string, unknown> = {
          name: str(args, "name"),
          type: types[str(args, "type")] ?? 0,
        };
        if (args["topic"] !== undefined) body.topic = str(args, "topic");
        if (str(args, "parentId")) body.parent_id = str(args, "parentId");
        if (args["position"] !== undefined) body.position = num(args, "position", 0);
        if (bool(args, "nsfw")) body.nsfw = true;
        if (args["bitrate"] !== undefined) body.bitrate = num(args, "bitrate", 64000);
        if (args["userLimit"] !== undefined) body.user_limit = num(args, "userLimit", 0);
        if (args["rateLimitPerUser"] !== undefined) body.rate_limit_per_user = num(args, "rateLimitPerUser", 0);
        if (args["permissionOverwrites"] !== undefined) body.permission_overwrites = obj(args, "permissionOverwrites");
        if (args["availableTags"] !== undefined) body.available_tags = obj(args, "availableTags");
        const ch = await api("POST", `/guilds/${str(args, "guildId")}/channels`, body, str(args, "reason"));
        return { id: ch.id, name: ch.name, type: ch.type, parentId: ch.parent_id ?? null };
      },
    })
    .define("discord_modify_channel", {
      description:
        "Edit any channel field. Pass `patch` JSON with Discord PATCH /channels/{id} fields: name, type, position, topic, nsfw, rate_limit_per_user, bitrate, user_limit, permission_overwrites, parent_id, rtc_region, video_quality_mode, default_auto_archive_duration, flags, available_tags, default_reaction_emoji, default_sort_order, default_forum_layout, archived, auto_archive_duration, locked, invitable, applied_tags.",
      parameters: {
        type: "object",
        properties: { channelId: { type: "string" }, patch: { type: "object" }, reason: { type: "string" } },
        required: ["channelId", "patch"],
      },
      run: async (args) => {
        const ch = await api("PATCH", `/channels/${str(args, "channelId")}`, obj(args, "patch"), str(args, "reason"));
        return { id: ch.id, name: ch.name, type: ch.type };
      },
    })
    .define("discord_rename_channel", {
      description: "Rename a channel and/or change its topic.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          name: { type: "string" },
          topic: { type: "string" },
          reason: { type: "string" },
        },
        required: ["channelId"],
      },
      run: async (args) => {
        const patch: Record<string, unknown> = {};
        if (str(args, "name")) patch.name = str(args, "name");
        if (args["topic"] !== undefined) patch.topic = str(args, "topic");
        const ch = await api("PATCH", `/channels/${str(args, "channelId")}`, patch, str(args, "reason"));
        return { id: ch.id, name: ch.name, topic: ch.topic ?? null };
      },
    })
    .define("discord_delete_channel", {
      description: "Delete a channel by id. Needs Manage Channels.",
      parameters: {
        type: "object",
        properties: { channelId: { type: "string" }, reason: { type: "string" } },
        required: ["channelId"],
      },
      run: async (args) => {
        await api("DELETE", `/channels/${str(args, "channelId")}`, undefined, str(args, "reason"));
        return { deleted: str(args, "channelId") };
      },
    })
    .define("discord_edit_channel_permissions", {
      description:
        "Create or replace a permission overwrite on a channel. type: 0 for role, 1 for member. allow/deny are permission bitfields as strings or numbers.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          overwriteId: { type: "string", description: "Role id or member id." },
          type: { type: "integer", enum: [0, 1], description: "0 = role, 1 = member." },
          allow: { type: "string" },
          deny: { type: "string" },
          reason: { type: "string" },
        },
        required: ["channelId", "overwriteId", "type"],
      },
      run: async (args) => {
        const body: Record<string, unknown> = {
          type: num(args, "type", 0),
          allow: str(args, "allow") || "0",
          deny: str(args, "deny") || "0",
        };
        await api(
          "PUT",
          `/channels/${str(args, "channelId")}/permissions/${str(args, "overwriteId")}`,
          body,
          str(args, "reason"),
        );
        return { ok: true };
      },
    })
    .define("discord_delete_channel_permissions", {
      description: "Delete a permission overwrite for a role or member on a channel.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          overwriteId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["channelId", "overwriteId"],
      },
      run: async (args) => {
        await api(
          "DELETE",
          `/channels/${str(args, "channelId")}/permissions/${str(args, "overwriteId")}`,
          undefined,
          str(args, "reason"),
        );
        return { ok: true };
      },
    })

    // ── messages ──────────────────────────────────────────────────────────
    .define("discord_get_messages", {
      description: "Read recent messages in a channel, oldest first. limit 1-100. Optional before/after message id.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
          before: { type: "string" },
          after: { type: "string" },
          around: { type: "string" },
        },
        required: ["channelId"],
      },
      run: async (args) => {
        const list = await api(
          "GET",
          `/channels/${str(args, "channelId")}/messages${qs({
            limit: num(args, "limit", 20),
            before: str(args, "before"),
            after: str(args, "after"),
            around: str(args, "around"),
          })}`,
        );
        return (list || []).reverse().map((m: any) => ({
          id: m.id,
          authorId: m.author?.id,
          author: m.author?.username,
          bot: Boolean(m.author?.bot),
          content: m.content,
          embeds: m.embeds?.length ?? 0,
          components: m.components?.length ?? 0,
          attachments: m.attachments?.length ?? 0,
          pinned: m.pinned,
          poll: m.poll ?? undefined,
          reference: m.message_reference ?? undefined,
          createdAt: m.timestamp,
        }));
      },
    })
    .define("discord_fetch_message", {
      description: "Fetch one message by id with full raw fields: content, embeds, components, reactions, poll, attachments, thread, reference.",
      parameters: {
        type: "object",
        properties: { channelId: { type: "string" }, messageId: { type: "string" } },
        required: ["channelId", "messageId"],
      },
      run: async (args) => api("GET", `/channels/${str(args, "channelId")}/messages/${str(args, "messageId")}`),
    })
    .define("discord_send_message", {
      description:
        "Send a message to a text channel. Supports plain content, `embeds` (Discord embed objects), `components` (action rows with buttons/selects), `poll` (Discord poll object), stickerIds, replyToMessageId. Content is capped at 2000 chars; embeds carry up to 6000.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          content: { type: "string" },
          replyToMessageId: { type: "string", description: "Optional message id to reply to." },
          embeds: { type: "array", description: "Array of Discord embed objects." },
          components: { type: "array", description: "Array of action row objects." },
          poll: { type: "object", description: "Discord poll object." },
          stickerIds: { type: "array", description: "Sticker ids." },
          tts: { type: "boolean" },
          allowedMentions: { type: "object" },
          flags: { type: "integer" },
        },
        required: ["channelId"],
      },
      run: async (args) => {
        const body = messageBody(args);
        const replyTo = str(args, "replyToMessageId");
        if (replyTo) body.message_reference = { message_id: replyTo, fail_if_not_exists: false };
        const sent = await api("POST", `/channels/${str(args, "channelId")}/messages`, body);
        return { id: sent.id, channelId: sent.channel_id, content: sent.content ?? "", embeds: sent.embeds?.length ?? 0 };
      },
    })
    .define("discord_edit_message", {
      description: "Edit a message the bot sent. Supports content, embeds, components. Only pass messages authored by this bot.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          messageId: { type: "string" },
          content: { type: "string" },
          embeds: { type: "array" },
          components: { type: "array" },
          allowedMentions: { type: "object" },
        },
        required: ["channelId", "messageId"],
      },
      run: async (args) => {
        const msg = await api("GET", `/channels/${str(args, "channelId")}/messages/${str(args, "messageId")}`);
        if (msg.author?.id !== app.client?.user?.id && msg.author?.id !== (await api("GET", "/users/@me"))?.id) {
          throw new Error("can only edit the bot's own messages");
        }
        const body: Record<string, unknown> = {};
        if (args["content"] !== undefined) body.content = str(args, "content").slice(0, 2000);
        if (args["embeds"] !== undefined) body.embeds = obj(args, "embeds") ?? [];
        if (args["components"] !== undefined) body.components = obj(args, "components") ?? [];
        if (args["allowedMentions"] !== undefined) body.allowed_mentions = obj(args, "allowedMentions");
        const edited = await api("PATCH", `/channels/${str(args, "channelId")}/messages/${str(args, "messageId")}`, body);
        return { id: edited.id, content: edited.content ?? "" };
      },
    })
    .define("discord_delete_message", {
      description: "Delete a message in a channel. Bot needs Manage Messages to delete other users' messages.",
      parameters: {
        type: "object",
        properties: { channelId: { type: "string" }, messageId: { type: "string" }, reason: { type: "string" } },
        required: ["channelId", "messageId"],
      },
      run: async (args) => {
        await api("DELETE", `/channels/${str(args, "channelId")}/messages/${str(args, "messageId")}`, undefined, str(args, "reason"));
        return { deleted: str(args, "messageId") };
      },
    })
    .define("discord_bulk_delete_messages", {
      description: "Delete multiple messages in a channel at once (2-100 ids, younger than 14 days). Requires Manage Messages.",
      parameters: {
        type: "object",
        properties: { channelId: { type: "string" }, messageIds: { type: "array" }, reason: { type: "string" } },
        required: ["channelId", "messageIds"],
      },
      run: async (args) => {
        const ids = (obj(args, "messageIds") || []).map(String).slice(0, 100);
        if (ids.length < 2) throw new Error("messageIds needs 2-100 ids");
        await api("POST", `/channels/${str(args, "channelId")}/messages/bulk-delete`, { messages: ids }, str(args, "reason"));
        return { deleted: ids.length };
      },
    })
    .define("discord_add_reaction", {
      description: "Add an emoji reaction to a message. Unicode emoji (URL-encoded automatically) or custom emoji as name:id.",
      parameters: {
        type: "object",
        properties: { channelId: { type: "string" }, messageId: { type: "string" }, emoji: { type: "string" } },
        required: ["channelId", "messageId", "emoji"],
      },
      run: async (args) => {
        await api(
          "PUT",
          `/channels/${str(args, "channelId")}/messages/${str(args, "messageId")}/reactions/${encodeURIComponent(str(args, "emoji"))}/@me`,
        );
        return { reacted: true };
      },
    })
    .define("discord_remove_reaction", {
      description: "Remove a reaction. Omit userId to remove the bot's own reaction; pass userId to remove that user's reaction (Manage Messages needed).",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          messageId: { type: "string" },
          emoji: { type: "string" },
          userId: { type: "string" },
        },
        required: ["channelId", "messageId", "emoji"],
      },
      run: async (args) => {
        const uid = str(args, "userId") || "@me";
        await api(
          "DELETE",
          `/channels/${str(args, "channelId")}/messages/${str(args, "messageId")}/reactions/${encodeURIComponent(str(args, "emoji"))}/${uid}`,
        );
        return { ok: true };
      },
    })
    .define("discord_pin_message", {
      description: "Pin a message in a channel.",
      parameters: {
        type: "object",
        properties: { channelId: { type: "string" }, messageId: { type: "string" }, reason: { type: "string" } },
        required: ["channelId", "messageId"],
      },
      run: async (args) => {
        await api("PUT", `/channels/${str(args, "channelId")}/pins/${str(args, "messageId")}`, undefined, str(args, "reason"));
        return { pinned: true };
      },
    })
    .define("discord_unpin_message", {
      description: "Unpin a message in a channel.",
      parameters: {
        type: "object",
        properties: { channelId: { type: "string" }, messageId: { type: "string" }, reason: { type: "string" } },
        required: ["channelId", "messageId"],
      },
      run: async (args) => {
        await api("DELETE", `/channels/${str(args, "channelId")}/pins/${str(args, "messageId")}`, undefined, str(args, "reason"));
        return { ok: true };
      },
    })
    .define("discord_list_pins", {
      description: "List pinned messages in a channel.",
      parameters: { type: "object", properties: { channelId: { type: "string" } }, required: ["channelId"] },
      run: async (args) => {
        const list = await api("GET", `/channels/${str(args, "channelId")}/pins`);
        return (list || []).map((m: any) => ({ id: m.id, content: m.content, authorId: m.author?.id, createdAt: m.timestamp }));
      },
    })
    .define("discord_crosspost_message", {
      description: "Publish a message in an announcement channel (follows to other servers).",
      parameters: {
        type: "object",
        properties: { channelId: { type: "string" }, messageId: { type: "string" } },
        required: ["channelId", "messageId"],
      },
      run: async (args) => api("POST", `/channels/${str(args, "channelId")}/messages/${str(args, "messageId")}/crosspost`),
    })
    .define("discord_trigger_typing", {
      description: "Show the typing indicator in a channel.",
      parameters: { type: "object", properties: { channelId: { type: "string" } }, required: ["channelId"] },
      run: async (args) => {
        await api("POST", `/channels/${str(args, "channelId")}/typing`);
        return { ok: true };
      },
    })

    // ── interactions (buttons, selects, modals, slash commands) ───────────
    .define("discord_respond_interaction", {
      description:
        "Respond to an interaction callback. body = Discord interaction response: {type: 1 pong, 4 channel message, 5 deferred channel message, 6 deferred update, 7 update message, 9 modal, 12 launch activity}, data: {content, embeds, components, flags, title, custom_id, choices,...}. Must be called once within 3 seconds of the interaction.",
      parameters: {
        type: "object",
        properties: {
          interactionId: { type: "string" },
          interactionToken: { type: "string" },
          body: { type: "object" },
        },
        required: ["interactionId", "interactionToken", "body"],
      },
      run: async (args) => {
        await api(
          "POST",
          `/interactions/${str(args, "interactionId")}/${str(args, "interactionToken")}/callback`,
          obj(args, "body"),
        );
        return { ok: true };
      },
    })
    .define("discord_followup_interaction", {
      description: "Send a follow-up message for an already-deferred/responded interaction. POST /webhooks/{applicationId}/{token}.",
      parameters: {
        type: "object",
        properties: {
          interactionToken: { type: "string" },
          body: { type: "object" },
        },
        required: ["interactionToken", "body"],
      },
      run: async (args) => {
        const me = await api("GET", "/users/@me");
        const msg = await api("POST", `/webhooks/${me.id}/${str(args, "interactionToken")}`, obj(args, "body"));
        return { id: msg.id, content: msg.content ?? "" };
      },
    })
    .define("discord_edit_interaction_response", {
      description: "Edit the original interaction response (@original) before or after it was sent.",
      parameters: {
        type: "object",
        properties: { interactionToken: { type: "string" }, body: { type: "object" } },
        required: ["interactionToken", "body"],
      },
      run: async (args) => {
        const me = await api("GET", "/users/@me");
        return api("PATCH", `/webhooks/${me.id}/${str(args, "interactionToken")}/messages/@original`, obj(args, "body"));
      },
    })
    .define("discord_delete_interaction_response", {
      description: "Delete the original interaction response.",
      parameters: {
        type: "object",
        properties: { interactionToken: { type: "string" } },
        required: ["interactionToken"],
      },
      run: async (args) => {
        const me = await api("GET", "/users/@me");
        await api("DELETE", `/webhooks/${me.id}/${str(args, "interactionToken")}/messages/@original`);
        return { ok: true };
      },
    })
    .define("discord_register_commands", {
      description:
        "Bulk-overwrite application (slash) commands. commands = array of Discord application command objects: {name, description, options?, default_member_permissions?, dm_permission?}. Omit guildId for global commands; pass guildId for instant guild-scoped commands.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string", description: "Optional; omit for global commands." },
          commands: { type: "array" },
        },
        required: ["commands"],
      },
      run: async (args) => {
        const me = await api("GET", "/users/@me");
        const commands = obj(args, "commands") || [];
        const guildId = str(args, "guildId");
        const path = guildId
          ? `/applications/${me.id}/guilds/${guildId}/commands`
          : `/applications/${me.id}/commands`;
        const out = await api("PUT", path, commands);
        return { registered: (out || []).length, scope: guildId ? `guild ${guildId}` : "global" };
      },
    })
    .define("discord_list_commands", {
      description: "List registered application (slash) commands, global or for one guild.",
      parameters: { type: "object", properties: { guildId: { type: "string" } } },
      run: async (args) => {
        const me = await api("GET", "/users/@me");
        const guildId = str(args, "guildId");
        const path = guildId
          ? `/applications/${me.id}/guilds/${guildId}/commands`
          : `/applications/${me.id}/commands`;
        return api("GET", path);
      },
    })
    .define("discord_delete_command", {
      description: "Delete one application (slash) command by id.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" }, commandId: { type: "string" } },
        required: ["commandId"],
      },
      run: async (args) => {
        const me = await api("GET", "/users/@me");
        const guildId = str(args, "guildId");
        const path = guildId
          ? `/applications/${me.id}/guilds/${guildId}/commands/${str(args, "commandId")}`
          : `/applications/${me.id}/commands/${str(args, "commandId")}`;
        await api("DELETE", path);
        return { deleted: str(args, "commandId") };
      },
    })

    // ── threads & forums ──────────────────────────────────────────────────
    .define("discord_start_thread_from_message", {
      description: "Create a thread from an existing message. name optional (defaults to message snippet). autoArchiveDuration: 60, 1440, 4320, 10080.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          messageId: { type: "string" },
          name: { type: "string" },
          autoArchiveDuration: { type: "integer" },
          rateLimitPerUser: { type: "integer" },
          reason: { type: "string" },
        },
        required: ["channelId", "messageId"],
      },
      run: async (args) => {
        const body: Record<string, unknown> = {};
        if (str(args, "name")) body.name = str(args, "name");
        if (args["autoArchiveDuration"] !== undefined) body.auto_archive_duration = num(args, "autoArchiveDuration", 1440);
        if (args["rateLimitPerUser"] !== undefined) body.rate_limit_per_user = num(args, "rateLimitPerUser", 0);
        const ch = await api(
          "POST",
          `/channels/${str(args, "channelId")}/messages/${str(args, "messageId")}/threads`,
          body,
          str(args, "reason"),
        );
        return { id: ch.id, name: ch.name };
      },
    })
    .define("discord_create_thread", {
      description: "Create a thread in a text/announcement channel without a starter message. type: 'public' (default), 'private', 'announcement'.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          name: { type: "string" },
          type: { type: "string", enum: ["public", "private", "announcement"], default: "public" },
          autoArchiveDuration: { type: "integer" },
          rateLimitPerUser: { type: "integer" },
          invitable: { type: "boolean" },
          reason: { type: "string" },
        },
        required: ["channelId", "name"],
      },
      run: async (args) => {
        const types: Record<string, number> = { public: 11, private: 12, announcement: 10 };
        const body: Record<string, unknown> = {
          name: str(args, "name"),
          type: types[str(args, "type")] ?? 11,
        };
        if (args["autoArchiveDuration"] !== undefined) body.auto_archive_duration = num(args, "autoArchiveDuration", 1440);
        if (args["rateLimitPerUser"] !== undefined) body.rate_limit_per_user = num(args, "rateLimitPerUser", 0);
        if (args["invitable"] !== undefined) body.invitable = Boolean(args["invitable"]) && args["invitable"] !== "false";
        const ch = await api("POST", `/channels/${str(args, "channelId")}/threads`, body, str(args, "reason"));
        return { id: ch.id, name: ch.name };
      },
    })
    .define("discord_create_forum_post", {
      description:
        "Create a forum post (thread + starter message) in a forum channel. name is the post title. message fields: content, embeds, components, stickerIds. Optional appliedTags (array of tag ids), autoArchiveDuration, rateLimitPerUser, messageFlags.",
      parameters: {
        type: "object",
        properties: {
          forumChannelId: { type: "string" },
          name: { type: "string" },
          content: { type: "string" },
          embeds: { type: "array" },
          components: { type: "array" },
          stickerIds: { type: "array" },
          appliedTags: { type: "array" },
          autoArchiveDuration: { type: "integer" },
          rateLimitPerUser: { type: "integer" },
          messageFlags: { type: "integer" },
          reason: { type: "string" },
        },
        required: ["forumChannelId", "name"],
      },
      run: async (args) => {
        const msg = messageBody(args);
        delete msg.allowed_mentions;
        if (args["messageFlags"] !== undefined) msg.flags = Number(args["messageFlags"]);
        const body: Record<string, unknown> = {
          name: str(args, "name"),
          message: msg,
        };
        if (args["appliedTags"] !== undefined) body.applied_tags = obj(args, "appliedTags");
        if (args["autoArchiveDuration"] !== undefined) body.auto_archive_duration = num(args, "autoArchiveDuration", 1440);
        if (args["rateLimitPerUser"] !== undefined) body.rate_limit_per_user = num(args, "rateLimitPerUser", 0);
        const ch = await api("POST", `/channels/${str(args, "forumChannelId")}/threads`, body, str(args, "reason"));
        return { id: ch.id, name: ch.name, messageId: ch.message?.id ?? null };
      },
    })
    .define("discord_list_active_threads", {
      description: "List active threads in a server. Response has threads plus member objects.",
      parameters: { type: "object", properties: { guildId: { type: "string" } }, required: ["guildId"] },
      run: async (args) => api("GET", `/guilds/${str(args, "guildId")}/threads/active`),
    })
    .define("discord_list_archived_threads", {
      description: "List archived threads in a channel. type: 'public' (default) or 'private'. Optional before (ISO timestamp) and limit (1-100).",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          type: { type: "string", enum: ["public", "private"], default: "public" },
          before: { type: "string" },
          limit: { type: "integer" },
        },
        required: ["channelId"],
      },
      run: async (args) => {
        const t = str(args, "type") === "private" ? "private" : "public";
        return api(
          "GET",
          `/channels/${str(args, "channelId")}/threads/archived/${t}${qs({ before: str(args, "before"), limit: num(args, "limit", 50) })}`,
        );
      },
    })
    .define("discord_join_thread", {
      description: "Join (follow) a thread.",
      parameters: { type: "object", properties: { threadId: { type: "string" } }, required: ["threadId"] },
      run: async (args) => {
        await api("PUT", `/channels/${str(args, "threadId")}/threads-members/@me`);
        return { joined: true };
      },
    })
    .define("discord_leave_thread", {
      description: "Leave a thread.",
      parameters: { type: "object", properties: { threadId: { type: "string" } }, required: ["threadId"] },
      run: async (args) => {
        await api("DELETE", `/channels/${str(args, "threadId")}/threads-members/@me`);
        return { left: true };
      },
    })
    .define("discord_list_thread_members", {
      description: "List members of a thread.",
      parameters: { type: "object", properties: { threadId: { type: "string" } }, required: ["threadId"] },
      run: async (args) => api("GET", `/channels/${str(args, "threadId")}/threads-members`),
    })
    .define("discord_add_thread_member", {
      description: "Add a member to a thread by user id.",
      parameters: {
        type: "object",
        properties: { threadId: { type: "string" }, userId: { type: "string" } },
        required: ["threadId", "userId"],
      },
      run: async (args) => {
        await api("PUT", `/channels/${str(args, "threadId")}/threads-members/${str(args, "userId")}`);
        return { ok: true };
      },
    })
    .define("discord_remove_thread_member", {
      description: "Remove a member from a thread.",
      parameters: {
        type: "object",
        properties: { threadId: { type: "string" }, userId: { type: "string" } },
        required: ["threadId", "userId"],
      },
      run: async (args) => {
        await api("DELETE", `/channels/${str(args, "threadId")}/threads-members/${str(args, "userId")}`);
        return { ok: true };
      },
    })

    // ── roles & members ───────────────────────────────────────────────────
    .define("discord_list_roles", {
      description: "List roles in a server: id, name, color, position, permissions bitfield, hoist, mentionable, managed.",
      parameters: { type: "object", properties: { guildId: { type: "string" } }, required: ["guildId"] },
      run: async (args) => {
        const roles = await api("GET", `/guilds/${str(args, "guildId")}/roles`);
        return (roles || [])
          .sort((a: any, b: any) => b.position - a.position)
          .map((r: any) => ({
            id: r.id,
            name: r.name,
            color: r.color,
            position: r.position,
            permissions: r.permissions,
            hoist: r.hoist,
            mentionable: r.mentionable,
            managed: r.managed,
          }));
      },
    })
    .define("discord_create_role", {
      description: "Create a role. color is decimal int or hex string (#ffcc00). Optional permissions bitfield string, hoist, mentionable.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          name: { type: "string" },
          color: { type: "string" },
          hoist: { type: "boolean" },
          mentionable: { type: "boolean" },
          permissions: { type: "string" },
          reason: { type: "string" },
        },
        required: ["guildId", "name"],
      },
      run: async (args) => {
        const body: Record<string, unknown> = {
          name: str(args, "name"),
          hoist: bool(args, "hoist") ?? false,
          mentionable: bool(args, "mentionable") ?? false,
        };
        const color = str(args, "color");
        if (color) body.color = color.startsWith("#") ? parseInt(color.slice(1), 16) : Number(color);
        if (str(args, "permissions")) body.permissions = str(args, "permissions");
        const role = await api("POST", `/guilds/${str(args, "guildId")}/roles`, body, str(args, "reason"));
        return { id: role.id, name: role.name };
      },
    })
    .define("discord_edit_role", {
      description: "Edit a role. Pass `patch` JSON with Discord PATCH /guilds/{id}/roles/{rid} fields: name, color, hoist, mentionable, permissions, position, icon, unicode_emoji.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" }, roleId: { type: "string" }, patch: { type: "object" }, reason: { type: "string" } },
        required: ["guildId", "roleId", "patch"],
      },
      run: async (args) => {
        const r = await api(
          "PATCH",
          `/guilds/${str(args, "guildId")}/roles/${str(args, "roleId")}`,
          obj(args, "patch"),
          str(args, "reason"),
        );
        return { id: r.id, name: r.name };
      },
    })
    .define("discord_delete_role", {
      description: "Delete a role.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" }, roleId: { type: "string" }, reason: { type: "string" } },
        required: ["guildId", "roleId"],
      },
      run: async (args) => {
        await api("DELETE", `/guilds/${str(args, "guildId")}/roles/${str(args, "roleId")}`, undefined, str(args, "reason"));
        return { deleted: str(args, "roleId") };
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
        await api(
          "PUT",
          `/guilds/${str(args, "guildId")}/members/${str(args, "userId")}/roles/${str(args, "roleId")}`,
          undefined,
          str(args, "reason"),
        );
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
        await api(
          "DELETE",
          `/guilds/${str(args, "guildId")}/members/${str(args, "userId")}/roles/${str(args, "roleId")}`,
          undefined,
          str(args, "reason"),
        );
        return { ok: true };
      },
    })
    .define("discord_list_members", {
      description: "List server members with user id, username, global name, nickname, bot flag, joined timestamp, roles. limit 1-1000.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 1000, default: 50 },
          after: { type: "string", description: "Optional user id to paginate after." },
        },
        required: ["guildId"],
      },
      run: async (args) => {
        const list = await api(
          "GET",
          `/guilds/${str(args, "guildId")}/members${qs({ limit: num(args, "limit", 50), after: str(args, "after") })}`,
        );
        return (list || []).map((m: any) => ({
          id: m.user?.id,
          username: m.user?.username,
          globalName: m.user?.global_name ?? null,
          displayName: m.nick ?? m.user?.global_name ?? m.user?.username,
          bot: Boolean(m.user?.bot),
          joinedAt: m.joined_at,
          nick: m.nick,
          avatar: m.avatar,
          roles: m.roles ?? [],
          communicationDisabledUntil: m.communication_disabled_until ?? null,
        }));
      },
    })
    .define("discord_member_info", {
      description: "Get one member: user, nick, roles, join dates, boost, timeout status, flags, pending.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" }, userId: { type: "string" } },
        required: ["guildId", "userId"],
      },
      run: async (args) => api("GET", `/guilds/${str(args, "guildId")}/members/${str(args, "userId")}`),
    })
    .define("discord_modify_member", {
      description:
        "Edit a guild member. Pass `patch` JSON using Discord PATCH /guilds/{id}/members/{uid} fields: nick, roles (full array of role ids), communication_disabled_until (ISO timestamp or null), channel_id (voice channel to move to; null disconnects), mute, deaf, flags. Also supports voice state changes by moving/disconnecting.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" }, userId: { type: "string" }, patch: { type: "object" }, reason: { type: "string" } },
        required: ["guildId", "userId", "patch"],
      },
      run: async (args) => {
        const m = await api(
          "PATCH",
          `/guilds/${str(args, "guildId")}/members/${str(args, "userId")}`,
          obj(args, "patch"),
          str(args, "reason"),
        );
        return { id: m.user?.id ?? str(args, "userId"), nick: m.nick ?? null, roles: m.roles ?? [] };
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
        const minutes = Math.min(40320, Math.max(0, num(args, "minutes", 0)));
        const until = minutes > 0 ? new Date(Date.now() + minutes * 60_000).toISOString() : null;
        await api(
          "PATCH",
          `/guilds/${str(args, "guildId")}/members/${str(args, "userId")}`,
          { communication_disabled_until: until },
          str(args, "reason"),
        );
        return { ok: true, minutes };
      },
    })
    .define("discord_kick_member", {
      description: "Kick a member from the server. Needs Kick Members and a role above theirs.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" }, userId: { type: "string" }, reason: { type: "string" } },
        required: ["guildId", "userId"],
      },
      run: async (args) => {
        await api(
          "DELETE",
          `/guilds/${str(args, "guildId")}/members/${str(args, "userId")}`,
          undefined,
          str(args, "reason"),
        );
        return { ok: true };
      },
    })
    .define("discord_ban_member", {
      description: "Ban a user from the server. Optional deleteMessageSeconds (0-604800) clears recent messages.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          userId: { type: "string" },
          deleteMessageSeconds: { type: "integer" },
          reason: { type: "string" },
        },
        required: ["guildId", "userId"],
      },
      run: async (args) => {
        const body: Record<string, unknown> = {};
        if (args["deleteMessageSeconds"] !== undefined) {
          body.delete_message_seconds = Math.min(604800, Math.max(0, num(args, "deleteMessageSeconds", 0)));
        }
        await api("PUT", `/guilds/${str(args, "guildId")}/bans/${str(args, "userId")}`, body, str(args, "reason"));
        return { banned: str(args, "userId") };
      },
    })
    .define("discord_unban_member", {
      description: "Remove a ban for a user id.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" }, userId: { type: "string" }, reason: { type: "string" } },
        required: ["guildId", "userId"],
      },
      run: async (args) => {
        await api("DELETE", `/guilds/${str(args, "guildId")}/bans/${str(args, "userId")}`, undefined, str(args, "reason"));
        return { unbanned: str(args, "userId") };
      },
    })
    .define("discord_list_bans", {
      description: "List banned users in a server. limit 1-1000.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" }, limit: { type: "integer" } },
        required: ["guildId"],
      },
      run: async (args) => {
        const data = await api("GET", `/guilds/${str(args, "guildId")}/bans${qs({ limit: num(args, "limit", 100) })}`);
        return (data || []).map((b: any) => ({ user: b.user, reason: b.reason ?? null }));
      },
    })
    .define("discord_prune_members", {
      description: "Begin a guild prune (kick members inactive for `days`). computePruneCount=true returns the count without kicking. Optional includeRoles and reason.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string" },
          days: { type: "integer" },
          computePruneCount: { type: "boolean" },
          includeRoles: { type: "array" },
          reason: { type: "string" },
        },
        required: ["guildId", "days"],
      },
      run: async (args) => {
        const data = await api(
          "POST",
          `/guilds/${str(args, "guildId")}/prune${qs({
            days: num(args, "days", 7),
            compute_prune_count: bool(args, "computePruneCount") ? "true" : "false",
            include_roles: (obj(args, "includeRoles") || []).join(",") || undefined,
          })}`,
          undefined,
          str(args, "reason"),
        );
        return { pruned: data?.pruned ?? null };
      },
    })

    // ── emojis, stickers, invites ─────────────────────────────────────────
    .define("discord_list_emojis", {
      description: "List custom emojis in a server.",
      parameters: { type: "object", properties: { guildId: { type: "string" } }, required: ["guildId"] },
      run: async (args) => api("GET", `/guilds/${str(args, "guildId")}/emojis`),
    })
    .define("discord_create_emoji", {
      description: "Create a custom emoji. image is a data URI like data:image/png;base64,...; optional roles restrict who can use it.",
      parameters: {
        type: "object",
        properties: { guildId: { type: "string" }, name: { type: "string" }, image: { type: "string" }, roles: { type: "array" } },
        required: ["guildId", "name", "image"],
      },
      run: async (args) => {
        const body: Record<string, unknown> = { name: str(args, "name"), image: str(args, "image") };
        if (args["roles"] !== undefined) body.roles = obj(args, "roles");
        const e = await api("POST", `/guilds/${str(args, "guildId")}/emojis`, body);
        return { id: e.id, name: e.name };
      },
    })
    .define("discord_delete_emoji", {
      description: "Delete a custom emoji by id.",
      parameters: { type: "object", properties: { guildId: { type: "string" }, emojiId: { type: "string" } }, required: ["guildId", "emojiId"] },
      run: async (args) => {
        await api("DELETE", `/guilds/${str(args, "guildId")}/emojis/${str(args, "emojiId")}`);
        return { deleted: str(args, "emojiId") };
      },
    })
    .define("discord_list_stickers", {
      description: "List stickers in a server.",
      parameters: { type: "object", properties: { guildId: { type: "string" } }, required: ["guildId"] },
      run: async (args) => api("GET", `/guilds/${str(args, "guildId")}/stickers`),
    })
    .define("discord_list_invites", {
      description: "List invites for a channel (pass channelId) or for a server (pass guildId).",
      parameters: { type: "object", properties: { channelId: { type: "string" }, guildId: { type: "string" } } },
      run: async (args) => {
        if (str(args, "channelId")) return api("GET", `/channels/${str(args, "channelId")}/invites`);
        if (str(args, "guildId")) return api("GET", `/guilds/${str(args, "guildId")}/invites`);
        throw new Error("pass channelId or guildId");
      },
    })
    .define("discord_create_invite", {
      description: "Create a channel invite. maxAge in seconds (0 = never), maxUses (0 = unlimited), temporary, unique.",
      parameters: {
        type: "object",
        properties: {
          channelId: { type: "string" },
          maxAge: { type: "integer" },
          maxUses: { type: "integer" },
          temporary: { type: "boolean" },
          unique: { type: "boolean" },
          reason: { type: "string" },
        },
        required: ["channelId"],
      },
      run: async (args) => {
        const body: Record<string, unknown> = {};
        if (args["maxAge"] !== undefined) body.max_age = num(args, "maxAge", 86400);
        if (args["maxUses"] !== undefined) body.max_uses = num(args, "maxUses", 0);
        if (bool(args, "temporary")) body.temporary = true;
        if (bool(args, "unique")) body.unique = true;
        const inv = await api("POST", `/channels/${str(args, "channelId")}/invites`, body, str(args, "reason"));
        return { code: inv.code, url: `https://discord.gg/${inv.code}`, expiresAt: inv.expires_at ?? null };
      },
    })
    .define("discord_delete_invite", {
      description: "Revoke an invite by code.",
      parameters: { type: "object", properties: { code: { type: "string" }, reason: { type: "string" } }, required: ["code"] },
      run: async (args) => {
        await api("DELETE", `/invites/${str(args, "code")}`, undefined, str(args, "reason"));
        return { deleted: str(args, "code") };
      },
    })

    // ── webhooks ──────────────────────────────────────────────────────────
    .define("discord_list_webhooks", {
      description: "List webhooks in a channel.",
      parameters: { type: "object", properties: { channelId: { type: "string" } }, required: ["channelId"] },
      run: async (args) => {
        const list = await api("GET", `/channels/${str(args, "channelId")}/webhooks`);
        return (list || []).map((w: any) => ({ id: w.id, token: w.token, name: w.name, channelId: w.channel_id, type: w.type }));
      },
    })
    .define("discord_create_webhook", {
      description: "Create a webhook in a channel. Optional avatar as data URI.",
      parameters: {
        type: "object",
        properties: { channelId: { type: "string" }, name: { type: "string" }, avatar: { type: "string" } },
        required: ["channelId", "name"],
      },
      run: async (args) => {
        const body: Record<string, unknown> = { name: str(args, "name") };
        if (str(args, "avatar")) body.avatar = str(args, "avatar");
        const w = await api("POST", `/channels/${str(args, "channelId")}/webhooks`, body);
        return { id: w.id, token: w.token, name: w.name };
      },
    })
    .define("discord_delete_webhook", {
      description: "Delete a webhook by id.",
      parameters: { type: "object", properties: { webhookId: { type: "string" } }, required: ["webhookId"] },
      run: async (args) => {
        await api("DELETE", `/webhooks/${str(args, "webhookId")}`);
        return { deleted: str(args, "webhookId") };
      },
    })
    .define("discord_execute_webhook", {
      description:
        "Execute a webhook: POST /webhooks/{id}/{token}. body supports content, embeds, components, username, avatar_url, tts, flags, thread_id. wait=true returns the created message.",
      parameters: {
        type: "object",
        properties: {
          webhookId: { type: "string" },
          webhookToken: { type: "string" },
          body: { type: "object" },
          wait: { type: "boolean" },
          threadId: { type: "string" },
        },
        required: ["webhookId", "webhookToken", "body"],
      },
      run: async (args) => {
        const body = obj(args, "body") || {};
        if (str(args, "threadId")) body.thread_id = str(args, "threadId");
        const r = await discordRest(
          app.config.token,
          "POST",
          `/webhooks/${str(args, "webhookId")}/${str(args, "webhookToken")}${qs({ wait: bool(args, "wait") ? "true" : undefined })}`,
          { body },
          app.config.discord,
        );
        if (!r.ok) throw new Error(discordErrorMessage(r));
        return { ok: true, message: r.data ?? null };
      },
    })

    // ── DMs ───────────────────────────────────────────────────────────────
    .define("discord_send_dm", {
      description: "Direct-message a user by id. guildId optional (kept for compatibility). Some users disable DMs; errors surface here.",
      parameters: {
        type: "object",
        properties: {
          guildId: { type: "string", description: "Optional; ignored when contacting by user id." },
          userId: { type: "string" },
          content: { type: "string" },
          embeds: { type: "array" },
          components: { type: "array" },
        },
        required: ["userId"],
      },
      run: async (args) => {
        const dm = await api("POST", "/users/@me/channels", { recipient_id: str(args, "userId") });
        const body = messageBody(args);
        const sent = await api("POST", `/channels/${dm.id}/messages`, body);
        return { id: sent.id, channelId: dm.id };
      },
    })

    // ── raw REST escape hatch ──────────────────────────────────────────────
    .define("discord_api", {
      description:
        "Call ANY Discord REST endpoint with the bot token. method GET/POST/PUT/PATCH/DELETE, path like /guilds/123/members/456, /channels/123/messages, /applications/@me, /users/@me, /guilds/123/scheduled-events. body is optional JSON. Use when no named discord_* tool covers the endpoint; everything a Discord bot/gateway allows is reachable here.",
      parameters: {
        type: "object",
        properties: {
          method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"], default: "GET" },
          path: { type: "string", description: "API path without https://discord.com/api/v10, e.g. /guilds/{id}/bans" },
          body: { type: "object" },
          reason: { type: "string", description: "Optional audit log reason." },
        },
        required: ["method", "path"],
      },
      run: async (args) => {
        const r = await discordRest(app.config.token, str(args, "method") || "GET", str(args, "path"), {
          body: args["body"] === undefined ? undefined : obj(args, "body"),
          reason: str(args, "reason") ? `[caduceus] ${str(args, "reason")}` : "[caduceus]",
        }, app.config.discord);
        if (!r.ok) throw new Error(discordErrorMessage(r));
        return r.data ?? { ok: true };
      },
    });
}
