// Central tool registry. Every capability the model or a profile can call —
// Discord actions, web access, settings, profiles, schedules, MCP — lands here.
// Tool handlers return plain JSON-serializable values; errors become {ok:false}.
export class ToolRegistry {
  constructor() {
    this.tools = new Map();
  }

  define(name, { description, parameters, run }) {
    this.tools.set(name, {
      name,
      description,
      parameters: parameters || { type: "object", properties: {} },
      run,
    });
    return this;
  }

  remove(name) {
    return this.tools.delete(name);
  }

  removeWhere(predicate) {
    let n = 0;
    for (const name of [...this.tools.keys()]) {
      if (predicate(name)) {
        this.tools.delete(name);
        n++;
      }
    }
    return n;
  }

  has(name) {
    return this.tools.has(name);
  }

  names() {
    return [...this.tools.keys()];
  }

  // OpenAI function-tool schema list.
  specs() {
    return [...this.tools.values()].map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }

  describe() {
    return [...this.tools.values()].map((t) => ({ name: t.name, description: t.description }));
  }

  async call(name, args = {}, meta = {}) {
    const tool = this.tools.get(name);
    if (!tool) return { ok: false, error: `unknown tool: ${name}` };
    try {
      const result = await tool.run(args ?? {}, meta);
      return { ok: true, result };
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  }
}

// Compact stringification for feeding results back to the model.
export function toolResultToText(envelope) {
  if (envelope.ok) {
    return typeof envelope.result === "string" ? envelope.result : JSON.stringify(envelope.result);
  }
  return JSON.stringify({ error: envelope.error });
}
