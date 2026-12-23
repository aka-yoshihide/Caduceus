// Recurring scheduled prompts. A schedule fires a model turn every N seconds
// with a fixed prompt; any tool the model has is available during that turn.
// If channelId is set, the final reply is posted there.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../types.js";

export interface ScheduleItem {
  name: string;
  everySeconds: number;
  prompt: string;
  channelId: string | null;
  createdAt: string;
  lastRunAt: string | null;
  nextRunAt: string;
}

export function slugName(name: unknown): string {
  const s = String(name).toLowerCase().trim().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!s) throw new Error("schedule name must contain letters or digits");
  return s.slice(0, 48);
}

export class Scheduler {
  private file: string;
  private timer: NodeJS.Timeout | null = null;
  private running = new Set<string>();

  constructor(private app: App) {
    this.file = join(app.home, "schedules.json");
  }

  list(): ScheduleItem[] {
    if (!existsSync(this.file)) return [];
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  save(items: ScheduleItem[]): void {
    mkdirSync(this.app.home, { recursive: true });
    writeFileSync(this.file, JSON.stringify(items, null, 2));
  }

  add({ name, everySeconds, prompt, channelId = null }: { name: string; everySeconds: number; prompt: string; channelId?: string | null }): ScheduleItem {
    const slug = slugName(name);
    const items = this.list().filter((s) => s.name !== slug);
    const now = Date.now();
    const minEvery = Math.max(1, Number(this.app.config.scheduler?.minEverySeconds) || 10);
    const every = Math.max(minEvery, Number(everySeconds) || 300);
    const item: ScheduleItem = {
      name: slug,
      everySeconds: every,
      prompt: String(prompt),
      channelId: channelId ? String(channelId) : null,
      createdAt: new Date(now).toISOString(),
      lastRunAt: null,
      nextRunAt: new Date(now + every * 1000).toISOString(),
    };
    items.push(item);
    this.save(items);
    return item;
  }

  remove(name: string): { removed: boolean } {
    const slug = slugName(name);
    const items = this.list();
    const next = items.filter((s) => s.name !== slug);
    this.save(next);
    return { removed: items.length - next.length > 0 };
  }

  start(): void {
    if (this.timer) return;
    const pollMs = Math.max(1, Number(this.app.config.scheduler?.pollSeconds) || 5) * 1000;
    this.timer = setInterval(() => {
      this.tick().catch((err) => this.app.log.warn(`scheduler tick error: ${(err as Error)?.message ?? err}`));
    }, pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // Called from app.onConfigChange when scheduler.* changes.
  restart(): void {
    const wasRunning = Boolean(this.timer);
    this.stop();
    if (wasRunning) this.start();
  }

  private async tick(): Promise<void> {
    const items = this.list();
    if (!items.length) return;
    const now = Date.now();
    let dirty = false;
    for (const item of items) {
      const due = new Date(item.nextRunAt).getTime() || 0;
      if (due > now || this.running.has(item.name)) continue;
      this.running.add(item.name);
      item.lastRunAt = new Date(now).toISOString();
      item.nextRunAt = new Date(now + item.everySeconds * 1000).toISOString();
      dirty = true;
      this.fire(item)
        .catch((err) => this.app.log.warn(`schedule "${item.name}" error: ${(err as Error)?.message ?? err}`))
        .finally(() => this.running.delete(item.name));
    }
    if (dirty) this.save(items);
  }

  private async fire(item: ScheduleItem): Promise<void> {
    this.app.log.info(`[schedule:${item.name}] firing`);
    const out = await this.app.agent.run({
      text: item.prompt,
      history: [],
      profileName: `schedule:${item.name}`,
      maxSteps: Number(this.app.config.scheduler?.maxSteps) || Number(this.app.config.agent?.scheduleMaxSteps) || 10,
    });
    const text = (out?.text || "").trim();
    if (!text) return;
    if (item.channelId && this.app.client) {
      try {
        const channel = await this.app.client.channels.fetch(item.channelId);
        if (channel?.isTextBased() && "send" in channel) {
          const cap = Math.max(200, Math.min(2000, Number(this.app.config.bot?.maxMessageChars) || 1900));
          const chunk = text.length > cap ? text.slice(0, cap - 3) + "..." : text;
          await (channel as { send: (payload: Record<string, unknown>) => Promise<unknown> }).send({
            content: chunk,
            allowedMentions: { parse: [] },
          });
        }
      } catch (err) {
        this.app.log.warn(`[schedule:${item.name}] could not post to ${item.channelId}: ${(err as Error)?.message ?? err}`);
      }
    } else {
      this.app.log.info(`[schedule:${item.name}] result: ${text.slice(0, 300)}`);
    }
  }
}
