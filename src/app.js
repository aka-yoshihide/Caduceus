// Application wiring: every subsystem gets the shared `app` object, which
// exposes live config, the tool registry, provider pool, discord client,
// profiles, scheduler, MCP manager and the agent. Built once; started/stopped
// by the CLI.
import { join } from "node:path";
import { loadConfig, resolveHome } from "./config.js";
import { ProviderPool } from "./providers/index.js";
import { ToolRegistry } from "./tools/registry.js";
import { registerDiscordTools } from "./tools/discord.js";
import { registerWebTools } from "./tools/web.js";
import { registerSettingsTools } from "./tools/settings.js";
import { registerProfileTools } from "./tools/profiles.js";
import { registerScheduleTools } from "./tools/schedule.js";
import { ProfileStore } from "./profiles/store.js";
import { ProfileRuntime } from "./profiles/runtime.js";
import { Scheduler } from "./bot/scheduler.js";
import { McpManager } from "./mcp/client.js";
import { Agent } from "./agent/agent.js";
import { createDiscordClient } from "./bot/bot.js";

export function createApp({ home: homeOverride, log } = {}) {
  const app = {
    home: resolveHome(homeOverride),
    log,
    config: null,
    registry: new ToolRegistry(),
    pool: null,
    client: null,
    agent: null,
    profiles: null,
    scheduler: null,
    mcp: null,
    startedAt: null,
    tickTimer: null,
    onReady: null,
    onConfigChange: null,
  };

  app.config = loadConfig(app.home);
  app.pool = new ProviderPool({ getConfig: () => app.config, log });
  app.pool.onEvent((evt) => {
    if (evt.type === "retry" || evt.type === "fail") return; // already logged by pool
    if (evt.type === "ring_exhausted") return;
    if (evt.type === "success" && evt.rounds > 1) log.info(`provider ${evt.provider} answered after rotation`);
  });

  registerWebTools(app.registry, app);
  registerSettingsTools(app.registry, app);
  const store = new ProfileStore(join(app.home, "profiles"));
  app.profiles = new ProfileRuntime({ app, store });
  registerProfileTools(app.registry, app);
  app.scheduler = new Scheduler({ app });
  registerScheduleTools(app.registry, app);
  registerDiscordTools(app.registry, app);
  app.mcp = new McpManager({ app });
  app.agent = new Agent(app);

  app.onConfigChange = (path) => {
    app.log.debug(`config changed: ${path}`);
    // MCP toggles reconnect immediately; tick cadence restarts the timer.
    app.mcp.handleConfigChange(path).catch((err) => log.warn(`mcp reconfig failed: ${err?.message ?? err}`));
    if (path === "autonomy.tickSeconds" || path === "autonomy.enabled") app.restartTickLoop();
  };

  app.restartTickLoop = () => {
    if (app.tickTimer) clearInterval(app.tickTimer);
    app.tickTimer = null;
    if (!app.startedAt) return;
    if (app.config.autonomy?.enabled === false) return;
    const seconds = Math.max(5, Number(app.config.autonomy?.tickSeconds) || 30);
    app.tickTimer = setInterval(() => {
      app.profiles.dispatchTick().catch((err) => log.warn(`tick dispatch error: ${err?.message ?? err}`));
    }, seconds * 1000);
    app.tickTimer.unref?.();
  };

  app.start = async () => {
    if (!app.config.token) {
      throw new Error("No Discord bot token saved. Run `caduceus start` to add one.");
    }
    app.startedAt = Date.now();

    // MCP first so its tools exist before the first model turn.
    await app.mcp.connectAll();

    app.client = createDiscordClient(app);
    await app.client.login(app.config.token);

    app.scheduler.start();
    app.restartTickLoop();
    await app.profiles.activatePersistent();
    log.info(`Caduceus started — provider ${app.pool.status().active} (${app.pool.status().policy}), ${app.registry.names().length} tools`);
  };

  app.stop = async () => {
    if (app.tickTimer) clearInterval(app.tickTimer);
    app.tickTimer = null;
    app.scheduler.stop();
    for (const p of app.profiles.status()) {
      if (p.active) app.profiles.deactivate(p.name);
    }
    app.mcp.closeAll();
    if (app.client) {
      try {
        await app.client.destroy();
      } catch {
        /* already closed */
      }
      app.client = null;
    }
    app.startedAt = null;
  };

  return app;
}

// Invite URL with the permissions Caduceus's tools need. Administrator is the
// single short grant; narrower bitmasks are listed in the README.
export function inviteUrl(clientId, { administrator = true } = {}) {
  const perms = administrator
    ? "8"
    : String(
        0x400n | // View Channel
          0x800n | // Send Messages
          0x2000n | // Manage Messages
          0x10000n | // Read Message History
          0x40n | // Add Reactions
          0x2n | // Kick Members
          0x10000000n | // Manage Roles
          0x10n | // Manage Channels
          0x10000000000n, // Moderate Members
      );
  return `https://discord.com/oauth2/authorize?client_id=${clientId}&scope=bot%20applications.commands&permissions=${perms}`;
}
