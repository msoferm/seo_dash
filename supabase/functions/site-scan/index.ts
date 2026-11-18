/**
 * "סרוק את כל דפי האתר". POST { client_id } → { scan_id }.
 * Finds every published page (WordPress REST when connected, otherwise the sitemap), reads the
 * full text of each page from the live site (falling back to the WordPress content when the
 * site blocks direct reads), and stores it on `pages` (content_text, text_scanned_at, scan_error).
 * Progress + per-page issues are written to `site_scans`; runs in the background, UI polls.
 * Read-only towards the site — it never changes anything there.
 * Also records the page's elements (page_elements): downloadable files, H2/H3 headings, forms, videos,
 * internal links — so the analysis knows e.g. that a "download" file already exists.
 * rev: 2026-11-15a
 */
import { handleCors, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { requireTeamMember, serviceClient } from "../_shared/supabase.ts";
import { DOMParser } from "https://deno.land/x/deno_dom@v0.1.46/deno-dom-wasm.ts";

// deno-lint-ignore no-explicit-any
declare const EdgeRuntime: any;

const UA = "Mozilla/5.0 (compatible; SEO-Dashboard/1.0; +site-scan)";
const MAX_PAGES = 400;
const TEXT_CAP = 20000;

function normalizeSite(u: string): string { let s = (u || "").trim().replace(/\/+$/, ""); if (!/^https?:\/\//i.test(s)) s = "https://" + s; return s; }
function stripTags(html: string): string { return (html || "").replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim(); }
const words = (t: string) => t.split(/\s+/).filter(Boolean).length;

async function fetchWithTimeout(url: string, ms = 20000, headers: Record<string, string> = {}): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { headers: { "User-Agent": UA, ...headers }, redirect: "follow", signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}

type Cand = { url: string; title?: string; wpHtml?: string };

async function fromWordPress(cw: any): Promise<Cand[]> {
  const site = normalizeSite(cw.site_url);
  const auth = "Basic " + btoa(`${cw.username}:${cw.app_password}`);
  const out: Cand[] = [];
  for (const type of ["pages", "posts"]) {
    for (let page = 1; page <= 10; page++) {
      const r = await fetchWithTimeout(`${site}/wp-json/wp/v2/${type}?per_page=100&page=${page}&status=publish&context=edit&_fields=link,title,content`, 30000, { Authorization: auth });
      if (!r.ok) break;
      const arr = await r.json();
      if (!Array.isArray(arr) || !arr.length) break;
      for (const p of arr) out.push({ url: p.link, title: stripTags(p.title?.raw || ""), wpHtml: p.content?.raw || "" });
      if (arr.length < 100) break;
    }
  }
  return out;
}

async function fromSitemap(domain: string): Promise<Cand[]> {
  const base = normalizeSite(domain);
  const seen = new Set<string>(); const urls = new Set<string>();
  const queue = [`${base}/sitemap_index.xml`, `${base}/sitemap.xml`, `${base}/wp-sitemap.xml`];
  while (queue.length && seen.size < 40 && urls.size < MAX_PAGES) {
    const sm = queue.shift()!; if (seen.has(sm)) continue; seen.add(sm);
    try {
      const r = await fetchWithTimeout(sm, 15000);
      if (!r.ok) continue;
      const xml = await r.text();
      for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
        const u = m[1].replace(/&amp;/g, "&");
        if (/\.xml(\?|$)/i.test(u)) queue.push(u);
        else if (!/\.(jpg|jpeg|png|gif|webp|svg|pdf)(\?|$)/i.test(u)) urls.add(u);
      }
    } catch { /* try next sitemap */ }
  }
  if (!urls.size) urls.add(base + "/");
  return [...urls].map((url) => ({ url }));
}

/** Live read of a page: title, meta, H1 and the main readable text (menus/footers removed). */
type Elements = { files: { name: string; url: string }[]; headings: string[]; forms: number; videos: number; internal_links: number };
const FILE_RE = /\.(pdf|xlsx?|docx?|pptx?|zip|csv|dwg)(\?|#|$)/i;
/** Files, headings, forms, videos and internal links of a parsed document (call before stripping forms etc.). */
// deno-lint-ignore no-explicit-any
function elementsOf(doc: any, pageUrl: string): Elements {
  let host = ""; try { host = new URL(pageUrl).host.replace(/^www\./, ""); } catch { /* */ }
  const files = new Map<string, string>(); let internal = 0;
  for (const a of doc.querySelectorAll("a[href]")) {
    const href = (a.getAttribute("href") || "").trim();
    let abs = ""; try { abs = new URL(href, pageUrl).toString(); } catch { continue; }
    if (FILE_RE.test(abs)) {
      let name = (a.textContent || "").replace(/\s+/g, " ").trim();
      if (!name || name.length < 3) { try { name = decodeURIComponent(abs.split("/").pop() || ""); } catch { name = abs.split("/").pop() || ""; } }
      if (!files.has(abs)) files.set(abs, name.slice(0, 120));
    } else {
      try { const u = new URL(abs); if (u.host.replace(/^www\./, "") === host && u.pathname !== new URL(pageUrl).pathname) internal++; } catch { /* */ }
    }
  }
  const headings = [...doc.querySelectorAll("h2, h3")].map((h: any) => (h.tagName === "H3" ? "– " : "") + (h.textContent || "").replace(/\s+/g, " ").trim()).filter((t: string) => t.replace("– ", "").length > 1).slice(0, 40);
  const forms = doc.querySelectorAll("form").length;
  const videos = doc.querySelectorAll("video, iframe[src*='youtube'], iframe[src*='vimeo']").length;
  return { files: [...files].map(([url, name]) => ({ name, url })).slice(0, 30), headings, forms, videos, internal_links: internal };
}

async function readLive(url: string): Promise<{ title: string; meta: string; h1: string; text: string; noindex: boolean; finalUrl: string; elements: Elements } | { error: string }> {
  let r: Response;
  try { r = await fetchWithTimeout(url); } catch (e) { return { error: (e as Error).name === "AbortError" ? "תם הזמן (20 שניות)" : `שגיאת רשת: ${(e as Error).message.slice(0, 80)}` }; }
  if (!r.ok) return { error: `האתר החזיר שגיאה ${r.status}` };
  const html = await r.text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (!doc) return { error: "לא ניתן לפענח את ה-HTML" };
  const title = doc.querySelector("title")?.textContent?.trim() || "";
  const meta = doc.querySelector('meta[name="description"]')?.getAttribute("content")?.trim() || "";
  const robots = doc.querySelector('meta[name="robots"]')?.getAttribute("content") || "";
  const h1 = doc.querySelector("h1")?.textContent?.replace(/\s+/g, " ").trim() || "";
  // Elements of the content area only (no menu/footer links)
  const elements = (() => {
    const area = doc.querySelector("main") || doc.querySelector("article") || doc.querySelector(".entry-content") || doc.querySelector(".elementor") || doc.body;
    const e = elementsOf(area, r.url || url);
    e.forms = Math.max(0, e.forms - (doc.querySelectorAll("header form, footer form, nav form, aside form").length || 0));
    return e;
  })();
  doc.querySelectorAll("script, style, noscript, svg, iframe, header, footer, nav, aside, form").forEach((el) => el.remove());
  const main = doc.querySelector("main") || doc.querySelector("article") || doc.querySelector(".entry-content") || doc.querySelector(".elementor") || doc.body;
  const text = (main?.textContent || "").replace(/\s+/g, " ").trim();
  return { title, meta, h1, text, noindex: /noindex/i.test(robots), finalUrl: r.url || url, elements };
}

async function scan(sb: any, clientId: number, scanId: number) {
  const { data: client } = await sb.from("clients").select("domain").eq("id", clientId).maybeSingle();
  const { data: cw } = await sb.from("client_wordpress").select("*").eq("client_id", clientId).maybeSingle();
  let cands: Cand[] = [];
  let method = "sitemap";
  if (cw) { try { cands = await fromWordPress(cw); method = "wordpress"; } catch { /* fall back to the sitemap */ } }
  if (!cands.length) { cands = await fromSitemap(client?.domain || ""); method = "sitemap"; }
  // Dedupe and cap.
  const byUrl = new Map<string, Cand>();
  for (const c of cands) { const k = c.url.replace(/\/+$/, "").toLowerCase(); if (!byUrl.has(k)) byUrl.set(k, c); }
  const list = [...byUrl.values()].slice(0, MAX_PAGES);
  await sb.from("site_scans").update({ method, pages_total: list.length }).eq("id", scanId);

  const results: any[] = [];
  let ok = 0, failed = 0, idx = 0;
  const now = new Date().toISOString();
  const worker = async () => {
    while (idx < list.length) {
      const c = list[idx++];
      const live = await readLive(c.url);
      let title = c.title || "", meta = "", h1 = "", text = "", issue: string | null = null;
      let elements: Elements | null = null;
      if ("error" in live) {
        issue = live.error;
      } else {
        title = live.title || title; meta = live.meta; h1 = live.h1; text = live.text; elements = live.elements;
        if (live.noindex) issue = "העמוד מסומן noindex (גוגל לא אמור לאנדקס אותו)";
        else if (live.finalUrl.replace(/\/+$/, "") !== c.url.replace(/\/+$/, "")) issue = `מפנה לכתובת אחרת: ${decodeURIComponent(live.finalUrl).slice(0, 120)}`;
      }
      // Live text missing/too short (blocked or JS-rendered) → use the WordPress content if we have it.
      if (words(text) < 30 && c.wpHtml && words(stripTags(c.wpHtml)) >= 30) {
        text = stripTags(c.wpHtml);
        try { const d = new DOMParser().parseFromString(`<body>${c.wpHtml}</body>`, "text/html"); if (d) { const w = elementsOf(d.body, c.url); if (!elements || (!elements.files.length && !elements.headings.length)) elements = w; } } catch { /* keep live elements */ }
        issue = issue ? `${issue} · נלקח התוכן מ-WordPress` : "קריאה ישירה החזירה מעט טקסט · נלקח התוכן מ-WordPress";
      }
      const good = words(text) >= 30;
      if (!good && !issue) issue = "כמעט אין טקסט בעמוד";
      if (good) ok++; else failed++;
      await sb.from("pages").upsert({
        client_id: clientId, url: c.url, title: title.slice(0, 500) || null, meta_description: meta.slice(0, 500) || null, h1: h1.slice(0, 300) || null,
        word_count: words(text), content_text: text.slice(0, TEXT_CAP) || null, text_scanned_at: now, scan_error: issue, page_elements: elements, last_crawled: now, last_full_crawl: now,
      }, { onConflict: "client_id,url" });
      results.push({ url: c.url, title, words: words(text), ok: good, issue });
      if (results.length % 5 === 0) await sb.from("site_scans").update({ pages_ok: ok, pages_failed: failed, pages: results }).eq("id", scanId);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker(), worker()]);
  // Compare with the previous completed scan: which pages are new / no longer listed.
  const { data: prev } = await sb.from("site_scans").select("pages").eq("client_id", clientId).eq("status", "done").neq("id", scanId).order("started_at", { ascending: false }).limit(1).maybeSingle();
  let newPages: any[] | null = null, removedPages: any[] | null = null;
  if (prev?.pages?.length) {
    const key = (u: string) => String(u || "").replace(/\/+$/, "").toLowerCase();
    const before = new Set((prev.pages as any[]).map((p) => key(p.url)));
    const now2 = new Set(results.map((p) => key(p.url)));
    newPages = results.filter((p) => !before.has(key(p.url))).map((p) => ({ url: p.url, title: p.title }));
    removedPages = (prev.pages as any[]).filter((p) => !now2.has(key(p.url))).map((p) => ({ url: p.url, title: p.title }));
  }
  await sb.from("site_scans").update({ status: "done", finished_at: new Date().toISOString(), pages_ok: ok, pages_failed: failed, pages: results, new_pages: newPages, removed_pages: removedPages }).eq("id", scanId);
}

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  try {
    await requireTeamMember(req);
    const { client_id, urls } = await req.json();
    if (!client_id) return errorResponse("חסר client_id", 400);
    const sb = serviceClient();
    // "סרוק עמודי שירות ראשיים": read just these pages now (no full-scan record, so the scan history and its
    // new/removed comparison are untouched). A page that can't be read keeps the text it already has.
    if (Array.isArray(urls) && urls.length) {
      const { data: client } = await sb.from("clients").select("domain").eq("id", client_id).maybeSingle();
      const host = (() => { try { return new URL(normalizeSite(String(client?.domain || "").replace(/^sc-domain:/, ""))).host.replace(/^www\./, "").toLowerCase(); } catch { return ""; } })();
      const key = (u: string) => { let p = String(u || ""); try { p = decodeURIComponent(p); } catch { /* keep */ } return p.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/+$/, "").toLowerCase(); };
      const { data: existing } = await sb.from("pages").select("url").eq("client_id", client_id);
      const stored = new Map<string, string>(((existing || []) as any[]).map((p) => [key(p.url), p.url]));
      const list = [...new Set((urls as unknown[]).map((u) => String(u || "").trim()).filter(Boolean))].slice(0, 30);
      const now = new Date().toISOString();
      const results: any[] = new Array(list.length);
      let idx = 0;
      const worker = async () => {
        while (idx < list.length) {
          const i = idx++; const raw = list[i];
          let u: URL;
          try { u = new URL(raw); } catch { results[i] = { url: raw, ok: false, issue: "כתובת לא תקינה" }; continue; }
          if (host && u.host.replace(/^www\./, "").toLowerCase() !== host) { results[i] = { url: raw, ok: false, issue: `הכתובת אינה באתר של הלקוח (${host})` }; continue; }
          const live = await readLive(u.toString());
          if ("error" in live) { results[i] = { url: raw, ok: false, issue: live.error }; continue; }
          const n = words(live.text);
          if (n < 30) { results[i] = { url: raw, ok: false, words: n, issue: "כמעט אין טקסט בעמוד (ייתכן שהתוכן נטען ב-JavaScript). הטקסט השמור לא שונה." }; continue; }
          const issue = live.noindex ? "העמוד מסומן noindex (גוגל לא אמור לאנדקס אותו)"
            : live.finalUrl.replace(/\/+$/, "") !== u.toString().replace(/\/+$/, "") ? `מפנה לכתובת אחרת: ${decodeURIComponent(live.finalUrl).slice(0, 120)}` : null;
          const { error } = await sb.from("pages").upsert({
            client_id, url: stored.get(key(raw)) || u.toString(), title: live.title.slice(0, 500) || null, meta_description: live.meta.slice(0, 500) || null, h1: live.h1.slice(0, 300) || null,
            word_count: n, content_text: live.text.slice(0, TEXT_CAP), text_scanned_at: now, scan_error: issue, page_elements: live.elements, last_crawled: now, last_full_crawl: now,
          }, { onConflict: "client_id,url" });
          results[i] = error ? { url: raw, ok: false, issue: `השמירה נכשלה: ${error.message}` } : { url: raw, ok: true, words: n, title: live.h1 || live.title, issue };
        }
      };
      await Promise.all([worker(), worker(), worker(), worker(), worker()]);
      return jsonResponse({ pages: results });
    }
    const { data: row, error } = await sb.from("site_scans").insert({ client_id, status: "running" }).select("id").single();
    if (error) throw error;
    const work = scan(sb, client_id, row.id).catch(async (e) => {
      console.error("scan failed:", (e as Error).message);
      await sb.from("site_scans").update({ status: "failed", finished_at: new Date().toISOString(), error: (e as Error).message.slice(0, 300) }).eq("id", row.id);
    });
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(work);
    else await work;
    return jsonResponse({ scan_id: row.id });
  } catch (e) {
    return errorResponse(`שגיאה בסריקה: ${(e as Error).message}`, 500);
  }
});
