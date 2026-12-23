// Application wiring: config, provider pool, tool registry, profile runtime,
// scheduler, MCP manager, agent, Discord client, tick loop. One object shared
// by every subsystem; start() brings the bot online.
import { Client } from "discord.js";
import { loadConfig, resolveHome, type CaduceusConfig } from "./config.js";
import type { Logger } from "./logger.js";
import { createLogger } from "./logger.js";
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
import { createClient } from "./bot/bot.js";
import type { App as AppShape } from "./types.js";

export function createApp({ home: homeOverride, log: logOverride }: { home?: string; log?: Logger } = {}): AppShape {
  const home = resolveHome(homeOverride);
  const config = loadConfig(home);
  let appRef: AppShape | null = null;
  const theLog: Logger =
    logOverride ??
    createLogger(() => ({
      level: appRef?.config?.logging?.level,
      timestamps: appRef?.config?.logging?.timestamps,
    }));
  const registry = new ToolRegistry();

  const app: AppShape = {
    home,
    log: theLog,
    config,
    registry,
    pool: null as unknown as ProviderPool,
    client: null,
    agent: null as unknown as Agent,
    profiles: null as unknown as ProfileRuntime,
    scheduler: null as unknown as Scheduler,
    mcp: null as unknown as McpManager,
    startedAt: null,
    tickTimer: null,
    onReady: null,
    onConfigChange: null,
    restartTickLoop,
    start,
    stop,
  } as AppShape;
  appRef = app;

  app.pool = new ProviderPool({ getConfig: () => app.config, log: theLog });
  app.agent = new Agent(app);
  app.profiles = new ProfileRuntime(
    app,
    new ProfileStore(home + "/profiles", () => Number(app.config.profiles?.maxCodeBytes) || 200000),
  );
  app.scheduler = new Scheduler(app);
  app.mcp = new McpManager(app);

  registerDiscordTools(registry, app);
  registerWebTools(registry, app);
  registerSettingsTools(registry, app);
  registerProfileTools(registry, app);
  registerScheduleTools(registry, app);

  // Live reactions to self-configuration. MCP toggles reconnect the server;
  // tick cadence changes restart the timer; scheduler cadence restarts its
  // poll loop. Everything else (providers, reasoning, discord, web, profiles)
  // is read live on the next call.
  app.onConfigChange = (path: string) => {
    if (path.startsWith("mcp.servers.")) void app.mcp.handleConfigChange(path);
    if (path === "mcp.requestTimeoutMs") void app.mcp.reconnectAll();
    if (path.startsWith("autonomy.")) app.restartTickLoop();
    if (path.startsWith("scheduler.")) app.scheduler.restart();
  };

  function restartTickLoop(): void {
    if (app.tickTimer) clearInterval(app.tickTimer);
    app.tickTimer = null;
    if (!config.autonomy?.enabled) return;
    const ms = Math.max(5, Number(config.autonomy.tickSeconds) || 30) * 1000;
    app.tickTimer = setInterval(() => {
      app.profiles.dispatchTick().catch((err) => theLog.warn(`tick error: ${(err as Error)?.message ?? err}`));
    }, ms);
    app.tickTimer.unref?.();
  }

  async function start(): Promise<void> {
    if (!config.token) throw new Error("no Discord token — run `caduceus setup` first");
    app.client = createClient(app);
    await app.client.login(config.token);
    app.scheduler.start();
    restartTickLoop();
    await app.profiles.activatePersistent();
    await app.mcp.connectAll();
  }

  async function stop(): Promise<void> {
    if (app.tickTimer) clearInterval(app.tickTimer);
    app.scheduler.stop();
    app.mcp.closeAll();
    if (app.client) await app.client.destroy();
    app.client = null;
  }

  return app;
}

export type { Client };

const ADMIN_PERMISSIONS = 8n;
const DEFAULT_PERMISSIONS: bigint =
  (1n << 10n) | (1n << 11n) | (1n << 16n) | (1n << 6n) | (1n << 13n) | (1n << 4n) |
  (1n << 28n) | (1n << 1n) | (1n << 40n) | (1n << 14n) | (1n << 15n) | (1n << 18n);

export function inviteUrl(clientId: string, { administrator = true }: { administrator?: boolean } = {}): string {
  const permissions = administrator ? ADMIN_PERMISSIONS : DEFAULT_PERMISSIONS;
  return `https://discord.com/oauth2/authorize?client_id=${clientId}&scope=bot%20applications.commands&permissions=${permissions}`;
}
