import type { Client } from "discord.js";
import type { CaduceusConfig } from "./config.js";
import type { Logger, ProviderPool } from "./providers/index.js";
import type { ToolRegistry } from "./tools/registry.js";
import type { ProfileRuntime } from "./profiles/runtime.js";
import type { Scheduler } from "./bot/scheduler.js";
import type { McpManager } from "./mcp/client.js";
import type { Agent } from "./agent/agent.js";

// Shared runtime surface handed to every subsystem and tool. Built once in
// createApp(); components read each other through this object.
export interface App {
  home: string;
  log: Logger;
  config: CaduceusConfig;
  registry: ToolRegistry;
  pool: ProviderPool;
  client: Client | null;
  agent: Agent;
  profiles: ProfileRuntime;
  scheduler: Scheduler;
  mcp: McpManager;
  startedAt: number | null;
  tickTimer: NodeJS.Timeout | null;
  onReady: ((client: Client) => void) | null;
  onConfigChange: ((path: string) => void) | null;
  restartTickLoop(): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}
