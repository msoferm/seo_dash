/**
 * Deterministic forum fetching + HTML parsing.
 * Many forums (prog.co.il, tapuz, fxp...) sit behind Cloudflare and return 403 to bot
 * user-agents — which is exactly what Anthropic's web_fetch hits. So we fetch the pages
 * ourselves with a real browser User-Agent and extract what we need in code, then hand the
 * clean text to Claude for relevance + reply drafting (no web tools needed).
 *
 * Recognised forum software: XenForo (prog, tapuz), vBulletin (jeepolog), phpBB, Discourse,
 * inn.co.il (/forum/fN, /forum/tN), kipa (/community/N/). Anything else falls back to generic patterns.
 */

export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

/** Fetch a page as text. Honours the page's own charset (old vBulletin boards are windows-1255) and never hangs. */
export async function fetchHtml(url: string, timeoutMs = 15000): Promise<{ status: number; html: string; finalUrl: string }> {
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": BROWSER_UA, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "he-IL,he;q=0.9,en;q=0.8" },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return { status: r.status, html: "", finalUrl: r.url || url };
    const buf = new Uint8Array(await r.arrayBuffer());
    let charset = ((r.headers.get("content-type") || "").match(/charset=["']?([\w-]+)/i)?.[1] || "").toLowerCase();
    if (!charset) {
      const head = new TextDecoder("latin1").decode(buf.slice(0, 3000));
      charset = (head.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1] || "utf-8").toLowerCase();
    }
    let html: string;
    try { html = new TextDecoder(charset).decode(buf); } catch { html = new TextDecoder("utf-8").decode(buf); }
    return { status: r.status, html, finalUrl: r.url || url };
  } catch (_e) {
    return { status: 0, html: "", finalUrl: url };
  }
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&#x27;/gi, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCharCode(+n); } catch { return _; } });
}

export function htmlToText(html: string): string {
  return decodeEntities(
    html.replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ").trim();
}

/** Follow rel="next" (software-agnostic pagination). */
export function nextPageUrl(html: string, baseUrl: string): string | null {
  const m = html.match(/<(?:link|a)\b[^>]*\brel=["']?next["']?[^>]*\bhref=["']([^"']+)["']/i) ||
            html.match(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']?next["']?/i);
  if (!m) return null;
  try {
    const u = new URL(decodeEntities(m[1]), baseUrl);
    u.hash = ""; u.searchParams.delete("s"); u.searchParams.delete("sid");   // session ids only — the page number stays
    return u.toString();
  } catch { return null; }
}

interface Link { url: string; title: string }

function anchors(html: string): { href: string; text: string }[] {
  const out: { href: string; text: string }[] = [];
  const re = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    // "last activity" stamps inside the link (<span class="date">היום</span>) are not part of the name
    const inner = m[2].replace(/<span[^>]*class=["'][^"']*\bdate\b[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, " ");
    out.push({ href: decodeEntities(m[1]), text: decodeEntities(inner.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() });
  }
  return out;
}

/** Session ids and "jump to post" params never belong in a stored link. */
const JUNK_PARAMS = ["s", "sid", "goto", "p", "page", "highlight", "order", "sort", "direction", "daysprune", "prefix_id"];
function cleanUrl(u: URL, keep: string[] = []): string {
  const c = new URL(u.toString());
  c.hash = "";
  for (const k of [...c.searchParams.keys()]) if (JUNK_PARAMS.includes(k) && !keep.includes(k)) c.searchParams.delete(k);
  return c.toString();
}
function pathOf(u: URL): string { try { return decodeURIComponent(u.pathname); } catch { return u.pathname; } }

/**
 * A thread/topic link → its canonical URL (the thread's first page), or null when the link isn't a thread.
 * The key identifies the thread whatever page/post of it the link pointed at.
 */
export function threadRef(href: string, baseUrl: string): { url: string; key: string } | null {
  let u: URL;
  try { u = new URL(href, baseUrl); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.host.replace(/^www\./, "").toLowerCase();
  const p = pathOf(u);
  let m: RegExpMatchArray | null;
  // XenForo: /threads/slug.123/ (+ /latest, /unread, /page-2, /post-99)
  if ((m = p.match(/^(.*\/threads\/(?:[^/]*\.)?(\d+))(?:\/.*)?$/))) {
    const c = new URL(u.toString()); c.search = ""; c.hash = "";
    c.pathname = u.pathname.replace(/(\/threads\/[^/]+)\/.*$/, "$1/");
    if (!c.pathname.endsWith("/")) c.pathname += "/";
    return { url: c.toString(), key: `${host}|t${m[2]}` };
  }
  // vBulletin / phpBB: showthread.php?t=123, viewtopic.php?t=123
  if (/\/(showthread|viewtopic)\.php/i.test(p)) {
    const t = u.searchParams.get("t");
    if (!t || !/^\d+$/.test(t)) return null;
    const c = new URL(u.toString()); c.hash = "";
    const f = u.searchParams.get("f");
    c.search = /viewtopic/i.test(p) && f ? `?f=${f}&t=${t}` : `?t=${t}`;
    return { url: c.toString(), key: `${host}|t${t}` };
  }
  // vBulletin friendly: /showthread.php/123-slug, /threads/123-slug
  if ((m = p.match(/\/(?:showthread\.php|threads)\/(\d+)-[^/]+\/?$/))) return { url: cleanUrl(u), key: `${host}|t${m[1]}` };
  // inn.co.il: /forum/t123
  if ((m = p.match(/^\/forum\/t(\d+)\/?$/))) { const c = new URL(u.toString()); c.search = ""; c.hash = ""; return { url: c.toString(), key: `${host}|t${m[1]}` }; }
  // kipa: /community/show/123
  if ((m = p.match(/^\/community\/show\/(\d+)\/?$/))) { const c = new URL(u.toString()); c.search = ""; c.hash = ""; return { url: c.toString(), key: `${host}|t${m[1]}` }; }
  // Discourse: /t/slug/123
  if ((m = p.match(/^\/t\/[^/]+\/(\d+)(?:\/\d+)?\/?$/))) { const c = new URL(u.toString()); c.search = ""; c.hash = ""; c.pathname = u.pathname.replace(/(\/t\/[^/]+\/\d+).*$/, "$1"); return { url: c.toString(), key: `${host}|t${m[1]}` }; }
  // Generic fallbacks
  if (/\/topic[\/=]|[?&]t=\d+|[?&]topic=\d+/i.test(u.pathname + u.search)) {
    if (/\/page-\d+\/?$/.test(p) || /[?&]page=\d+/.test(u.search)) return null;
    const c = cleanUrl(u);
    return { url: c, key: c.toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/\/+$/, "") };
  }
  return null;
}

/** A sub-forum (board) link → canonical URL + key, or null. */
export function subforumRef(href: string, baseUrl: string): { url: string; key: string } | null {
  let u: URL;
  try { u = new URL(href, baseUrl); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.host.replace(/^www\./, "").toLowerCase();
  const p = pathOf(u);
  let m: RegExpMatchArray | null;
  // XenForo: /forums/slug.12/ or /forums/12/ — but not /forums/-/list, filters, or actions under a forum
  if ((m = p.match(/^(.*)\/forums\/(?:[^/]*\.)?(\d+)\/?$/))) {
    if (u.search) return null;
    const c = new URL(u.toString()); c.hash = "";
    if (!c.pathname.endsWith("/")) c.pathname += "/";
    return { url: c.toString(), key: `${host}|f${m[2]}` };
  }
  // vBulletin / phpBB: forumdisplay.php?f=12, viewforum.php?f=12
  if (/\/(forumdisplay|viewforum)\.php/i.test(p)) {
    const f = u.searchParams.get("f");
    if (!f || !/^\d+$/.test(f)) return null;
    if (u.searchParams.get("page") || u.searchParams.get("sort") || u.searchParams.get("order")) return null;
    const c = new URL(u.toString()); c.hash = ""; c.search = `?f=${f}`;
    return { url: c.toString(), key: `${host}|f${f}` };
  }
  if ((m = p.match(/\/forumdisplay\.php\/(\d+)-[^/]+\/?$/))) return { url: cleanUrl(u), key: `${host}|f${m[1]}` };
  // inn.co.il: /forum/f12
  if ((m = p.match(/^\/forum\/f(\d+)\/?$/))) { const c = new URL(u.toString()); c.search = ""; c.hash = ""; return { url: c.toString(), key: `${host}|f${m[1]}` }; }
  // kipa: /community/12/
  if ((m = p.match(/^\/community\/(\d+)\/?$/))) { const c = new URL(u.toString()); c.search = ""; c.hash = ""; if (!c.pathname.endsWith("/")) c.pathname += "/"; return { url: c.toString(), key: `${host}|f${m[1]}` }; }
  // Discourse: /c/slug/12
  if ((m = p.match(/^\/c\/(?:[^/]+\/)+(\d+)\/?$/))) { const c = new URL(u.toString()); c.search = ""; c.hash = ""; return { url: c.toString(), key: `${host}|f${m[1]}` }; }
  // Generic
  if (/\/forumim\/[^/]+\/?$|[?&]f=\d+$/i.test(p + u.search)) { const c = cleanUrl(u, []); return { url: c, key: c.toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/\/+$/, "") }; }
  return null;
}

/** The same key for a stored forum/thread URL (used to compare URLs that differ only in session ids, slashes…). */
export function forumUrlKey(url: string): string {
  const r = subforumRef(url, url) || threadRef(url, url);
  if (r) return r.key;
  return (url || "").toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/[/?#]+$/, "");
}

// Last-post timestamps that XenForo/others render as a link to the same thread.
const DATE_LIKE = /^(לפני|היום|אתמול|עודכן|\d{1,2}[\/.]\d{1,2}([\/.]\d{2,4})?|\d{1,2}:\d{2})/;

/** Thread/topic links on a forum listing page. Keeps the best (longest, non-date) title per thread. */
export function extractThreadLinks(html: string, baseUrl: string): Link[] {
  // XenForo marks the real list rows; using only them leaves out the "hot threads" side blocks.
  let scope = html;
  if (html.includes("structItem-title")) {
    const parts = html.match(/<div[^>]*class=["'][^"']*structItem-title[^"']*["'][\s\S]*?<\/div>/gi);
    if (parts && parts.length) scope = parts.join("\n");
  } else if (html.includes('class="threadtitle"')) {
    // vBulletin 4: <h3 class="threadtitle">…<a class="title" href="showthread.php?t=…">
    const parts = html.match(/<h3[^>]*class=["']threadtitle["'][\s\S]*?<\/h3>/gi);
    if (parts && parts.length) scope = parts.join("\n");
  }
  const best = new Map<string, { url: string; title: string }>();
  // inn.co.il: a listing page holds whole topics; the topic's title is a <span href="/forum/t123#…"> on its top message.
  if (html.includes("ForumMessageTitle")) {
    const re = /<span[^>]*class=["'][^"']*ForumMessageTitle[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/span>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) {
      const ref = threadRef(decodeEntities(m[1]), baseUrl);
      const title = decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
      if (ref && title.length >= 3 && !best.has(ref.key)) best.set(ref.key, { url: ref.url, title });   // first = the opening message
    }
    if (best.size) return [...best.values()].map((t) => ({ url: t.url, title: t.title.slice(0, 300) }));
  }
  for (const a of anchors(scope)) {
    const ref = threadRef(a.href, baseUrl);
    if (!ref) continue;
    if (a.text.length < 5) continue;                 // skip reply counts / page numbers
    if (/^\d+$/.test(a.text)) continue;
    const prev = best.get(ref.key);
    // Prefer a real title: non-date beats date; otherwise the longer text wins.
    const aIsDate = DATE_LIKE.test(a.text);
    if (!prev) { best.set(ref.key, { url: ref.url, title: a.text }); continue; }
    const prevIsDate = DATE_LIKE.test(prev.title);
    if ((prevIsDate && !aIsDate) || (prevIsDate === aIsDate && a.text.length > prev.title.length)) {
      best.set(ref.key, { url: ref.url, title: a.text });
    }
  }
  return [...best.values()].filter((t) => !DATE_LIKE.test(t.title)).map((t) => ({ url: t.url, title: t.title.slice(0, 300) }));
}

/** Sub-forum links on a forum index page (for auto-discovery). One entry per forum, with its name. */
export function extractSubforumLinks(html: string, baseUrl: string): Link[] {
  const best = new Map<string, Link>();
  const base = (() => { try { return new URL(baseUrl); } catch { return null; } })();
  const selfKey = subforumRef(baseUrl, baseUrl)?.key || null;
  for (const a of anchors(html)) {
    const ref = subforumRef(a.href, baseUrl);
    if (!ref) continue;
    if (base && new URL(ref.url).host.replace(/^www\./, "") !== base.host.replace(/^www\./, "")) continue;
    if (selfKey && ref.key === selfKey) continue;      // the page itself (breadcrumb / tabs)
    const text = a.text;
    if (text.length < 2 || /^\d+$/.test(text) || DATE_LIKE.test(text)) continue;
    const prev = best.get(ref.key);
    // Prefer the link that carries a readable slug, and the first real name.
    if (!prev) best.set(ref.key, { url: ref.url, title: text.slice(0, 200) });
    else if (prev.url.length < ref.url.length && /%|[֐-׿]|[a-z]-[a-z]/i.test(ref.url)) best.set(ref.key, { url: ref.url, title: prev.title });
  }
  return [...best.values()];
}

/** True for XenForo boards (their full forum list lives at /forums/-/list). */
export function isXenForo(html: string): boolean {
  return /data-xf-init|id=["']XF["']|XenForo/i.test(html.slice(0, 200000));
}

/** Best-effort extraction of the opening post (the question) from a thread page. */
export function extractFirstPost(html: string): string {
  // XenForo: .bbWrapper ; vBulletin: [id^=post_message] ; inn.co.il: .ForumMessageContent ; generic: first <article>
  const patterns = [
    /class=["'][^"']*bbWrapper[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
    /id=["']post_message_\d+["'][^>]*>([\s\S]*?)<\/(?:div|blockquote)>/i,
    /class=["'][^"']*message-body[^"']*["'][^>]*>([\s\S]*?)<\/article>/i,
    /class=["'][^"']*\bcooked\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
    /<article\b[^>]*>([\s\S]*?)<\/article>/i,
  ];
  // inn.co.il: the message body has nested blocks, so take everything up to the message's toolbar.
  const innStart = html.search(/class=["'][^"']*ForumMessageContent/);
  if (innStart >= 0) {
    const rest = html.slice(innStart, innStart + 30000);
    const end = rest.search(/class=["'][^"']*MessageToolbarOut/);
    const t = htmlToText("<div " + (end > 0 ? rest.slice(0, end) : rest.slice(0, 8000)))
      .replace(/^עבר עריכה על ידי .{1,40}? בתאריך .{1,40}?\d{1,2}:\d{2}\s*/, "").trim();
    if (t.length > 40) return t.slice(0, 2500);
  }
  for (const p of patterns) {
    const m = html.match(p);
    if (m) { const t = htmlToText(m[1]); if (t.length > 40) return t.slice(0, 2500); }
  }
  // Fallback: og:description + a slice of body text.
  const og = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i);
  const text = htmlToText(html);
  return ((og ? decodeEntities(og[1]) + " " : "") + text).replace(/\s+/g, " ").slice(0, 2500);
}
