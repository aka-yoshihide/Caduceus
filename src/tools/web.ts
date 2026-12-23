// Web tools. Search goes through DuckDuckGo's HTML endpoint (no API key); url
// fetch strips markup and caps output. Both respect the web config switches.
import type { App } from "../types.js";
import type { ToolRegistry } from "./registry.js";

const UA = "Mozilla/5.0 (compatible; Caduceus/0.1; +https://github.com/aka-yoshihide/Caduceus)";

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  apos: "'",
  nbsp: " ",
  "#x27": "'",
  "#x2f": "/",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, code: string) => {
    const key = code.toLowerCase();
    if (ENTITIES[key] !== undefined) return ENTITIES[key];
    if (key.startsWith("#x")) return String.fromCodePoint(parseInt(key.slice(2), 16));
    if (key.startsWith("#")) return String.fromCodePoint(parseInt(key.slice(1), 10));
    return m;
  });
}

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function decodeHref(href: string): string {
  // DDG wraps links as //duckduckgo.com/l/?uddg=<encoded>. Unwrap.
  try {
    if (href.includes("uddg=")) {
      const u = new URL(href.startsWith("//") ? `https:${href}` : href);
      const real = u.searchParams.get("uddg");
      if (real) return decodeURIComponent(real);
    }
  } catch {
    /* fall through */
  }
  return href.startsWith("//") ? `https:${href}` : href;
}

export function parseDuckDuckGo(html: string, count: number): { title: string; url: string; snippet: string }[] {
  const results: { title: string; url: string; snippet: string }[] = [];
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const anchors: { href: string; title: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) anchors.push({ href: m[1], title: m[2] });
  const snippetRe = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippets: string[] = [];
  while ((m = snippetRe.exec(html)) !== null) snippets.push(htmlToText(m[1]));

  for (let i = 0; i < anchors.length && results.length < count; i++) {
    const title = htmlToText(anchors[i].title);
    const url = decodeHref(anchors[i].href);
    if (!title || !url) continue;
    results.push({ title, url, snippet: snippets[i] ?? "" });
  }
  return results;
}

async function ddgSearch(
  query: string,
  count: number,
  timeoutMs: number,
  userAgent: string,
  instanceUrl: string,
): Promise<{ results: { title: string; url: string; snippet: string }[]; note?: string }> {
  const base = String(instanceUrl || "https://html.duckduckgo.com/html/").replace(/\/+$/, "");
  const url = `${base}/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { "user-agent": userAgent, accept: "text/html" },
    signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 15000)),
  });
  if (!res.ok) throw new Error(`search HTTP ${res.status}`);
  const html = await res.text();
  const results = parseDuckDuckGo(html, count);
  if (!results.length) {
    // DDG sometimes serves an instant-answer or challenge page. Keep that
    // visible instead of returning an empty list with no explanation.
    const text = htmlToText(html).slice(0, 300);
    return { results: [], note: `no results parsed; page began: ${text}` };
  }
  return { results };
}

export function registerWebTools(registry: ToolRegistry, app: App): void {
  registry
    .define("web_search", {
      description: "Search the web and return the top results with title, url, and snippet.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query." },
          count: { type: "integer", minimum: 1, maximum: 10, default: 5 },
        },
        required: ["query"],
      },
      run: async (args) => {
        const cfg = app.config.web;
        if (!cfg?.enabled || !cfg?.search?.enabled) throw new Error("web search is disabled in settings");
        const maxResults = Math.max(1, Number(cfg.search.maxResults) || 10);
        const wanted = Math.min(maxResults, Math.max(1, Number(args["count"]) || Math.min(5, maxResults)));
        const userAgent = String(cfg.fetch?.userAgent || UA);
        const instanceUrl = String(cfg.search.instanceUrl || "https://html.duckduckgo.com/html/");
        return ddgSearch(String(args["query"]), wanted, Number(cfg.search.timeoutMs) || 15000, userAgent, instanceUrl);
      },
    })
    .define("fetch_url", {
      description: "Fetch a URL and return readable text (HTML is stripped). Good for docs, articles, APIs returning JSON.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Absolute http(s) URL." },
          maxChars: { type: "integer", minimum: 200, maximum: 50000, default: 8000 },
        },
        required: ["url"],
      },
      run: async (args) => {
        if (!app.config.web?.enabled) throw new Error("web tools are disabled in settings");
        let parsed: URL;
        try {
          parsed = new URL(String(args["url"]));
        } catch {
          throw new Error(`invalid url: ${args["url"]}`);
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("only http(s) urls are allowed");
        const res = await fetch(parsed, {
          headers: { "user-agent": String(app.config.web.fetch?.userAgent || UA), accept: "text/html,application/json,text/plain,*/*" },
          signal: AbortSignal.timeout(Math.max(1000, Number(app.config.web.fetch?.timeoutMs) || 20000)),
        });
        const type = res.headers.get("content-type") || "";
        const raw = await res.text();
        const maxChars = Math.max(200, Number(app.config.web.fetch?.maxChars) || 50000);
        const limit = Math.min(maxChars, Math.max(200, Number(args["maxChars"]) || Math.min(8000, maxChars)));
        const text = type.includes("html") ? htmlToText(raw) : raw;
        return {
          url: res.url,
          status: res.status,
          contentType: type,
          text: text.slice(0, limit),
          truncated: text.length > limit,
        };
      },
    });
}
