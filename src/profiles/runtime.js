// Profile runtime: activation registry, message fan-out, tick fan-out,
// persistent profiles, and the ctx object every profile receives.
import { compileProfile, runInSandbox } from "./sandbox.js";

export class ProfileRuntime {
  constructor({ app, store }) {
    this.app = app;
    this.store = store;
    this.active = new Map(); // slug -> instance
    this.callBucket = new Map(); // slug -> { tokens, updated }
  }

  get log() {
    return this.app.log;
  }

  // Per-profile token bucket guarding runaway loops. maxCallsPerMinute from
  // config; bursts up to the same number are allowed.
  chargeCall(slug) {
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
    if (b.tokens < 1) throw new Error(`profile "${slug}" exceeded tool call budget (${limit}/min)`);
    b.tokens -= 1;
  }

  buildCtx(profile, instance) {
    const runtime = this;
    const slug = profile.slug;

    const invokeTool = async (toolName, args = {}) => {
      runtime.chargeCall(slug);
      const env = await runtime.app.registry.call(toolName, args ?? {}, { source: "profile", profile: slug });
      if (!env.ok) throw new Error(env.error);
      return env.result;
    };

    const tools = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "has") return (n) => runtime.app.registry.has(n);
          if (prop === "names") return () => runtime.app.registry.names();
          if (prop === "raw") return (n, a) => runtime.app.registry.call(n, a ?? {}, { source: "profile", profile: slug });
          if (typeof prop !== "string") return undefined;
          if (!runtime.app.registry.has(prop)) return undefined;
          return (args) => invokeTool(prop, args);
        },
      },
    );

    const state = {
      get: (key) => {
        const s = runtime.store.readState(slug);
        return key === undefined ? s : s[key];
      },
      set: (key, value) => {
        const s = runtime.store.readState(slug);
        s[key] = value;
        runtime.store.writeState(slug, s);
        return value;
      },
      delete: (key) => {
        const s = runtime.store.readState(slug);
        delete s[key];
        runtime.store.writeState(slug, s);
      },
    };

    const trackTimer = (handle) => {
      instance.timers.add(handle);
      return handle;
    };

    const ctx = {
      profile: Object.freeze({ name: profile.name, slug }),
      tools,
      state,
      log: (...args) => runtime.log.info(`[profile:${slug}]`, ...args),
      onMessage: (handler) => {
        if (typeof handler !== "function") throw new Error("onMessage expects a function");
        instance.messageHandlers.push(handler);
      },
      every: (seconds, handler) => {
        if (typeof handler !== "function") throw new Error("every expects a function");
        const ms = Math.max(1000, Number(seconds) * 1000 || 30000);
        const handle = setInterval(() => {
          Promise.resolve()
            .then(() => handler())
            .catch((err) => runtime.log.warn(`[profile:${slug}] every handler error: ${err?.message ?? err}`));
        }, ms);
        return trackTimer(handle);
      },
      onTick: (handler) => {
        if (typeof handler !== "function") throw new Error("onTick expects a function");
        instance.tickHandlers.push(handler);
      },
      ask: async (prompt) => {
        runtime.chargeCall(slug);
        const out = await runtime.app.pool.chat(
          [
            { role: "system", content: "You are a focused helper inside a Caduceus profile. Answer in plain text, concisely." },
            { role: "user", content: String(prompt) },
          ],
          {},
        );
        return out.message?.content ?? "";
      },
      agent: async (task) => {
        const out = await runtime.app.agent.run({
          text: String(task),
          profileName: slug,
          history: [],
          maxSteps: 8,
        });
        return out.text;
      },
    };

    // Expose tracked timers inside the vm through the ctx object too, so
    // profile code never needs sandbox globals for delay.
    ctx.sleep = (ms) => new Promise((resolve) => trackTimer(setTimeout(resolve, Math.max(0, Number(ms) || 0))));
    return ctx;
  }

  async activate(name, { persist = true } = {}) {
    const profile = this.store.get(name);
    if (!profile) throw new Error(`profile not found: ${name}`);
    if (this.active.has(profile.slug)) return { alreadyActive: true, name: profile.slug };
    const maxActive = Number(this.app.config.profiles?.maxActive) || 8;
    if (this.active.size >= maxActive) throw new Error(`max active profiles reached (${maxActive})`);

    const script = compileProfile(profile.code, profile.slug);
    const instance = {
      name: profile.slug,
      startedAt: new Date(),
      timers: new Set(),
      messageHandlers: [],
      tickHandlers: [],
      busy: false,
      errors: 0,
    };
    const ctx = this.buildCtx(profile, instance);
    this.active.set(profile.slug, instance);

    // Run the profile body. It should register handlers quickly; a body that
    // never resolves still leaves handlers usable because we don't await it
    // past activation inside MessageCreate.
    try {
      await runInSandbox({ script, name: profile.slug, ctx, timers: instance.timers });
    } catch (err) {
      instance.errors++;
      this.log.warn(`[profile:${profile.slug}] body error: ${err?.message ?? err}`);
      // Keep active if handlers were registered before the throw; otherwise
      // tear down so a broken profile does not occupy an active slot.
      if (!instance.messageHandlers.length && !instance.tickHandlers.length && !instance.timers.size) {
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
    this.log.info(
      `[profile:${profile.slug}] activated (${instance.messageHandlers.length} msg, ${instance.tickHandlers.length} tick, ${instance.timers.size} timers)`,
    );
    return {
      name: profile.slug,
      messageHandlers: instance.messageHandlers.length,
      tickHandlers: instance.tickHandlers.length,
      timers: instance.timers.size,
    };
  }

  deactivate(name) {
    const slug = String(name).toLowerCase().trim();
    const instance = this.active.get(slug);
    if (!instance) return { active: false };
    for (const h of instance.timers) {
      clearInterval(h);
      clearTimeout(h);
    }
    instance.timers.clear();
    instance.messageHandlers.length = 0;
    instance.tickHandlers.length = 0;
    this.active.delete(slug);
    const profile = this.store.get(slug);
    if (profile) this.store.update(slug, { persistent: false });
    this.log.info(`[profile:${slug}] deactivated`);
    return { active: false };
  }

  async activatePersistent() {
    if (!this.app.config.profiles?.enabled) return;
    for (const p of this.store.list()) {
      if (!p.persistent) continue;
      try {
        await this.activate(p.slug, { persist: false });
      } catch (err) {
        this.log.warn(`[profile:${p.slug}] failed to restore: ${err?.message ?? err}`);
      }
    }
  }

  dispatchMessage(msg) {
    if (!this.app.config.profiles?.enabled) return;
    for (const [slug, instance] of this.active) {
      for (const handler of [...instance.messageHandlers]) {
        Promise.resolve()
          .then(() => handler(msg))
          .catch((err) => {
            instance.errors++;
            this.log.warn(`[profile:${slug}] message handler error: ${err?.message ?? err}`);
          });
      }
    }
  }

  async dispatchTick() {
    if (!this.app.config.profiles?.enabled) return;
    const work = [];
    for (const [slug, instance] of this.active) {
      for (const handler of [...instance.tickHandlers]) {
        work.push(
          Promise.resolve()
            .then(() => handler())
            .catch((err) => {
              instance.errors++;
              this.log.warn(`[profile:${slug}] tick handler error: ${err?.message ?? err}`);
            }),
        );
      }
    }
    await Promise.allSettled(work);
  }

  status() {
    const out = [];
    for (const p of this.store.list()) {
      const live = this.active.get(p.slug);
      out.push({
        name: p.slug,
        description: p.description,
        persistent: p.persistent,
        active: Boolean(live),
        handlers: live
          ? { message: live.messageHandlers.length, tick: live.tickHandlers.length, timers: live.timers.size }
          : null,
        errors: live?.errors ?? 0,
      });
    }
    return out;
  }
}
