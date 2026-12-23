// One wire format covers every provider we ship a preset for: the OpenAI
// /chat/completions shape. Ollama, OpenRouter, Omnirroute, OpenAI all speak it.
import type { ResolvedProvider } from "../config.js";

export class ProviderError extends Error {
  code: string;
  status: number | null;
  retryable: boolean;
  retryAfterMs: number | null;

  constructor(code: string, message: string, meta: { status?: number; retryable?: boolean; retryAfterMs?: number | null } = {}) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
    this.status = meta.status ?? null;
    this.retryable = meta.retryable ?? false;
    this.retryAfterMs = meta.retryAfterMs ?? null;
  }
}

export interface ToolCall {
  id?: string;
  type?: string;
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
}

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export async function chatCompletion(
  provider: ResolvedProvider,
  { messages, tools, temperature }: { messages: ChatMessage[]; tools?: ToolSpec[]; temperature?: number } = { messages: [] },
): Promise<{ message: ChatMessage; usage: unknown }> {
  if (!provider.baseUrl) {
    throw new ProviderError(
      "base_url_missing",
      `provider "${provider.name}" has no baseUrl. Set it with: caduceus provider set ${provider.name} --base-url <url>`,
      { retryable: false },
    );
  }
  if (!provider.model) {
    throw new ProviderError("model_missing", `provider "${provider.name}" has no model configured`, { retryable: false });
  }

  const body: Record<string, unknown> = { model: provider.model, messages };
  if (tools?.length) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  const temp = temperature ?? provider.temperature;
  if (typeof temp === "number") body.temperature = temp;
  if (typeof provider.maxTokens === "number") body.max_tokens = provider.maxTokens;
  if (typeof provider.topP === "number") body.top_p = provider.topP;
  if (typeof provider.topK === "number") body.top_k = provider.topK;
  if (typeof provider.presencePenalty === "number") body.presence_penalty = provider.presencePenalty;
  if (typeof provider.frequencyPenalty === "number") body.frequency_penalty = provider.frequencyPenalty;
  if (Array.isArray(provider.stop) && provider.stop.length) body.stop = provider.stop;
  if (typeof provider.seed === "number") body.seed = provider.seed;

  let res: Response;
  try {
    res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${provider.apiKey || "none"}`,
        // OpenRouter asks for these; harmless everywhere else.
        "x-title": "Caduceus",
        "http-referer": "https://github.com/aka-yoshihide/Caduceus",
        ...(provider.extraHeaders ?? {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(provider.timeoutMs || 120000),
    });
  } catch (err) {
    // Network error or timeout: always worth retrying.
    throw new ProviderError("network", `${provider.name}: ${(err as Error)?.message ?? "network error"}`, { retryable: true });
  }

  const text = await res.text();
  let data: Record<string, any> | null = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }

  if (!res.ok) {
    const detail: string =
      data?.error?.message || data?.message || data?.error || text.slice(0, 300) || `HTTP ${res.status}`;
    const retryAfter = parseRetryAfter(res.headers);
    const code =
      res.status === 429
        ? "rate_limited"
        : res.status === 401 || res.status === 403
          ? "unauthorized"
          : res.status === 404
            ? "not_found"
            : res.status >= 500
              ? "server_error"
              : "bad_request";
    throw new ProviderError(code, `${provider.name}: ${String(detail)}`, {
      status: res.status,
      retryable: res.status === 429 || res.status >= 500 || res.status === 408,
      retryAfterMs: retryAfter,
    });
  }

  const message = data?.choices?.[0]?.message;
  if (!message) {
    throw new ProviderError("bad_response", `${provider.name}: response had no choices[0].message`, { retryable: true });
  }
  // Some providers send tool_calls with arguments as an object instead of a
  // JSON string — normalize so downstream parsing is uniform.
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (call?.function && typeof call.function.arguments !== "string") {
        call.function.arguments = JSON.stringify(call.function.arguments ?? {});
      }
    }
  }
  return { message, usage: data?.usage ?? null };
}

function parseRetryAfter(headers: Headers): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return secs * 1000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}
