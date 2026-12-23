// Web tools. Search goes through DuckDuckGo's HTML endpoint (no API key); url
// fetch strips markup and caps output. Both respect the web config switches.
const UA = "Mozilla/5.0 (compatible; Caduceus/0.1; +https://github.com/aka-yoshihide/Caduceus)";

const ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  apos: "'",
  nbsp: " ",
  "#x27": "'",
  "#x2F": "/",
};

function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, code) => {
    const key = code.toLowerCase();
    if (ENTITIES[key] !== undefined) return ENTITIES[key];
    if (key.startsWith("#x")) return String.fromCodePoint(parseInt(key.slice(2), 16));
    if (key.startsWith("#")) return String.fromCodePoint(parseInt(key.slice(1), 10));
    return m;
  });
}

export function htmlToText(html) {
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

function decodeHref(href) {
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

export function parseDuckDuckGo(html, count) {
  const results = [];
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  const anchors = [];
  while ((m = linkRe.exec(html)) !== null) anchors.push({ href: m[1], title: m[2] });
  const snippetRe = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippets = [];
  while ((m = snippetRe.exec(html)) !== null) snippets.push(htmlToText(m[1]));

  for (let i = 0; i < anchors.length && results.length < count; i++) {
    const title = htmlToText(anchors[i].title);
    const url = decodeHref(anchors[i].href);
    if (!title || !url) continue;
    results.push({ title, url, snippet: snippets[i] ?? "" });
  }
  return results;
}

async function ddgSearch(query, count) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { "user-agent": UA, accept: "text/html" },
    signal: AbortSignal.timeout(15000),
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

export function registerWebTools(registry, app) {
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
      run: async ({ query, count = 5 }) => {
        const cfg = app.config.web;
        if (!cfg?.enabled || !cfg?.search?.enabled) throw new Error("web search is disabled in settings");
        return ddgSearch(String(query), Math.min(10, Math.max(1, Number(count) || 5)));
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
      run: async ({ url, maxChars = 8000 }) => {
        if (!app.config.web?.enabled) throw new Error("web tools are disabled in settings");
        let parsed;
        try {
          parsed = new URL(String(url));
        } catch {
          throw new Error(`invalid url: ${url}`);
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("only http(s) urls are allowed");
        const res = await fetch(parsed, {
          headers: { "user-agent": UA, accept: "text/html,application/json,text/plain,*/*" },
          signal: AbortSignal.timeout(20000),
        });
        const type = res.headers.get("content-type") || "";
        const raw = await res.text();
        const limit = Math.min(50000, Math.max(200, Number(maxChars) || 8000));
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
