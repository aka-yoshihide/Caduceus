// Provider pool. Two policies, both infinite by design:
//   rotate     — try the active provider, on any failure cool it down and move
//                to the next configured provider; when the whole ring has
//                failed, back off and start again from the active one.
//   never-stop — stay on the active provider, retry forever with exponential
//                backoff + jitter. A 429 is a delay, never an error to the caller.
// Every chat call resolves; it does not return "sorry" because a provider was busy.
import { resolveProvider } from "../config.js";
import { chatCompletion, ProviderError } from "./openai-compat.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ProviderPool {
  constructor({ getConfig, log }) {
    this.getConfig = getConfig;
    this.log = log;
    this.cooldownUntil = new Map(); // provider name -> epoch ms
    this.listeners = new Set();
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(type, data) {
    for (const fn of this.listeners) {
      try {
        fn({ type, at: Date.now(), ...data });
      } catch {
        /* listener must not break routing */
      }
    }
  }

  // Ordered candidate list for a call: active provider first, then the rest
  // of `provider.order`. Unresolved/empty entries are still included so the
  // caller gets a clear "base_url_missing" error rather than silence.
  candidates() {
    const config = this.getConfig();
    const active = config.provider.active;
    const order = Array.isArray(config.provider.order) ? config.provider.order : [];
    const names = [active, ...order.filter((n) => n !== active)];
    return names.filter((n) => config.provider.providers?.[n]);
  }

  async chat(messages, opts = {}) {
    const config = this.getConfig();
    const policy = config.provider.policy === "never-stop" ? "never-stop" : "rotate";
    const retry = config.provider.retry || { baseMs: 1000, maxMs: 60000 };

    if (policy === "never-stop") {
      return this.chatNeverStop(messages, opts, retry);
    }
    return this.chatRotate(messages, opts, retry);
  }

  async chatNeverStop(messages, opts, retry) {
    const config = this.getConfig();
    const name = config.provider.active;
    const provider = resolveProvider(config, name);
    if (!provider) throw new ProviderError("unknown_provider", `provider "${name}" is not defined`);

    let attempt = 0;
    for (;;) {
      try {
        const out = await chatCompletion(provider, { ...opts, messages });
        if (attempt > 0) this.log.info(`provider ${name} recovered after ${attempt} retries`);
        this.cooldownUntil.delete(name);
        this.emit("success", { provider: name, attempts: attempt + 1 });
        return { ...out, provider: name };
      } catch (err) {
        attempt++;
        const wait = backoff(attempt, err.retryAfter, retry);
        this.emit("retry", { provider: name, policy: "never-stop", attempt, code: err.code, waitMs: wait, message: err.message });
        this.log.warn(
          `[never-stop] ${name} ${err.code ?? "error"} (attempt ${attempt}) — retrying in ${Math.round(wait / 100) / 10}s: ${err.message}`,
        );
        await sleep(wait);
      }
    }
  }

  async chatRotate(messages, opts, retry) {
    let round = 0;
    for (;;) {
      round++;
      const list = this.candidates();
      // Prefer providers outside their cooldown window this round.
      const now = Date.now();
      const fresh = list.filter((n) => (this.cooldownUntil.get(n) ?? 0) <= now);
      const ordered = fresh.length ? fresh : list;
      let lastErr = null;
      let sawRetryable = false;

      for (const name of ordered) {
        const provider = resolveProvider(this.getConfig(), name);
        if (!provider) continue;
        try {
          const out = await chatCompletion(provider, { ...opts, messages });
          this.cooldownUntil.delete(name);
          this.emit("success", { provider: name, rounds: round });
          return { ...out, provider: name };
        } catch (err) {
          lastErr = err;
          if (err.retryable) sawRetryable = true;
          const wait = backoff(1, err.retryAfter, retry);
          this.cooldownUntil.set(name, Date.now() + wait);
          this.emit("fail", { provider: name, policy: "rotate", code: err.code, cooldownMs: wait, message: err.message });
          this.log.warn(`[rotate] ${name} failed (${err.code ?? "error"}) — cooldown ${Math.round(wait / 100) / 10}s: ${err.message}`);
        }
      }

      // Ring exhausted on purely non-retryable failures (missing baseUrl, bad
      // model, 401) — sleeping forever would hide a config mistake. Throw so
      // the caller can surface it; everything retryable keeps looping.
      if (!sawRetryable && lastErr) throw lastErr;

      // Ring exhausted: sleep until the soonest cooldown expires, then retry.
      const waits = list.map((n) => Math.max(0, (this.cooldownUntil.get(n) ?? 0) - Date.now()));
      const wait = Math.max(250, Math.min(waits.length ? Math.min(...waits) : 1000, retry.maxMs || 60000));
      this.emit("ring_exhausted", { round, waitMs: wait, error: lastErr?.message });
      this.log.warn(`[rotate] all providers failed (round ${round}) — retrying in ${Math.round(wait / 100) / 10}s`);
      await sleep(wait);
    }
  }

  status() {
    const config = this.getConfig();
    const name = config.provider.active;
    const p = resolveProvider(config, name);
    return {
      active: name,
      policy: config.provider.policy,
      model: p?.model ?? null,
      baseUrl: p?.baseUrl || null,
      hasKey: Boolean(p?.apiKey && p.apiKey !== "ollama"),
      order: this.candidates(),
    };
  }
}

// Exponential backoff capped at maxMs, honoring retry-after, with equal jitter.
export function backoff(attempt, retryAfterMs, retry = {}) {
  const base = retry.baseMs ?? 1000;
  const max = retry.maxMs ?? 60000;
  const raw = Math.min(max, base * 2 ** Math.min(attempt - 1, 12));
  const capped = retryAfterMs ? Math.min(max, Math.max(raw, retryAfterMs)) : raw;
  return Math.round(capped * (0.75 + Math.random() * 0.25));
}
