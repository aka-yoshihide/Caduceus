// Central tool registry. Every capability the model or a profile can call —
// Discord actions, web access, settings, profiles, schedules, MCP — lands here.
// Tool handlers return JSON-serializable values; errors become {ok:false}.

export type ToolRun = (args: Record<string, unknown>, meta: ToolMeta) => Promise<unknown> | unknown;

export interface ToolMeta {
  source?: "agent" | "profile" | "schedule";
  profile?: string | null;
}

export interface ToolDefinition {
  description: string;
  parameters: Record<string, unknown>;
  run: ToolRun;
}

export interface ToolEnvelope {
  ok: boolean;
  result?: unknown;
  error?: string;
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition & { name: string }>();

  define(name: string, def: ToolDefinition): this {
    this.tools.set(name, { name, ...def });
    return this;
  }

  remove(name: string): boolean {
    return this.tools.delete(name);
  }

  removeWhere(predicate: (name: string) => boolean): number {
    let n = 0;
    for (const name of [...this.tools.keys()]) {
      if (predicate(name)) {
        this.tools.delete(name);
        n++;
      }
    }
    return n;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  // OpenAI function-tool schema list.
  specs(): { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }[] {
    return [...this.tools.values()].map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }

  describe(): { name: string; description: string }[] {
    return [...this.tools.values()].map((t) => ({ name: t.name, description: t.description }));
  }

  async call(name: string, args: Record<string, unknown> = {}, meta: ToolMeta = {}): Promise<ToolEnvelope> {
    const tool = this.tools.get(name);
    if (!tool) return { ok: false, error: `unknown tool: ${name}` };
    try {
      const result = await tool.run(args ?? {}, meta);
      return { ok: true, result };
    } catch (err) {
      return { ok: false, error: (err as Error)?.message ?? String(err) };
    }
  }
}

// Compact stringification for feeding results back to the model.
export function toolResultToText(envelope: ToolEnvelope): string {
  if (envelope.ok) {
    return typeof envelope.result === "string" ? envelope.result : JSON.stringify(envelope.result);
  }
  return JSON.stringify({ error: envelope.error });
}
