// Profile tools exposed to the model. These are how Caduceus writes, edits,
// merges, deletes and activates its own profiles from inside chat.
import { validateProfileCode, PROFILE_TEMPLATE } from "../profiles/store.js";
import type { App } from "../types.js";
import type { ToolRegistry } from "./registry.js";

export function registerProfileTools(registry: ToolRegistry, app: App): void {
  const store = () => app.profiles.store;

  registry
    .define("profile_list", {
      description: "List every profile on disk with name, description, persistent flag, and whether it is active right now.",
      parameters: { type: "object", properties: {} },
      run: async () => app.profiles.status(),
    })
    .define("profile_get", {
      description: "Read one profile: metadata plus its full JavaScript code.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      run: async (args) => {
        const p = store().get(String(args["name"]));
        if (!p) throw new Error(`profile not found: ${args["name"]}`);
        const live = app.profiles.active.has(p.slug);
        return {
          name: p.name,
          slug: p.slug,
          description: p.description,
          persistent: p.persistent,
          active: live,
          updatedAt: p.updatedAt,
          code: p.code,
        };
      },
    })
    .define("profile_create", {
      description:
        "Create a new profile. The code is the body of an async function receiving `ctx` (tools, http, events, timers, state, model, discord helpers). " +
        "Profiles run inside a vm sandbox: no require/import/fs/process — side effects go through ctx.tools.*, ctx.http.*, ctx.send, ctx.discord.*. " +
        "Event hooks: onMessage, onMessageUpdate, onMessageDelete, onReactionAdd, onReactionRemove, onMemberJoin, onMemberLeave, onReady, onTick, onInteraction, onRaw. " +
        "Call profile_template for the full ctx reference. Set persistent=true to auto-activate on every bot start.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Short kebab-case name, e.g. 'tally'." },
          description: { type: "string" },
          code: { type: "string", description: "JavaScript body (async ctx function body)." },
          persistent: { type: "boolean", description: "Auto-start when Caduceus boots." },
          activate: { type: "boolean", description: "Activate immediately after saving." },
        },
        required: ["name", "code"],
      },
      run: async (args) => {
        if (!app.config.profiles?.enabled) throw new Error("profiles are disabled in settings (profiles.enabled = false)");
        const profile = store().create({
          name: String(args["name"]),
          description: String(args["description"] ?? ""),
          code: String(args["code"] ?? ""),
          persistent: Boolean(args["persistent"]),
        });
        let activation: unknown = null;
        if (args["activate"]) activation = await app.profiles.activate(profile.slug);
        return { created: profile.slug, persistent: profile.persistent, activated: Boolean(args["activate"]), activation };
      },
    })
    .define("profile_template", {
      description: "Return a starter profile template documenting every ctx function and a working example.",
      parameters: { type: "object", properties: {} },
      run: async () => ({ template: PROFILE_TEMPLATE }),
    })
    .define("profile_update", {
      description:
        "Edit an existing profile's description, code, persistent flag, or rename it. " +
        "If the profile is active, it is deactivated first and re-activated after the edit (if it was active).",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          code: { type: "string" },
          persistent: { type: "boolean" },
          rename: { type: "string" },
        },
        required: ["name"],
      },
      run: async (args) => {
        const name = String(args["name"]);
        const code = args["code"] !== undefined ? String(args["code"]) : undefined;
        if (code !== undefined) validateProfileCode(code, store().codeLimit());
        const wasActive = app.profiles.active.has(name.toLowerCase());
        if (wasActive) app.profiles.deactivate(name);
        const updated = store().update(name, {
          description: args["description"] !== undefined ? String(args["description"]) : undefined,
          code,
          persistent: args["persistent"] !== undefined ? Boolean(args["persistent"]) : undefined,
          rename: args["rename"] !== undefined ? String(args["rename"]) : undefined,
        });
        let reactivated = false;
        if (wasActive) {
          await app.profiles.activate(updated.slug, { persist: false });
          reactivated = true;
        }
        return { updated: updated.slug, reactivated, persistent: updated.persistent };
      },
    })
    .define("profile_delete", {
      description: "Deactivate and permanently delete a profile from disk.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      run: async (args) => {
        app.profiles.deactivate(String(args["name"]));
        const r = store().remove(String(args["name"]));
        return { deleted: r.removed };
      },
    })
    .define("profile_merge", {
      description:
        "Merge one or more source profiles' code into a target profile (target code first, then each source in a labeled block). " +
        "Target is created if missing. Set deleteSources=true to remove the merged sources afterward.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string" },
          sources: { type: "array", items: { type: "string" }, description: "Profile names to merge in, in order." },
          deleteSources: { type: "boolean" },
          description: { type: "string" },
        },
        required: ["target", "sources"],
      },
      run: async (args) => {
        const sources = (args["sources"] as string[]) ?? [];
        for (const s of sources) app.profiles.deactivate(s);
        const merged = store().merge({
          target: String(args["target"]),
          sources: sources.map(String),
          deleteSources: Boolean(args["deleteSources"]),
          description: args["description"] !== undefined ? String(args["description"]) : undefined,
        });
        return { target: merged.slug, sources, deleteSources: Boolean(args["deleteSources"]), codeLength: merged.code.length };
      },
    })
    .define("profile_activate", {
      description: "Activate a profile now (runs its code, registers handlers; sets persistent=true so it survives restarts).",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      run: async (args) => app.profiles.activate(String(args["name"])),
    })
    .define("profile_deactivate", {
      description: "Stop an active profile and clear its timers/handlers (sets persistent=false).",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      run: async (args) => app.profiles.deactivate(String(args["name"])),
    })
    .define("profile_test", {
      description: "Compile-check profile code (or an existing profile by name) without activating it. Returns ok:true or the syntax error.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" }, code: { type: "string" } },
      },
      run: async (args) => {
        let src: string | undefined = args["code"] !== undefined ? String(args["code"]) : undefined;
        if (!src && args["name"]) {
          const p = store().get(String(args["name"]));
          if (!p) throw new Error(`profile not found: ${args["name"]}`);
          src = p.code;
        }
        validateProfileCode(src, store().codeLimit());
        return { ok: true };
      },
    });
}
