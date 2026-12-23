// Profile tools exposed to the model. These are how Caduceus writes, edits,
// merges, deletes and activates its own profiles from inside chat.
import { validateProfileCode, PROFILE_TEMPLATE } from "../profiles/store.js";

export function registerProfileTools(registry, app) {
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
      run: async ({ name }) => {
        const p = store().get(name);
        if (!p) throw new Error(`profile not found: ${name}`);
        const live = app.profiles.active.has(p.slug);
        return { name: p.name, slug: p.slug, description: p.description, persistent: p.persistent, active: live, updatedAt: p.updatedAt, code: p.code };
      },
    })
    .define("profile_create", {
      description:
        "Create a new profile. The code is the body of an async function receiving `ctx` (tools, onMessage, every, onTick, state, ask, agent, log). " +
        "Profiles run inside a vm sandbox: they cannot use require/import/fs/process — all side effects go through ctx.tools.*. " +
        "Set persistent=true to auto-activate on every bot start. Use profile_get on an existing profile to see the exact ctx surface.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Short kebab-case name, e.g. 'watchdog'." },
          description: { type: "string" },
          code: { type: "string", description: "JavaScript body (async ctx function body)." },
          persistent: { type: "boolean", description: "Auto-start when Caduceus boots." },
          activate: { type: "boolean", description: "Activate immediately after saving." },
        },
        required: ["name", "code"],
      },
      run: async ({ name, description, code, persistent = false, activate = false }) => {
        if (!app.config.profiles?.enabled) throw new Error("profiles are disabled in settings (profiles.enabled = false)");
        const profile = store().create({ name, description, code, persistent });
        let activation = null;
        if (activate) activation = await app.profiles.activate(profile.slug);
        return { created: profile.slug, persistent: profile.persistent, activated: Boolean(activate), activation };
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
        "If the profile is active, it is deactivated first and re-activated after the edit (if persistent or it was active).",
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
      run: async ({ name, description, code, persistent, rename }) => {
        if (code !== undefined) validateProfileCode(code);
        const wasActive = app.profiles.active.has(String(name).toLowerCase());
        if (wasActive) app.profiles.deactivate(name);
        const updated = store().update(name, { description, code, persistent, rename });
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
      run: async ({ name }) => {
        app.profiles.deactivate(name);
        const r = store().remove(name);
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
      run: async ({ target, sources, deleteSources = false, description }) => {
        for (const s of sources) app.profiles.deactivate(s);
        const merged = store().merge({ target, sources, deleteSources: Boolean(deleteSources), description });
        return { target: merged.slug, sources, deleteSources: Boolean(deleteSources), codeLength: merged.code.length };
      },
    })
    .define("profile_activate", {
      description: "Activate a profile now (runs its code, registers handlers; sets persistent=true so it survives restarts).",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      run: async ({ name }) => app.profiles.activate(name),
    })
    .define("profile_deactivate", {
      description: "Stop an active profile and clear its timers/handlers (sets persistent=false).",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      run: async ({ name }) => app.profiles.deactivate(name),
    })
    .define("profile_test", {
      description: "Compile-check profile code (or an existing profile by name) without activating it. Returns ok:true or the syntax error.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" }, code: { type: "string" } },
      },
      run: async ({ name, code }) => {
        let src = code;
        if (!src && name) {
          const p = store().get(name);
          if (!p) throw new Error(`profile not found: ${name}`);
          src = p.code;
        }
        validateProfileCode(src);
        return { ok: true };
      },
    });
}
