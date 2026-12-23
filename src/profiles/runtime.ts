// Profile runtime: activation registry, event fan-out to profiles (messages,
// reactions, member joins/leaves, ticks, ready), persistent profiles, and the
// ctx surface every profile receives.
import { compileProfile, runInSandbox } from "./sandbox.js";
import { createSandboxHttp } from "./http.js";
import { redact } from "../config.js";
import { discordRestOrThrow } from "../discord/rest.js";
import type { App } from "../types.js";
import type { Profile, ProfileStore } from "./store.js";

export interface ProfileMessage {
  id: string;
  content: string;
  channelId: string;
  guildId: string | null;
  authorId: string;
  authorName: string;
  isBot: boolean;
  createdAt: string;
}

export interface ProfileReaction {
  messageId: string;
  channelId: string | null;
  guildId: string | null;
  messageAuthorId: string | null;
  userId: string;
  username: string;
  bot: boolean;
  emoji: string;
  emojiName: string;
  emojiId: string | null;
  custom: boolean;
  animated: boolean;
}

export interface ProfileMember {
  id: string;
  username: string;
  displayName: string;
  bot: boolean;
  guildId: string | null;
  joinedAt: string | null;
  accountCreated: string | null;
  roles: string[];
}

export interface ProfileInteraction {
  id: string;
  token: string;
  type: number;
  data: Record<string, unknown> | null;
  guildId: string | null;
  channelId: string | null;
  userId: string | null;
  username: string;
  member: { roles: string[]; nick: string | null } | null;
  message: { id: string; content: string } | null;
  customId: string | null;
  commandName: string | null;
  componentType: number | null;
  values: string[] | null;
}

type ProfileHandler = (payload: any) => void | Promise<void>;

interface ProfileInstance {
  name: string;
  startedAt: Date;
  timers: Set<NodeJS.Timeout | number>;
  events: Map<string, ProfileHandler[]>;
  errors: number;
}

export class ProfileRuntime {
  active = new Map<string, ProfileInstance>();
  private callBucket = new Map<string, { tokens: number; updated: number }>();

  constructor(private app: App, public store: ProfileStore) {}

  private get log() {
    return this.app.log;
  }

  // Per-profile token bucket guarding runaway loops. maxCallsPerMinute from
  // config; bursts up to the same number are allowed. cost > 1 lets heavier
  // operations (http) draw the bucket down faster.
  chargeCall(slug: string, cost = 1): void {
    const limit = Number(this.app.config.profiles?.maxCallsPerMinute) || 120;
    const now = Date.now();
    let b = this.callBucket.get(slug);
    if (!b) {
      b = { tokens: limit, updated: now };
      this.callBucket.set(slug, b);
    }
    const elapsed = (now - b.updated) / 60000;
    b.tokens = Math.min(limit, b.tokens + elapsed * limit);
    b.updated = now;
    if (b.tokens < cost) throw new Error(`profile "${slug}" exceeded tool call budget (${limit}/min)`);
    b.tokens -= cost;
  }

  private handlersFor(instance: ProfileInstance, event: string): ProfileHandler[] {
    let list = instance.events.get(event);
    if (!list) {
      list = [];
      instance.events.set(event, list);
    }
    return list;
  }

  private handlerCount(instance: ProfileInstance): number {
    let n = 0;
    for (const list of instance.events.values()) n += list.length;
    return n;
  }

