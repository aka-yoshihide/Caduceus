// Provider pool. Two policies, both infinite by design:
//   rotate     — try the active provider, on any failure cool it down and move
//                to the next configured provider; when the whole ring has
//                failed, back off and start again from the active one.
//   never-stop — stay on the active provider, retry forever with exponential
//                backoff + jitter. A 429 is a delay, never an error to the caller.
// Every chat call resolves; it does not return "sorry" because a provider was busy.
import { resolveProvider, type CaduceusConfig } from "../config.js";
import { chatCompletion, ProviderError, type ChatMessage, type ToolSpec } from "./openai-compat.js";
import type { Logger } from "../logger.js";

export type { Logger };

export interface AppLike {
  config: CaduceusConfig;
  log: Logger;
}

interface PoolEvent {
  type: string;
  at: number;
  [key: string]: unknown;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class ProviderPool {
  private getConfig: () => CaduceusConfig;
  log: Logger;
  private cooldownUntil = new Map<string, number>(); // provider name -> epoch ms
  private listeners = new Set<(e: PoolEvent) => void>();

  constructor({ getConfig, log }: { getConfig: () => CaduceusConfig; log: Logger }) {
    this.getConfig = getConfig;
    this.log = log;
  }

  onEvent(fn: (e: PoolEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(type: string, data: Record<string, unknown>): void {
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
  candidates(): string[] {
    const config = this.getConfig();
    const active = config.provider.active;
    const order = Array.isArray(config.provider.order) ? config.provider.order : [];
    const names = [active, ...order.filter((n) => n !== active)];
    return names.filter((n) => config.provider.providers?.[n]);
  }

  async chat(
    messages: ChatMessage[],
    opts: { tools?: ToolSpec[]; temperature?: number } = {},
  ): Promise<{ message: ChatMessage; usage: unknown; provider: string }> {
    const config = this.getConfig();
    const policy = config.provider.policy === "never-stop" ? "never-stop" : "rotate";
    const retry = config.provider.retry || { baseMs: 1000, maxMs: 60000 };

    if (policy === "never-stop") {
      return this.chatNeverStop(messages, opts, retry);
    }
    return this.chatRotate(messages, opts, retry);
  }

  private async chatNeverStop(
    messages: ChatMessage[],
    opts: { tools?: ToolSpec[]; temperature?: number },
    retry: { baseMs?: number; maxMs?: number; jitter?: number },
  ): Promise<{ message: ChatMessage; usage: unknown; provider: string }> {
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
        const e = err as ProviderError;
        attempt++;
        const wait = backoff(attempt, e.retryAfterMs, retry);
        this.emit("retry", { provider: name, policy: "never-stop", attempt, code: e.code, waitMs: wait, message: e.message });
        this.log.warn(
          `[never-stop] ${name} ${e.code ?? "error"} (attempt ${attempt}) — retrying in ${Math.round(wait / 100) / 10}s: ${e.message}`,
        );
        await sleep(wait);
      }
    }
  }

  private async chatRotate(
    messages: ChatMessage[],
    opts: { tools?: ToolSpec[]; temperature?: number },
    retry: { baseMs?: number; maxMs?: number; jitter?: number },
  ): Promise<{ message: ChatMessage; usage: unknown; provider: string }> {
    let round = 0;
    for (;;) {
      round++;
      const list = this.candidates();
      // Prefer providers outside their cooldown window this round.
      const now = Date.now();
      const fresh = list.filter((n) => (this.cooldownUntil.get(n) ?? 0) <= now);
      const ordered = fresh.length ? fresh : list;
      let lastErr: ProviderError | null = null;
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
          const e = err as ProviderError;
          lastErr = e;
          if (e.retryable) sawRetryable = true;
          const wait = backoff(1, e.retryAfterMs, retry);
          this.cooldownUntil.set(name, Date.now() + wait);
          this.emit("fail", { provider: name, policy: "rotate", code: e.code, cooldownMs: wait, message: e.message });
          this.log.warn(`[rotate] ${name} failed (${e.code ?? "error"}) — cooldown ${Math.round(wait / 100) / 10}s: ${e.message}`);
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

// Exponential backoff capped at maxMs, honoring retry-after, with jitter
// down to (1 - jitter) of the computed wait: jitter 0.25 → 75–100%.
export function backoff(
  attempt: number,
  retryAfterMs: number | null,
  retry: { baseMs?: number; maxMs?: number; jitter?: number } = {},
): number {
  const base = retry.baseMs ?? 1000;
  const max = retry.maxMs ?? 60000;
  const jitter = Math.max(0, Math.min(1, retry.jitter ?? 0.25));
  const raw = Math.min(max, base * 2 ** Math.min(attempt - 1, 12));
  const capped = retryAfterMs ? Math.min(max, Math.max(raw, retryAfterMs)) : raw;
  return Math.round(capped * (1 - jitter + Math.random() * jitter));
}
