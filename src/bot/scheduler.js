// Recurring scheduled prompts. A schedule fires a model turn every N seconds
// with a fixed prompt; any tool the model has is available during that turn.
// If channelId is set, the final reply is posted there.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export function slugName(name) {
  const s = String(name).toLowerCase().trim().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!s) throw new Error("schedule name must contain letters or digits");
  return s.slice(0, 48);
}

export class Scheduler {
  constructor({ app }) {
    this.app = app;
    this.file = join(app.home, "schedules.json");
    this.timer = null;
    this.running = new Set();
  }

  list() {
    if (!existsSync(this.file)) return [];
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  save(items) {
    mkdirSync(this.app.home, { recursive: true });
    writeFileSync(this.file, JSON.stringify(items, null, 2));
  }

  add({ name, everySeconds, prompt, channelId = null }) {
    const slug = slugName(name);
    const items = this.list().filter((s) => s.name !== slug);
    const now = Date.now();
    const every = Math.max(10, Number(everySeconds) || 300);
    const item = {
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

  remove(name) {
    const slug = slugName(name);
    const items = this.list();
    const next = items.filter((s) => s.name !== slug);
    this.save(next);
    return { removed: items.length - next.length > 0 };
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((err) => this.app.log.warn(`scheduler tick error: ${err?.message ?? err}`));
    }, 5000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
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
        .catch((err) => this.app.log.warn(`schedule "${item.name}" error: ${err?.message ?? err}`))
        .finally(() => this.running.delete(item.name));
    }
    if (dirty) this.save(items);
  }

  async fire(item) {
    this.app.log.info(`[schedule:${item.name}] firing`);
    const out = await this.app.agent.run({
      text: item.prompt,
      history: [],
      profileName: `schedule:${item.name}`,
      maxSteps: 10,
    });
    const text = (out?.text || "").trim();
    if (!text) return;
    if (item.channelId && this.app.client) {
      try {
        const channel = await this.app.client.channels.fetch(item.channelId);
        if (channel?.send) {
          const chunk = text.length > 2000 ? text.slice(0, 1997) + "..." : text;
          await channel.send({ content: chunk, allowedMentions: { parse: [] } });
        }
      } catch (err) {
        this.app.log.warn(`[schedule:${item.name}] could not post to ${item.channelId}: ${err?.message ?? err}`);
      }
    } else {
      this.app.log.info(`[schedule:${item.name}] result: ${text.slice(0, 300)}`);
    }
  }
}
