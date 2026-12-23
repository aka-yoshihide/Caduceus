// One wire format covers every provider we ship a preset for: the OpenAI
// /chat/completions shape. Ollama, OpenRouter, Omniroute, OpenAI all speak it.
export class ProviderError extends Error {
  constructor(code, message, meta = {}) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
    this.status = meta.status ?? null;
    this.retryable = meta.retryable ?? false;
  }
}

export async function chatCompletion(provider, { messages, tools, temperature } = {}) {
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

  const body = { model: provider.model, messages };
  if (tools?.length) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  if (typeof (temperature ?? provider.temperature) === "number") {
    body.temperature = temperature ?? provider.temperature;
  }

  let res;
  try {
    res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${provider.apiKey || "none"}`,
        // OpenRouter asks for these; harmless everywhere else.
        "x-title": "Caduceus",
        "http-referer": "https://github.com/aka-yoshihide/Caduceus",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(provider.timeoutMs || 120000),
    });
  } catch (err) {
    // Network error or timeout: always worth retrying.
    throw new ProviderError("network", `${provider.name}: ${err?.message ?? "network error"}`, { retryable: true });
  }

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }

  if (!res.ok) {
    const detail =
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
    throw new ProviderError(code, `${provider.name}: ${detail}`, {
      status: res.status,
      retryable: res.status === 429 || res.status >= 500 || res.status === 408,
      retryAfter,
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

function parseRetryAfter(headers) {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return secs * 1000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}
