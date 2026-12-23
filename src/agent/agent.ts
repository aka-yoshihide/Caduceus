// Agent loop: model call -> tool calls -> tool results -> repeat until a
// final text answer. Provider pool handles retries/rotation under the hood,
// so this loop only ever sees a successful response or never returns.
import { buildSystemPrompt } from "./prompt.js";
import { toolResultToText } from "../tools/registry.js";
import type { App } from "../types.js";
import type { ChatMessage, ToolCall } from "../providers/openai-compat.js";

const MAX_TOOL_RESULT_CHARS = 8000;

export interface AgentRunOptions {
  text: string;
  history?: ChatMessage[];
  guild?: { id: string; name: string } | null;
  channel?: { id?: string; name?: string } | null;
  profileName?: string | null;
  maxSteps?: number;
}

export class Agent {
  constructor(private app: App) {}

  async run(opts: AgentRunOptions): Promise<{ text: string; steps: number; provider: string | null; toolTrace: { name: string; ok: boolean; error?: string }[] }> {
    const { text, history = [], guild = null, channel = null, profileName = null } = opts;
    const app = this.app;
    const steps = Number(opts.maxSteps || app.config.autonomy?.maxStepsPerMessage || 12);
    const system = buildSystemPrompt({ app, guild, channel, profileName });
    const messages: ChatMessage[] = [
      { role: "system", content: system },
      ...history,
      { role: "user", content: String(text ?? "") },
    ];
    const toolTrace: { name: string; ok: boolean; error?: string }[] = [];

    for (let step = 1; step <= steps; step++) {
      let out;
      try {
        out = await app.pool.chat(messages, { tools: app.registry.specs() });
      } catch (err) {
        // Pool policies are infinite; reaching here is a config-level throw
        // (e.g. unknown provider). Surface it as text instead of crashing.
        app.log.error(`agent model call failed: ${(err as Error)?.message ?? err}`);
        return { text: `Model call failed: ${(err as Error)?.message ?? err}`, steps: step, provider: null, toolTrace };
      }

      const message = out.message || {};
      const calls: ToolCall[] = Array.isArray(message.tool_calls) ? message.tool_calls : [];

      if (!calls.length) {
        const finalText = typeof message.content === "string" ? message.content : "";
        return { text: finalText.trim(), steps: step, provider: out.provider, toolTrace };
      }

      messages.push({
        role: "assistant",
        content: message.content ?? "",
        tool_calls: calls,
      });

      for (const call of calls) {
        const name = call.function?.name || "";
        let args: Record<string, unknown> = {};
        let argError: string | null = null;
        try {
          args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
        } catch (err) {
          argError = `invalid JSON arguments: ${(err as Error).message}`;
        }
        let envelope;
        if (argError) {
          envelope = { ok: false, error: argError };
        } else {
          envelope = await app.registry.call(name, args, { source: "agent", profile: profileName || null });
        }
        toolTrace.push({ name, ok: envelope.ok, error: envelope.ok ? undefined : envelope.error });
        const resultText = toolResultToText(envelope);
        messages.push({
          role: "tool",
          tool_call_id: call.id || `call_${step}_${toolTrace.length}`,
          content:
            resultText.length > MAX_TOOL_RESULT_CHARS
              ? resultText.slice(0, MAX_TOOL_RESULT_CHARS) + "...(truncated)"
              : resultText,
        });
      }
    }

    return {
      text: "I hit the step limit working on this. Ask me to continue, or raise autonomy.maxStepsPerMessage.",
      steps,
      provider: null,
      toolTrace,
    };
  }
}

// Convert recent Discord channel messages into chat history for the model.
// Bot messages become assistant turns; everyone else becomes user turns
// prefixed with their name so the model can tell speakers apart.
export async function historyFromChannel(
  channel: { messages: { fetch: (opts: Record<string, unknown>) => Promise<Map<string, { createdTimestamp: number; author?: { id: string; username?: string; bot?: boolean }; content: string }>> } } | null,
  limit = 24,
  botUserId: string | null = null,
  beforeId: string | null = null,
): Promise<ChatMessage[]> {
  if (!channel?.messages?.fetch) return [];
  let fetched;
  try {
    const opts: Record<string, unknown> = { limit: Math.min(100, Math.max(1, limit)) };
    if (beforeId) opts.before = beforeId;
    fetched = await channel.messages.fetch(opts);
  } catch {
    return [];
  }
  const ordered = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const history: ChatMessage[] = [];
  for (const m of ordered) {
    if (m.author?.id === botUserId) {
      if (m.content) history.push({ role: "assistant", content: m.content });
    } else if (m.content) {
      history.push({ role: "user", content: `${m.author?.username ?? "user"}: ${m.content}` });
    }
  }
  return history;
}
