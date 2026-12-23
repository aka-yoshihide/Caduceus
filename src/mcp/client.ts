// Minimal MCP stdio client. Servers are configured in config.mcp.servers:
//   { "name": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\data"], "env": {}, "enabled": true } }
// Every tool a server advertises is registered as mcp__<server>__<tool>.
// Transport: newline-delimited JSON-RPC 2.0 over stdin/stdout (MCP 2024-11-05).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import type { App } from "../types.js";

const PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 60000;

export function mcpToolName(server: string, tool: string): string {
  const clean = (s: string) => String(s).replace(/[^a-zA-Z0-9_-]/g, "_");
  return `mcp__${clean(server)}__${clean(tool)}`.slice(0, 64);
}

interface PendingEntry {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

export class McpClient {
  nextId = 1;
  private pending = new Map<number, PendingEntry>();
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: Interface | null = null;
  closing = false;

  constructor(
    private opts: {
      name: string;
      command: string;
      args: string[];
      env: Record<string, string>;
      cwd?: string;
      requestTimeoutMs?: number;
      log: App["log"];
    },
  ) {}

  private resolveSpawn(command: string, args: string[]): { file: string; args: string[]; verbatim: boolean } {
    // On Windows, bare .cmd/.bat shims (npx, npm, …) cannot be spawned
    // directly; route them through cmd.exe. Direct .exe paths are spawned
    // without a shell so args containing spaces are never re-parsed.
    if (process.platform !== "win32") return { file: command, args, verbatim: false };
    const lower = String(command).toLowerCase();
    const needsShim = /\.(cmd|bat)$/.test(lower) || ["npx", "npm", "pnpm", "yarn", "bunx", "uvx"].includes(lower);
    if (!needsShim) return { file: command, args, verbatim: false };
    const quote = (s: unknown) => (/[\s"&|<>^]/.test(String(s)) ? `"${String(s).replace(/"/g, '\\"')}"` : String(s));
    const line = [command, ...args].map(quote).join(" ");
    return {
      file: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${line}"`],
      verbatim: true,
    };
  }

  async connect(): Promise<void> {
    if (!this.opts.command) throw new Error(`mcp server "${this.opts.name}" has no command`);
    const sp = this.resolveSpawn(this.opts.command, this.opts.args);
    this.child = spawn(sp.file, sp.args, {
      cwd: this.opts.cwd || undefined,
      env: { ...process.env, ...this.opts.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: sp.verbatim,
      shell: false,
    });
    this.child.on("error", (err) => this.failAll(new Error(`spawn failed: ${err.message}`)));
    this.child.on("exit", (code) => {
      if (!this.closing) this.opts.log?.warn(`[mcp:${this.opts.name}] exited with code ${code}`);
      this.failAll(new Error(`mcp server exited (${code})`));
    });
    this.child.stderr.on("data", (d: Buffer) => {
      const msg = d.toString().trim();
      if (msg) this.opts.log?.debug(`[mcp:${this.opts.name}] stderr: ${msg.slice(0, 300)}`);
    });

    this.rl = createInterface({ input: this.child.stdout });
    this.rl.on("line", (line) => this.onLine(line));

    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "caduceus", version: "0.1.0" },
    });
    this.notify("notifications/initialized", {});
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private send(obj: unknown): void {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeoutMs = Math.max(1000, Number(this.opts.requestTimeoutMs) || REQUEST_TIMEOUT_MS);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`mcp:${this.opts.name} ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      // Some servers print banners to stdout; ignore non-JSON lines.
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(`mcp:${this.opts.name} ${entry.method}: ${msg.error.message ?? JSON.stringify(msg.error)}`));
      else entry.resolve(msg.result);
    }
  }

  private failAll(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  async listTools(): Promise<{ name: string; description?: string; inputSchema?: Record<string, unknown> }[]> {
    const res = (await this.request("tools/list", {})) as { tools?: { name: string; description?: string; inputSchema?: Record<string, unknown> }[] };
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const res = (await this.request("tools/call", { name, arguments: args ?? {} })) as {
      content?: { type: string; text?: string; resource?: { text?: string } }[];
      isError?: boolean;
    };
    const text = (res?.content || [])
      .map((part) => {
        if (part.type === "text") return part.text;
        if (part.type === "resource" && part.resource?.text) return part.resource.text;
        return JSON.stringify(part);
      })
      .join("\n");
    if (res?.isError) throw new Error(text || `tool ${name} returned isError`);
    return text || res;
  }

  close(): void {
    this.closing = true;
    this.failAll(new Error("mcp client closed"));
    try {
      this.child?.stdin?.end();
      this.child?.kill();
    } catch {
      /* already gone */
    }
    this.child = null;
    this.rl?.close();
    this.rl = null;
  }
}

export class McpManager {
  private clients = new Map<string, { client: McpClient; tools: string[] }>(); // server name -> entry

  constructor(private app: App) {}

  async connectAll(): Promise<void> {
    const servers = this.app.config.mcp?.servers || {};
    for (const [name, def] of Object.entries(servers)) {
      if (def?.enabled === false) continue;
      try {
        await this.connect(name);
      } catch (err) {
        this.app.log.warn(`[mcp:${name}] failed to connect: ${(err as Error)?.message ?? err}`);
      }
    }
  }

  async connect(name: string): Promise<{ name: string; tools: string[] }> {
    if (this.clients.has(name)) {
      const existing = this.clients.get(name)!;
      return { name, tools: existing.tools };
    }
    const def = this.app.config.mcp?.servers?.[name];
    if (!def) throw new Error(`unknown mcp server: ${name}`);
    const client = new McpClient({
      name,
      command: def.command,
      args: def.args || [],
      env: def.env || {},
      cwd: def.cwd,
      requestTimeoutMs: Number(this.app.config.mcp?.requestTimeoutMs) || REQUEST_TIMEOUT_MS,
      log: this.app.log,
    });
    await client.connect();
    const tools = await client.listTools();
    const registered: string[] = [];
    for (const tool of tools) {
      const full = mcpToolName(name, tool.name);
      this.app.registry.define(full, {
        description: `[MCP:${name}] ${tool.description || tool.name}`,
        parameters: tool.inputSchema || { type: "object", properties: {} },
        run: (args) => client.callTool(tool.name, args),
      });
      registered.push(full);
    }
    this.clients.set(name, { client, tools: registered });
    this.app.log.info(`[mcp:${name}] connected, ${registered.length} tools`);
    return { name, tools: registered };
  }

  disconnect(name: string): { disconnected: boolean; removedTools?: number } {
    const entry = this.clients.get(name);
    if (!entry) return { disconnected: false };
    entry.client.close();
    for (const full of entry.tools) this.app.registry.remove(full);
    this.clients.delete(name);
    this.app.log.info(`[mcp:${name}] disconnected, tools removed`);
    return { disconnected: true, removedTools: entry.tools.length };
  }

  // Called from app.onConfigChange when an MCP server entry changes.
  async handleConfigChange(path: string): Promise<void> {
    const m = /^mcp\.servers\.([a-zA-Z0-9_-]+)/.exec(path || "");
    if (!m) return;
    const name = m[1];
    const def = this.app.config.mcp?.servers?.[name];
    this.disconnect(name);
    if (def && def.enabled !== false) {
      try {
        await this.connect(name);
      } catch (err) {
        this.app.log.warn(`[mcp:${name}] reconnect failed: ${(err as Error)?.message ?? err}`);
      }
    }
  }

  status(): { name: string; enabled: boolean; connected: boolean; tools: string[] }[] {
    const servers = this.app.config.mcp?.servers || {};
    return Object.entries(servers).map(([name, def]) => ({
      name,
      enabled: def?.enabled !== false,
      connected: this.clients.has(name),
      tools: this.clients.get(name)?.tools ?? [],
    }));
  }

  closeAll(): void {
    for (const name of [...this.clients.keys()]) this.disconnect(name);
  }

  // Called from app.onConfigChange when mcp.requestTimeoutMs changes.
  async reconnectAll(): Promise<void> {
    for (const name of [...this.clients.keys()]) this.disconnect(name);
    await this.connectAll();
  }
}
