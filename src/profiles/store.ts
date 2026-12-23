// Profiles are first-class artifacts on disk:
//   <home>/profiles/<slug>/profile.json   meta
//   <home>/profiles/<slug>/index.js       code (the body of an async function)
//   <home>/profiles/<slug>/state.json     persistent per-profile state
// The model can create, edit, delete, merge and activate them from chat.
import { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

export interface ProfileMeta {
  name: string;
  slug: string;
  description: string;
  persistent: boolean;
  tags?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface Profile extends ProfileMeta {
  code: string;
}

export const PROFILE_TEMPLATE = `// Runs once on activation. \`ctx\` is the entire surface.
// Events:
//   ctx.onMessage(async (msg) => {})       msg: { id, content, channelId, guildId, authorId, authorName, isBot, createdAt }
//   ctx.onMessageUpdate(async (msg) => {}) same + previousContent
//   ctx.onMessageDelete(async (msg) => {})
//   ctx.onReactionAdd(async (r) => {})     r: { messageId, channelId, guildId, messageAuthorId, userId, username, bot, emoji, emojiName, emojiId, custom, animated }
//   ctx.onReactionRemove(async (r) => {})
//   ctx.onMemberJoin(async (m) => {})      m: { id, username, displayName, bot, guildId, joinedAt, accountCreated, roles }
//   ctx.onMemberLeave(async (m) => {})
//   ctx.onReady(async (info) => {})        info: { user: { id, username, tag }, guilds: [{ id, name }], at }
//   ctx.onTick(async (info) => {})         runs every autonomy.tickSeconds (default 30s)
//   ctx.onInteraction(async (i) => {})     i: { id, token, type, data, guildId, channelId, userId, username, member, message, customId, commandName, componentType, values }
//   ctx.onRaw("MESSAGE_CREATE", async (d) => {})   any raw gateway dispatch (case-insensitive); onRaw("*", packet) gets { t, d } for all
// Timers:
//   ctx.every(seconds, fn)                  repeating timer, cleared on deactivate
//   ctx.after(ms, fn)                       one-shot timeout in milliseconds
//   await ctx.sleep(ms)                     tracked delay
// Tools & I/O:
//   await ctx.tools.<toolName>(args)        any Caduceus tool (discord_*, web_*, settings_*, profile_*, schedule_*, mcp__*)
//   ctx.tools.has(name) / .names() / .call(name, args)
//   await ctx.http.get/post/put/patch/del/fetch(url, options)   sandboxed HTTP → { status, headers, body, json?, truncated }
//   await ctx.send(channelId, content, extra?) / await ctx.reply(msg, content)
//   ctx.discord.guild(id) / .channels(guildId) / .roles(guildId) / .members(guildId, limit?) / .member(guildId, userId) / .messages(channelId, limit?)
//   ctx.discord.send(channelId, payload) / .respond(interactionId, token, body)
//   await ctx.discord.api(method, path, body?, reason?)   raw Discord REST against any endpoint the bot token reaches
// State & model:
//   ctx.state.get(key) / .set(key, value) / .delete(key) / .keys() / .all() / .clear()   persisted across restarts
//   await ctx.ask(prompt)                   one-shot model call, returns text
//   await ctx.agent(task)                   sub-agent with every tool, returns final text
//   ctx.settings()                          redacted config snapshot
//   ctx.uuid() / ctx.now() / ctx.random() / ctx.randomInt(min, max) / ctx.log(...args) / ctx.profile = { name, slug }
//
// Example: count messages per channel and report every 100th.
ctx.onMessage(async (msg) => {
  if (msg.isBot) return;
  const key = "count:" + msg.channelId;
  const n = (ctx.state.get(key) || 0) + 1;
  ctx.state.set(key, n);
  if (n % 100 === 0) {
    await ctx.send(msg.channelId, n + " messages counted here.");
  }
});
`;

export function slugify(name: unknown): string {
  const slug = String(name)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!slug) throw new Error("profile name must contain letters or digits");
  return slug;
}

export function validateProfileCode(code: unknown, maxBytes = 200_000): boolean {
  if (typeof code !== "string" || !code.trim()) throw new Error("profile code is empty");
  if (code.length > maxBytes) throw new Error(`profile code exceeds ${maxBytes} bytes`);
  // Compile only — never execute here. Same wrapper the runtime uses.
  try {
    new vm.Script(`(async (ctx) => { "use strict";\n${code}\n})`, { filename: "profile-validation" });
  } catch (err) {
    throw new Error(`profile code does not compile: ${(err as Error).message}`);
  }
  return true;
}

export class ProfileStore {
  constructor(
    public dir: string,
    private maxCodeBytes: () => number = () => 200_000,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  codeLimit(): number {
    const n = Number(this.maxCodeBytes());
    return Number.isFinite(n) && n > 0 ? n : 200_000;
  }

  path(slug: string, ...rest: string[]): string {
    return join(this.dir, slug, ...rest);
  }

  list(): (ProfileMeta & { codeLength: number })[] {
    const out: (ProfileMeta & { codeLength: number })[] = [];
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const metaFile = this.path(entry.name, "profile.json");
      if (!existsSync(metaFile)) continue;
      try {
        const meta = JSON.parse(readFileSync(metaFile, "utf8")) as ProfileMeta;
        const code = existsSync(this.path(entry.name, "index.js"))
          ? readFileSync(this.path(entry.name, "index.js"), "utf8")
          : "";
        out.push({ ...meta, codeLength: code.length });
      } catch {
        /* skip corrupt profile dirs */
      }
    }
    return out.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  get(name: string): Profile | null {
    const slug = slugify(name);
    const metaFile = this.path(slug, "profile.json");
    if (!existsSync(metaFile)) return null;
    const meta = JSON.parse(readFileSync(metaFile, "utf8")) as ProfileMeta;
    const codeFile = this.path(slug, "index.js");
    const code = existsSync(codeFile) ? readFileSync(codeFile, "utf8") : "";
    return { ...meta, slug, code };
  }

  save(slug: string, meta: ProfileMeta, code: string): void {
    validateProfileCode(code, this.codeLimit());
    mkdirSync(this.path(slug), { recursive: true });
    writeFileSync(this.path(slug, "profile.json"), JSON.stringify(meta, null, 2));
    writeFileSync(this.path(slug, "index.js"), code);
  }

  create({ name, description = "", code, persistent = false, tags = [] }: { name: string; description?: string; code: string; persistent?: boolean; tags?: string[] }): Profile {
    const slug = slugify(name);
    if (existsSync(this.path(slug, "profile.json"))) throw new Error(`profile already exists: ${slug}`);
    const now = new Date().toISOString();
    const meta: ProfileMeta = { name: String(name), slug, description: String(description || ""), persistent: Boolean(persistent), tags, createdAt: now, updatedAt: now };
    this.save(slug, meta, code);
    return { ...meta, code };
  }

  update(name: string, patch: { description?: string; code?: string; persistent?: boolean; tags?: string[]; rename?: string }): Profile {
    const existing = this.get(name);
    if (!existing) throw new Error(`profile not found: ${name}`);
    const code = patch.code ?? existing.code;
    const meta: ProfileMeta = {
      ...existing,
      ...(patch.description !== undefined ? { description: String(patch.description) } : {}),
      ...(patch.persistent !== undefined ? { persistent: Boolean(patch.persistent) } : {}),
      ...(Array.isArray(patch.tags) ? { tags: patch.tags } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (patch.rename) {
      const newSlug = slugify(patch.rename);
      if (newSlug !== existing.slug && existsSync(this.path(newSlug, "profile.json"))) {
        throw new Error(`target profile already exists: ${newSlug}`);
      }
      meta.name = String(patch.rename);
      meta.slug = newSlug;
      this.save(newSlug, meta, code);
      if (newSlug !== existing.slug) rmSync(this.path(existing.slug), { recursive: true, force: true });
      return { ...meta, code };
    }
    this.save(existing.slug, meta, code);
    return { ...meta, code };
  }

  remove(name: string): { removed: string } {
    const existing = this.get(name);
    if (!existing) throw new Error(`profile not found: ${name}`);
    rmSync(this.path(existing.slug), { recursive: true, force: true });
    return { removed: existing.slug };
  }

  // Merge source profiles' code into target, in order, each wrapped in a
  // labeled block so the model (and a human) can see where a section came from.
  merge({ target, sources, deleteSources = false, description }: { target: string; sources: string[]; deleteSources?: boolean; description?: string }): Profile {
    if (!Array.isArray(sources) || !sources.length) throw new Error("sources array required");
    let merged: Profile;
    let baseCode = "";
    const existing = this.get(target);
    if (existing) {
      merged = existing;
      baseCode = existing.code;
    } else {
      merged = { name: String(target), slug: slugify(target), description: "", persistent: false, tags: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), code: "" };
    }
    const parts = [baseCode.trim()].filter(Boolean);
    for (const srcName of sources) {
      const src = this.get(srcName);
      if (!src) throw new Error(`source profile not found: ${srcName}`);
      if (src.slug === merged.slug) continue;
      parts.push(`// ── merged from profile: ${src.slug} ──\n${src.code.trim()}`);
    }
    const code = parts.join("\n\n") + "\n";
    const meta: ProfileMeta = {
      ...merged,
      description: description ?? merged.description ?? `merged profile (${target})`,
      updatedAt: new Date().toISOString(),
    };
    this.save(merged.slug, meta, code);
    if (deleteSources) {
      for (const srcName of sources) {
        const src = this.get(srcName);
        if (src && src.slug !== merged.slug) rmSync(this.path(src.slug), { recursive: true, force: true });
      }
    }
    return { ...meta, code };
  }

  statePath(slug: string): string {
    return this.path(slug, "state.json");
  }

  readState(slug: string): Record<string, unknown> {
    const f = this.statePath(slug);
    if (!existsSync(f)) return {};
    try {
      return JSON.parse(readFileSync(f, "utf8"));
    } catch {
      return {};
    }
  }

  writeState(slug: string, state: Record<string, unknown>): void {
    mkdirSync(this.path(slug), { recursive: true });
    writeFileSync(this.statePath(slug), JSON.stringify(state, null, 2));
  }
}
