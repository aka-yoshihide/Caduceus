// Minimal MCP stdio client. Servers are configured in config.mcp.servers:
//   { "name": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\data"], "env": {}, "enabled": true } }
// Every tool a server advertises is registered as mcp__<server>__<tool>.
// Transport: newline-delimited JSON-RPC 2.0 over stdin/stdout (MCP 2024-11-05).
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const PROTOCOL_VERSION = "2024-11-05";
const REQUEST_TIMEOUT_MS = 60000;

export function mcpToolName(server, tool) {
  const clean = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, "_");
  return `mcp__${clean(server)}__${clean(tool)}`.slice(0, 64);
}

export class McpClient {
  constructor({ name, command, args = [], env = {}, cwd, log }) {
    this.name = name;
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.log = log;
    this.nextId = 1;
    this.pending = new Map();
    this.child = null;
    this.closing = false;
  }

  resolveSpawn(command, args) {
    // On Windows, bare .cmd/.bat shims (npx, npm, …) cannot be spawned
    // directly; route them through cmd.exe. Direct .exe paths are spawned
    // without a shell so args containing spaces are never re-parsed.
    if (process.platform !== "win32") return { file: command, args, verbatim: false };
    const lower = String(command).toLowerCase();
    const needsShim =
      /\.(cmd|bat)$/.test(lower) || ["npx", "npm", "pnpm", "yarn", "bunx", "uvx"].includes(lower);
    if (!needsShim) return { file: command, args, verbatim: false };
    const quote = (s) => (/[\s"&|<>^]/.test(String(s)) ? `"${String(s).replace(/"/g, '\\"')}"` : String(s));
    const line = [command, ...args].map(quote).join(" ");
    return {
      file: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${line}"`],
      verbatim: true,
    };
  }

  async connect() {
    if (!this.command) throw new Error(`mcp server "${this.name}" has no command`);
    const sp = this.resolveSpawn(this.command, this.args);
    this.child = spawn(sp.file, sp.args, {
      cwd: this.cwd || undefined,
      env: { ...process.env, ...this.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: sp.verbatim,
      shell: false,
    });
    this.child.on("error", (err) => this.failAll(new Error(`spawn failed: ${err.message}`)));
    this.child.on("exit", (code) => {
      if (!this.closing) this.log?.warn(`[mcp:${this.name}] exited with code ${code}`);
      this.failAll(new Error(`mcp server exited (${code})`));
    });
    this.child.stderr.on("data", (d) => {
      const msg = d.toString().trim();
      if (msg) this.log?.debug(`[mcp:${this.name}] stderr: ${msg.slice(0, 300)}`);
    });

    const rl = createInterface({ input: this.child.stdout });
    rl.on("line", (line) => this.onLine(line));

    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "caduceus", version: "0.1.0" },
    });
    this.notify("notifications/initialized", {});
  }

  notify(method, params) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  send(obj) {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`mcp:${this.name} ${method} timed out`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, method });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      // Some servers print banners to stdout; ignore non-JSON lines.
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(`mcp:${this.name} ${entry.method}: ${msg.error.message ?? JSON.stringify(msg.error)}`));
      else entry.resolve(msg.result);
    }
  }

  failAll(err) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  async listTools() {
    const res = await this.request("tools/list", {});
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name, args) {
    const res = await this.request("tools/call", { name, arguments: args ?? {} });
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

  close() {
    this.closing = true;
    this.failAll(new Error("mcp client closed"));
    try {
      this.child?.stdin?.end();
      this.child?.kill();
    } catch {
      /* already gone */
    }
    this.child = null;
  }
}

export class McpManager {
  constructor({ app }) {
    this.app = app;
    this.clients = new Map(); // server name -> { client, tools: [names] }
  }

  async connectAll() {
    const servers = this.app.config.mcp?.servers || {};
    for (const [name, def] of Object.entries(servers)) {
      if (def?.enabled === false) continue;
      try {
        await this.connect(name);
      } catch (err) {
        this.app.log.warn(`[mcp:${name}] failed to connect: ${err?.message ?? err}`);
      }
    }
  }

  async connect(name) {
    if (this.clients.has(name)) return this.clients.get(name);
    const def = this.app.config.mcp?.servers?.[name];
    if (!def) throw new Error(`unknown mcp server: ${name}`);
    const client = new McpClient({
      name,
      command: def.command,
      args: def.args || [],
      env: def.env || {},
      cwd: def.cwd,
      log: this.app.log,
    });
    await client.connect();
    const tools = await client.listTools();
    const registered = [];
    for (const tool of tools) {
      const full = mcpToolName(name, tool.name);
      this.app.registry.define(full, {
        description: `[MCP:${name}] ${tool.description || tool.name}`,
        parameters: tool.inputSchema || { type: "object", properties: {} },
        run: async (args) => client.callTool(tool.name, args),
      });
      registered.push(full);
    }
    this.clients.set(name, { client, tools: registered });
    this.app.log.info(`[mcp:${name}] connected, ${registered.length} tools`);
    return { name, tools: registered };
  }

  disconnect(name) {
    const entry = this.clients.get(name);
    if (!entry) return { disconnected: false };
    entry.client.close();
    for (const full of entry.tools) this.app.registry.remove(full);
    this.clients.delete(name);
    this.app.log.info(`[mcp:${name}] disconnected, tools removed`);
    return { disconnected: true, removedTools: entry.tools.length };
  }

  // Called from app.onConfigChange when an MCP server entry changes.
  async handleConfigChange(path) {
    const m = /^mcp\.servers\.([a-zA-Z0-9_-]+)/.exec(path || "");
    if (!m) return;
    const name = m[1];
    const def = this.app.config.mcp?.servers?.[name];
    this.disconnect(name);
    if (def && def.enabled !== false) {
      try {
        await this.connect(name);
      } catch (err) {
        this.app.log.warn(`[mcp:${name}] reconnect failed: ${err?.message ?? err}`);
      }
    }
  }

  status() {
    const servers = this.app.config.mcp?.servers || {};
    return Object.entries(servers).map(([name, def]) => ({
      name,
      enabled: def?.enabled !== false,
      connected: this.clients.has(name),
      tools: this.clients.get(name)?.tools ?? [],
    }));
  }

  closeAll() {
    for (const name of [...this.clients.keys()]) this.disconnect(name);
  }
}
