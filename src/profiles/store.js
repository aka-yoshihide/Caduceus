// Profiles are first-class artifacts on disk:
//   <home>/profiles/<slug>/profile.json   meta
//   <home>/profiles/<slug>/index.js       code (the body of an async function)
//   <home>/profiles/<slug>/state.json     persistent per-profile state
// The model can create, edit, delete, merge and activate them from chat.
import { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

export const PROFILE_TEMPLATE = `// Runs once on activation. \`ctx\` is your entire surface.
// Available on ctx:
//   ctx.tools.<toolName>(args)      Promise — any Caduceus tool (discord_*, web_*, settings_*, profile_*, schedule_*, mcp__*)
//   ctx.onMessage(async (msg) => {})  msg: { id, content, channelId, guildId, authorId, authorName, isBot, createdAt }
//   ctx.every(seconds, async () => {})  timer cleared on deactivate
//   ctx.onTick(async () => {})      runs on each autonomy tick (default 30s)
//   ctx.ask(prompt)                 Promise<string> — one-shot model call, no tools
//   ctx.agent(task)                 Promise<string> — sub-agent with every tool
//   ctx.state.get(key) / ctx.state.set(key, value)   persistent across restarts
//   ctx.log(...args)                goes to the Caduceus log
//   ctx.profile                      { name, description }
//
// Example: watch chat and delete scam links.
ctx.onMessage(async (msg) => {
  if (msg.isBot) return;
  if (!/free\\s+nitro|gift\\s+nitro/i.test(msg.content)) return;
  ctx.log("scam pattern in", msg.channelId, "from", msg.authorName);
  await ctx.tools.discord_delete_message({
    channelId: msg.channelId,
    messageId: msg.id,
    reason: "scam pattern",
  });
  await ctx.tools.discord_timeout_member({
    guildId: msg.guildId,
    userId: msg.authorId,
    minutes: 60,
    reason: "scam link",
  });
});
`;

export function slugify(name) {
  const slug = String(name)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!slug) throw new Error("profile name must contain letters or digits");
  return slug;
}

export function validateProfileCode(code) {
  if (typeof code !== "string" || !code.trim()) throw new Error("profile code is empty");
  if (code.length > 200_000) throw new Error("profile code exceeds 200 KB");
  // Compile only — never execute here. Same wrapper the runtime uses.
  try {
    new vm.Script(`(async (ctx) => { "use strict";\n${code}\n})`, { filename: "profile-validation" });
  } catch (err) {
    throw new Error(`profile code does not compile: ${err.message}`);
  }
  return true;
}

export class ProfileStore {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  path(slug, ...rest) {
    return join(this.dir, slug, ...rest);
  }

  list() {
    const out = [];
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const metaFile = this.path(entry.name, "profile.json");
      if (!existsSync(metaFile)) continue;
      try {
        const meta = JSON.parse(readFileSync(metaFile, "utf8"));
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

  get(name) {
    const slug = slugify(name);
    const metaFile = this.path(slug, "profile.json");
    if (!existsSync(metaFile)) return null;
    const meta = JSON.parse(readFileSync(metaFile, "utf8"));
    const codeFile = this.path(slug, "index.js");
    const code = existsSync(codeFile) ? readFileSync(codeFile, "utf8") : "";
    return { ...meta, slug, code };
  }

  save(slug, meta, code) {
    validateProfileCode(code);
    mkdirSync(this.path(slug), { recursive: true });
    writeFileSync(this.path(slug, "profile.json"), JSON.stringify(meta, null, 2));
    writeFileSync(this.path(slug, "index.js"), code);
  }

  create({ name, description = "", code, persistent = false, tags = [] }) {
    const slug = slugify(name);
    if (existsSync(this.path(slug, "profile.json"))) throw new Error(`profile already exists: ${slug}`);
    const now = new Date().toISOString();
    const meta = { name: String(name), slug, description: String(description || ""), persistent: Boolean(persistent), tags, createdAt: now, updatedAt: now };
    this.save(slug, meta, code);
    return { ...meta, code };
  }

  update(name, patch) {
    const existing = this.get(name);
    if (!existing) throw new Error(`profile not found: ${name}`);
    const code = patch.code ?? existing.code;
    const meta = {
      ...existing,
      ...("description" in patch ? { description: String(patch.description) } : {}),
      ...("persistent" in patch ? { persistent: Boolean(patch.persistent) } : {}),
      ...("tags" in patch && Array.isArray(patch.tags) ? { tags: patch.tags } : {}),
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

  remove(name) {
    const existing = this.get(name);
    if (!existing) throw new Error(`profile not found: ${name}`);
    rmSync(this.path(existing.slug), { recursive: true, force: true });
    return { removed: existing.slug };
  }

  // Merge source profiles' code into target, in order, each wrapped in a
  // labeled block so the model (and a human) can see where a section came from.
  merge({ target, sources, deleteSources = false, description }) {
    if (!Array.isArray(sources) || !sources.length) throw new Error("sources array required");
    let merged = this.get(target);
    let baseCode = "";
    if (merged) {
      baseCode = merged.code;
    } else {
      merged = { name: String(target), slug: slugify(target), description: "", persistent: false, tags: [], createdAt: new Date().toISOString() };
    }
    const parts = [baseCode.trim()].filter(Boolean);
    for (const srcName of sources) {
      const src = this.get(srcName);
      if (!src) throw new Error(`source profile not found: ${srcName}`);
      if (src.slug === merged.slug) continue;
      parts.push(`// ── merged from profile: ${src.slug} ──\n${src.code.trim()}`);
    }
    const code = parts.join("\n\n") + "\n";
    const meta = {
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

  statePath(slug) {
    return this.path(slug, "state.json");
  }

  readState(slug) {
    const f = this.statePath(slug);
    if (!existsSync(f)) return {};
    try {
      return JSON.parse(readFileSync(f, "utf8"));
    } catch {
      return {};
    }
  }

  writeState(slug, state) {
    mkdirSync(this.path(slug), { recursive: true });
    const tmp = this.statePath(slug) + ".tmp";
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.statePath(slug));
  }
}