  private buildCtx(profile: Profile, instance: ProfileInstance): Record<string, unknown> {
    const runtime = this;
    const slug = profile.slug;

    const invokeTool = async (toolName: string, args: Record<string, unknown> = {}) => {
      runtime.chargeCall(slug);
      const env = await runtime.app.registry.call(toolName, args ?? {}, { source: "profile", profile: slug });
      if (!env.ok) throw new Error(env.error);
      return env.result;
    };

    const tools = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "has") return (n: string) => runtime.app.registry.has(n);
          if (prop === "names") return () => runtime.app.registry.names();
          if (prop === "call" || prop === "raw")
            return (n: string, a: Record<string, unknown>) => runtime.app.registry.call(n, a ?? {}, { source: "profile", profile: slug });
          if (typeof prop !== "string") return undefined;
          if (!runtime.app.registry.has(prop)) return undefined;
          return (args: Record<string, unknown>) => invokeTool(prop, args);
        },
      },
    );

    const readAll = () => runtime.store.readState(slug);
    const writeAll = (state: Record<string, unknown>) => runtime.store.writeState(slug, state);

    const state = {
      get: (key?: string) => {
        const s = readAll();
        return key === undefined ? s : s[key];
      },
      set: (key: string, value: unknown) => {
        const s = readAll();
        s[key] = value;
        writeAll(s);
        return value;
      },
      delete: (key: string) => {
        const s = readAll();
        const had = Object.prototype.hasOwnProperty.call(s, key);
        delete s[key];
        writeAll(s);
        return had;
      },
      keys: () => Object.keys(readAll()),
      all: () => readAll(),
      clear: () => {
        writeAll({});
        return true;
      },
    };

    const charge = (cost = 1) => runtime.chargeCall(slug, cost);

    const on = (event: string, handler: ProfileHandler, label: string) => {
      if (typeof handler !== "function") throw new Error(`${label} expects a function`);
      runtime.handlersFor(instance, event).push(handler);
    };

    const trackTimer = <T extends NodeJS.Timeout | number>(handle: T): T => {
      instance.timers.add(handle);
      return handle;
    };

    const ctx: Record<string, unknown> = {
      profile: Object.freeze({ name: profile.name, slug }),
      tools,
      state,
      http: createSandboxHttp({ charge }, runtime.log, {
        timeoutMs: Number(runtime.app.config.profiles?.httpTimeoutMs) || 20000,
        maxBytes: Number(runtime.app.config.profiles?.httpMaxBytes) || 200000,
      }),
      log: (...args: unknown[]) => runtime.log.info(`[profile:${slug}]`, ...args),

      // ── event hooks ────────────────────────────────────────────────────
      onMessage: (h: ProfileHandler) => on("message", h, "onMessage"),
      onMessageUpdate: (h: ProfileHandler) => on("messageUpdate", h, "onMessageUpdate"),
      onMessageDelete: (h: ProfileHandler) => on("messageDelete", h, "onMessageDelete"),
      onReactionAdd: (h: ProfileHandler) => on("reactionAdd", h, "onReactionAdd"),
      onReactionRemove: (h: ProfileHandler) => on("reactionRemove", h, "onReactionRemove"),
      onMemberJoin: (h: ProfileHandler) => on("memberJoin", h, "onMemberJoin"),
      onMemberLeave: (h: ProfileHandler) => on("memberLeave", h, "onMemberLeave"),
      onReady: (h: ProfileHandler) => on("ready", h, "onReady"),
      onTick: (h: ProfileHandler) => on("tick", h, "onTick"),
      onInteraction: (h: ProfileHandler) => on("interaction", h, "onInteraction"),
      // Raw Discord gateway dispatch: onRaw("INTERACTION_CREATE", fn) for one
      // event type (case-insensitive dispatch name), or onRaw("*", fn) for all.
      onRaw: (event: string, h: ProfileHandler) => {
        const name = String(event || "*").trim();
        if (!name || name === "*") return on("raw", h, "onRaw");
        return on(`raw:${name.toUpperCase()}`, h, "onRaw");
      },

      // ── timers ─────────────────────────────────────────────────────────
      every: (seconds: number, handler: ProfileHandler) => {
        if (typeof handler !== "function") throw new Error("every expects a function");
        const minSeconds = Math.max(1, Number(runtime.app.config.profiles?.minTimerSeconds) || 1);
        const ms = Math.max(minSeconds * 1000, Number(seconds) * 1000 || 30000);
        const handle = trackTimer(
          setInterval(() => {
            Promise.resolve()
              .then(() => handler({ at: new Date().toISOString() }))
              .catch((err) => runtime.log.warn(`[profile:${slug}] every handler error: ${(err as Error)?.message ?? err}`));
          }, ms),
        );
        return handle;
      },
      after: (msOrSeconds: number, handler: ProfileHandler) => {
        if (typeof handler !== "function") throw new Error("after expects a function");
        // Milliseconds, matching setTimeout; capped by profiles.afterMaxMs.
        const cap = Math.max(1000, Number(runtime.app.config.profiles?.afterMaxMs) || 7 * 24 * 3600_000);
        const ms = Math.min(cap, Math.max(0, Number(msOrSeconds) || 0));
        const handle = setTimeout(() => {
          instance.timers.delete(handle);
          Promise.resolve()
            .then(() => handler({ at: new Date().toISOString() }))
            .catch((err) => runtime.log.warn(`[profile:${slug}] after handler error: ${(err as Error)?.message ?? err}`));
        }, ms);
        return trackTimer(handle);
      },
      sleep: (ms: unknown) =>
        new Promise<void>((resolve) => {
          const cap = Math.max(1000, Number(runtime.app.config.profiles?.afterMaxMs) || 7 * 24 * 3600_000);
          const handle = setTimeout(resolve, Math.min(cap, Math.max(0, Number(ms) || 0)));
          instance.timers.add(handle);
        }),

      // ── model access ───────────────────────────────────────────────────
      ask: async (prompt: unknown) => {
        charge();
        const out = await runtime.app.pool.chat(
          [
            { role: "system", content: "You are a focused helper inside a Caduceus profile. Answer in plain text, concisely." },
            { role: "user", content: String(prompt) },
          ],
          {},
        );
        return out.message?.content ?? "";
      },
      agent: async (task: unknown) => {
        const out = await runtime.app.agent.run({
          text: String(task),
          profileName: slug,
          history: [],
          maxSteps: Number(runtime.app.config.agent?.subAgentMaxSteps) || 8,
        });
        return out.text;
      },

      // ── Discord conveniences (thin wrappers over the same tools) ───────
      send: (channelId: string, content: string, extra: Record<string, unknown> = {}) =>
        invokeTool("discord_send_message", { channelId, content, ...extra }),
      reply: (message: { channelId: string; id: string }, content: string) =>
        invokeTool("discord_send_message", { channelId: message.channelId, content, replyToMessageId: message.id }),
      discord: {
        guild: (guildId: string) => invokeTool("discord_guild_info", { guildId }),
        channels: (guildId: string) => invokeTool("discord_list_channels", { guildId }),
        roles: (guildId: string) => invokeTool("discord_list_roles", { guildId }),
        members: (guildId: string, limit = 50) => invokeTool("discord_list_members", { guildId, limit }),
        member: (guildId: string, userId: string) => invokeTool("discord_member_info", { guildId, userId }),
        messages: (channelId: string, limit = 20) => invokeTool("discord_get_messages", { channelId, limit }),
        // Raw Discord REST escape hatch: any endpoint the bot token reaches.
        api: async (method: string, path: string, body?: unknown, reason?: string) => {
          charge();
          return discordRestOrThrow(runtime.app.config.token, method, String(path), { body, reason }, runtime.app.config.discord);
        },
        respond: (interactionId: string, interactionToken: string, body: Record<string, unknown>) =>
          invokeTool("discord_respond_interaction", { interactionId, interactionToken, body }),
        send: (channelId: string, payload: Record<string, unknown>) =>
          invokeTool("discord_send_message", { channelId, ...payload }),
      },

      // ── misc utilities ─────────────────────────────────────────────────
      settings: () => redact(runtime.app.config),
      uuid: () => globalThis.crypto.randomUUID(),
      now: () => Date.now(),
      random: () => Math.random(),
      randomInt: (min: number, max: number) => {
        const lo = Math.ceil(Number(min) || 0);
        const hi = Math.floor(Number(max) || 0);
        return Math.floor(Math.random() * (hi - lo + 1)) + lo;
      },
    };

    return ctx;
  }

  async activate(name: string, { persist = true }: { persist?: boolean } = {}): Promise<Record<string, unknown>> {
    const profile = this.store.get(name);
    if (!profile) throw new Error(`profile not found: ${name}`);
    if (this.active.has(profile.slug)) return { alreadyActive: true, name: profile.slug };
    const maxActive = Number(this.app.config.profiles?.maxActive) || 8;
    if (this.active.size >= maxActive) throw new Error(`max active profiles reached (${maxActive})`);

    const script = compileProfile(profile.code, profile.slug);
    const instance: ProfileInstance = {
      name: profile.slug,
      startedAt: new Date(),
      timers: new Set(),
      events: new Map(),
      errors: 0,
    };
    const ctx = this.buildCtx(profile, instance);
    this.active.set(profile.slug, instance);

    // Run the profile body. It should register handlers quickly; a body that
    // never resolves still leaves handlers usable because we don't await it
    // past activation inside MessageCreate.
    try {
      await runInSandbox({
        script,
        name: profile.slug,
        ctx,
        timers: instance.timers,
        syncTimeoutMs: Number(this.app.config.profiles?.startupTimeoutMs) || 5000,
      });
    } catch (err) {
      instance.errors++;
      this.log.warn(`[profile:${profile.slug}] body error: ${(err as Error)?.message ?? err}`);
      // Keep active if handlers were registered before the throw; otherwise
      // tear down so a broken profile does not occupy an active slot.
      if (!this.handlerCount(instance) && !instance.timers.size) {
        this.active.delete(profile.slug);
        throw err;
      }
    }

    if (persist) {
      try {
        this.store.update(profile.slug, { persistent: true });
      } catch {
        /* profile may have been deleted mid-flight */
      }
    }
    const events: Record<string, number> = {};
    for (const [k, list] of instance.events) if (list.length) events[k] = list.length;
    this.log.info(`[profile:${profile.slug}] activated (${JSON.stringify(events)}, ${instance.timers.size} timers)`);
    return {
      name: profile.slug,
      handlers: events,
      timers: instance.timers.size,
    };
  }

  deactivate(name: string): { active: boolean } {
    const slug = String(name).toLowerCase().trim();
    const instance = this.active.get(slug);
    if (!instance) return { active: false };
    for (const h of instance.timers) {
      clearInterval(h);
      clearTimeout(h);
    }
    instance.timers.clear();
    instance.events.clear();
    this.active.delete(slug);
    const profile = this.store.get(slug);
    if (profile) this.store.update(slug, { persistent: false });
    this.log.info(`[profile:${slug}] deactivated`);
    return { active: false };
  }

  async activatePersistent(): Promise<void> {
    if (!this.app.config.profiles?.enabled) return;
    for (const p of this.store.list()) {
      if (!p.persistent) continue;
      try {
        await this.activate(p.slug, { persist: false });
      } catch (err) {
        this.log.warn(`[profile:${p.slug}] failed to restore: ${(err as Error)?.message ?? err}`);
      }
    }
  }

  dispatchEvent(event: string, payload: unknown): void {
    if (!this.app.config.profiles?.enabled) return;
    for (const [slug, instance] of this.active) {
      const handlers = instance.events.get(event);
      if (!handlers?.length) continue;
      for (const handler of [...handlers]) {
        Promise.resolve()
          .then(() => handler(payload))
          .catch((err) => {
            instance.errors++;
            this.log.warn(`[profile:${slug}] ${event} handler error: ${(err as Error)?.message ?? err}`);
          });
      }
    }
  }

  dispatchMessage(msg: ProfileMessage): void {
    this.dispatchEvent("message", msg);
  }

  async dispatchTick(): Promise<void> {
    if (!this.app.config.profiles?.enabled) return;
    const work: Promise<unknown>[] = [];
    const at = new Date().toISOString();
    for (const [slug, instance] of this.active) {
      for (const handler of [...(instance.events.get("tick") ?? [])]) {
        work.push(
          Promise.resolve()
            .then(() => handler({ at }))
            .catch((err) => {
              instance.errors++;
              this.log.warn(`[profile:${slug}] tick handler error: ${(err as Error)?.message ?? err}`);
            }),
        );
      }
    }
    await Promise.allSettled(work);
  }

  status(): {
    name: string;
    description: string;
    persistent: boolean;
    active: boolean;
    handlers: { message: number; tick: number; timers: number; others: number } | null;
    errors: number;
  }[] {
    const out: {
      name: string;
      description: string;
      persistent: boolean;
      active: boolean;
      handlers: { message: number; tick: number; timers: number; others: number } | null;
      errors: number;
    }[] = [];
    for (const p of this.store.list()) {
      const live = this.active.get(p.slug);
      const total = live ? this.handlerCount(live) : 0;
      const msg = live?.events.get("message")?.length ?? 0;
      const tick = live?.events.get("tick")?.length ?? 0;
      out.push({
        name: p.slug,
        description: p.description,
        persistent: p.persistent,
        active: Boolean(live),
        handlers: live
          ? { message: msg, tick, timers: live.timers.size, others: Math.max(0, total - msg - tick) }
          : null,
        errors: live?.errors ?? 0,
      });
    }
    return out;
  }
}
