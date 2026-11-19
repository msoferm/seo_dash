/**
 * "איתור קישורים גלובאלי" — a shared bank of forums scanned once for ALL clients.
 *
 * POST { action: "discover", folder_id }  → finds the folder's sub-forums and saves the new ones
 * POST { action: "scan", pages }          → starts a manual scan of every active sub-forum in every active folder
 * POST { action: "resume" }               → continues a scan whose chain stopped in the middle
 * POST { action: "stop" }                 → stops the running scan
 * POST { action: "step", run_id }         → internal: scans ONE sub-forum, then calls itself for the next
 *
 * Each sub-forum is scanned in its own background invocation (chained by a self-call), so one slow forum never
 * blocks the others and every invocation stays inside the platform's time limit. The UI polls forum_scan_runs.
 *
 * Before every sub-forum the team's saved explanations/examples (forum_scan_notes) are reloaded and given to
 * Claude in BOTH stages: finding the relevant threads, and drafting the reply.
 * Nothing is posted anywhere — the team reviews each opportunity and posts by hand.
 * POST { action: "learn", url, username } | { action: "learn", question, reply }
 *                                         → turns one real reply of the team into an insight for the scanner. Nothing is
 *                                           saved: the text comes back for the team to edit and save as a scan note.
 * rev: 2026-11-19b (replies are based on the full text of the client's most relevant pages; "learn" takes the link that was placed)
 * rev: 2026-11-19a (action "learn")
 * rev: 2026-11-18a
 */
import { handleCors, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { requireTeamMember, serviceClient } from "../_shared/supabase.ts";
import { callClaude, DEFAULT_MODEL, textOf, extractJson } from "../_shared/anthropic.ts";
import { fetchHtml, htmlToText, nextPageUrl, extractThreadLinks, extractSubforumLinks, extractFirstPost, forumUrlKey, isXenForo } from "../_shared/forum_html.ts";

// deno-lint-ignore no-explicit-any
declare const EdgeRuntime: any;

const MAX_PAGES = 20;            // listing pages per sub-forum
const STALE_MS = 4 * 60000;      // a run with no heartbeat for this long is considered stopped
const MAX_PAIRS = 10;            // threads opened and drafted per sub-forum per scan
const MIN_SCORE = 55;
const STEP_BUDGET_MS = 130000;   // one sub-forum must end well inside the platform limit

function selfInvoke(body: unknown) {
  const url = `${Deno.env.get("SUPABASE_URL")}/functions/v1/forum-global`;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}`, "apikey": key, "x-internal": "1" },
    body: JSON.stringify(body),
  }).then((r) => r.text()).catch((e) => console.error("forum-global chain failed:", (e as Error).message));
}

const safeDecode = (u: string) => { try { return decodeURIComponent(u); } catch { return u; } };
const hostOf = (d: string) => (d || "").replace(/^sc-domain:/, "").replace(/^https?:\/\//i, "").replace(/^www\./, "").split("/")[0].toLowerCase();
function homepageOf(client: any): string {
  const d = (client.domain || "").replace(/^sc-domain:/, "").trim();
  if (!d) return "";
  return /^https?:\/\//i.test(d) ? d.replace(/\/+$/, "") : `https://${d.replace(/\/+$/, "")}`;
}
async function pool<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}
const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("timeout")), Math.max(1000, ms)))]);

interface ClientCtx { id: number; name: string; host: string; home: string; brief: string; full: string; prefs: string; pages: { url: string; label: string }[] }

/** Words of a Hebrew text for a rough topic match: short words dropped, a leading one-letter prefix (ה/ב/ל/מ/ו/ש/כ) ignored. */
function topicWords(t: string): Set<string> {
  const out = new Set<string>();
  for (const w of String(t || "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/)) {
    if (w.length < 3) continue;
    out.add(w);
    if (w.length >= 4 && /^[הבלמושכ]/.test(w)) out.add(w.slice(1));
    if (w.length >= 5 && /^[הבלמושכ]{2}/.test(w)) out.add(w.slice(2));
  }
  return out;
}
/** The client's pages whose title is closest to what the threads are about — the ones worth reading in full. */
function closestPages(pages: { url: string; label: string }[], text: string, max: number): string[] {
  const want = topicWords(text);
  return pages.map((p) => { let n = 0; for (const w of topicWords(p.label)) if (want.has(w)) n++; return { url: p.url, n }; })
    .filter((p) => p.n > 0).sort((a, b) => b.n - a.n).slice(0, max).map((p) => p.url);
}

/** Every client with what its site has content about — the "bank" the threads are matched against. */
async function loadClients(sb: any): Promise<ClientCtx[]> {
  const [cRes, pRes, zRes, tRes] = await Promise.all([
    sb.from("clients").select("id, name, domain, notes, forum_prefs").order("id"),
    sb.from("pages").select("client_id, url, title, h1, meta_description, content_excerpt, word_count").limit(5000),
    sb.from("zefo_keywords").select("client_id, keyword, local_searches").order("local_searches", { ascending: false, nullsFirst: false }).limit(3000),
    sb.from("keyword_targets").select("client_id, keyword").limit(3000),
  ]);
  if (cRes.error) throw new Error(`לא הצלחתי לקרוא את רשימת הלקוחות: ${cRes.error.message}`);
  const out: ClientCtx[] = [];
  for (const c of (cRes.data || []) as any[]) {
    const pages = ((pRes.data || []) as any[]).filter((p) => p.client_id === c.id && (p.h1 || p.title))
      .sort((a, b) => (b.word_count || 0) - (a.word_count || 0)).slice(0, 45);
    const kws = [...new Set([
      ...((tRes.data || []) as any[]).filter((k) => k.client_id === c.id).map((k) => k.keyword),
      ...((zRes.data || []) as any[]).filter((k) => k.client_id === c.id).map((k) => k.keyword),
    ].filter(Boolean))].slice(0, 25);
    const home = homepageOf(c);
    const head = `לקוח #${c.id} — ${c.name} (${hostOf(c.domain || "") || "—"})\nתחום/הערות: ${(c.notes || "לא צוין").toString().replace(/\s+/g, " ").slice(0, 400)}\n` +
      (kws.length ? `מילות מפתח: ${kws.join(", ")}\n` : "");
    const brief = head + (pages.length
      ? `נושאים שיש עליהם תוכן באתר: ${pages.map((p) => (p.h1 || p.title).toString().replace(/\s+/g, " ").slice(0, 70)).join(" | ")}`
      : "האתר עדיין לא נסרק — אין רשימת עמודים (התאם לפי התחום ומילות המפתח בלבד).");
    const full = head + (pages.length
      ? "עמודים באתר שאפשר לקשר אליהם (בחר את המתאים ביותר לכל שאלה, והשתמש בכתובת המדויקת):\n" + pages.map((p) => {
          const desc = (p.meta_description || p.content_excerpt || "").toString().replace(/\s+/g, " ").slice(0, 160);
          return `- ${safeDecode(p.url)}\n  כותרת: ${p.h1 || p.title}${desc ? `\n  תקציר: ${desc}` : ""}`;
        }).join("\n")
      : `האתר לא נסרק — קשר לעמוד הבית (${home || c.domain}). אל תמציא כתובות.`);
    out.push({ id: c.id, name: c.name, host: hostOf(c.domain || ""), home, brief, full, prefs: (c.forum_prefs || "").toString().trim(),
      pages: pages.map((p) => ({ url: p.url, label: `${p.h1 || ""} ${p.title || ""}` })) });
  }
  return out;
}

async function loadNotes(sb: any): Promise<{ text: string; latest: number }> {
  const { data, error } = await sb.from("forum_scan_notes").select("body, created_at").order("created_at", { ascending: true });
  if (error) throw new Error(`לא הצלחתי לטעון את ההגדרות שנשמרו: ${error.message}`);
  const rows = (data || []) as any[];
  const text = rows.length
    ? "=== הסברים, עקרונות ודוגמאות מהצוות — חובה להשתמש בהם, יחד עם הידע ושיקול הדעת שלך ===\n" +
      rows.map((r, i) => `${i + 1}. ${String(r.body).trim()}`).join("\n\n") + "\n=== סוף ההסברים והדוגמאות ==="
    : "";
  const latest = rows.reduce((m, r) => Math.max(m, new Date(r.created_at).getTime() || 0), 0);
  return { text, latest };
}

/** Scan one sub-forum for all clients. Returns how many opportunities were added. */
async function scanSub(sb: any, run: any, sub: any, folder: any): Promise<number> {
  const t0 = Date.now();
  const left = () => STEP_BUDGET_MS - (Date.now() - t0);
  const finish = async (found: number, threads: number, note: string) => {
    await sb.from("forum_subs").update({
      last_scanned_at: new Date().toISOString(), last_scan_found: found, last_scan_threads: threads, last_scan_note: note.slice(0, 500),
    }).eq("id", sub.id);
    return found;
  };

  // The saved explanations/examples are reloaded before every sub-forum.
  const [clients, notes] = await Promise.all([loadClients(sb), loadNotes(sb)]);
  if (!clients.length) return finish(0, 0, "אין לקוחות במערכת.");

  // ---- 1) thread titles from the first N listing pages (newest first) ----
  const maxPages = Math.max(1, Math.min(MAX_PAGES, run.pages_per_sub || 3));
  const threads: { url: string; title: string; key: string }[] = [];
  const seen = new Set<string>();
  let pageUrl: string | null = sub.url;
  let firstStatus = 0, pagesRead = 0;
  const visited = new Set<string>();
  for (let p = 0; p < maxPages && pageUrl && left() > 95000; p++) {
    if (visited.has(pageUrl)) break;
    visited.add(pageUrl);
    const { status, html, finalUrl } = await fetchHtml(pageUrl, 12000);
    if (p === 0) firstStatus = status;
    if (!html) break;
    pagesRead++;
    for (const t of extractThreadLinks(html, finalUrl)) {
      const key = forumUrlKey(t.url);
      if (seen.has(key)) continue;
      seen.add(key);
      threads.push({ ...t, key });
    }
    pageUrl = nextPageUrl(html, finalUrl);
  }
  if (!threads.length) {
    if (firstStatus === 403 || firstStatus === 401) return finish(0, 0, `האתר חוסם גישה אוטומטית (status ${firstStatus}).`);
    if (firstStatus === 0) return finish(0, 0, "לא ניתן להגיע לכתובת (שגיאת רשת, כתובת שגויה או שהאתר לא ענה בזמן).");
    return finish(0, 0, `לא זוהו דיונים בעמוד (status ${firstStatus}). ייתכן שהכתובת אינה עמוד רשימת דיונים, או שהאתר טוען את הרשימה בדרך שהסורק לא קורא.`);
  }

  // ---- 2) Claude finds, for ALL clients at once, the threads their existing content can help answer ----
  const clientIds = new Set(clients.map((c) => c.id));
  const selSystem = [{
    type: "text" as const,
    text:
      "אתה מומחה SEO ובניית קישורים שעובד בשביל סוכנות עם כמה לקוחות מתחומים שונים. " +
      "תקבל את רשימת הלקוחות (לכל אחד: התחום והנושאים שיש עליהם תוכן באתר שלו) ורשימת כותרות של דיונים מתת-פורום. " +
      "המטרה: לאתר דיונים שבהם תוכן שכבר קיים באתר של אחד הלקוחות יכול לתרום למענה מועיל באמת למי ששאל. " +
      "חפש גם התאמה ישירה וגם חיבור יצירתי אמיתי (שאלה מתחום סמוך שהתוכן של הלקוח עונה על חלק ממנה) — כל עוד התגובה תעזור לשואל ולא תיראה כפרסומת. " +
      "אל תבחר דיון רק בגלל מילה משותפת. אל תבחר הודעות מנהלה, חוקי פורום, אשכולות נעוצים כלליים או פרסום מסחרי. " +
      "אותו דיון יכול להתאים ליותר מלקוח אחד — החזר שורה לכל לקוח. " +
      `החזר אך ורק JSON: {"m":[{"i":<מספר הכותרת>,"c":<מספר הלקוח>,"s":<ציון התאמה 0-100>,"why":"<משפט קצר: איזה תוכן של הלקוח עוזר כאן>"}]} — עד 12 ההתאמות הטובות ביותר. אם אין התאמה אמיתית: {"m":[]}. התחל ישירות ב-{.` +
      (notes.text ? `\n\n${notes.text}` : "") +
      `\n\n=== הלקוחות ===\n${clients.map((c) => c.brief + (c.prefs ? `\nהנחיות הצוות ללקוח: ${c.prefs.slice(0, 300)}` : "")).join("\n\n")}`,
    cache_control: { type: "ephemeral" as const },
  }];
  const chunks: { url: string; title: string; key: string }[][] = [];
  for (let i = 0; i < threads.length; i += 120) chunks.push(threads.slice(i, i + 120));
  let selFailed = 0;
  const picked: { t: { url: string; title: string; key: string }; client: number; score: number; why: string }[] = [];
  await pool(chunks, 3, async (chunk) => {
    try {
      const resp = await withTimeout(callClaude({
        model: DEFAULT_MODEL, max_tokens: 2500, system: selSystem,
        messages: [{ role: "user", content: `תת-פורום: ${sub.name} (${folder.name})\n\nכותרות הדיונים:\n${chunk.map((t, i) => `${i}. ${t.title}`).join("\n")}` }],
      }), Math.min(45000, left() - 50000));
      const parsed = extractJson(textOf(resp));
      for (const m of (Array.isArray(parsed?.m) ? parsed.m : [])) {
        const i = parseInt(m.i), c = parseInt(m.c), s = Math.max(0, Math.min(100, parseInt(m.s) || 0));
        if (!(i >= 0 && i < chunk.length) || !clientIds.has(c) || s < MIN_SCORE) continue;
        picked.push({ t: chunk[i], client: c, score: s, why: String(m.why || "").slice(0, 300) });
      }
    } catch (_e) { selFailed++; }
  });
  if (selFailed === chunks.length) return finish(0, threads.length, `נקראו ${threads.length} דיונים אבל שלב האיתור נכשל (ה-AI לא ענה בזמן). נסה שוב.`);

  // Not again: what this client already has as an opportunity, and what was already read in depth and dropped.
  let pairs = picked.filter((p, i, a) => a.findIndex((x) => x.client === p.client && x.t.key === p.t.key) === i);
  // Only the best candidates are checked against what is already saved (keeps the lookup small).
  pairs = pairs.sort((x, y) => y.score - x.score).slice(0, 30);
  if (pairs.length) {
    const urls = [...new Set(pairs.map((p) => p.t.url))], keys = [...new Set(pairs.map((p) => p.t.key))];
    const [haveRes, chkRes] = await Promise.all([
      sb.from("forum_leads").select("client_id, thread_url").in("thread_url", urls),
      sb.from("forum_thread_checks").select("client_id, thread_key, checked_at").in("thread_key", keys),
    ]);
    const have = new Set(((haveRes.data || []) as any[]).map((r) => `${r.client_id}|${forumUrlKey(r.thread_url)}`));
    // A dropped thread is read again only after the team added a new explanation/example.
    const dropped = new Set(((chkRes.data || []) as any[]).filter((r) => new Date(r.checked_at).getTime() > notes.latest).map((r) => `${r.client_id}|${r.thread_key}`));
    pairs = pairs.filter((p) => !have.has(`${p.client}|${p.t.key}`) && !dropped.has(`${p.client}|${p.t.key}`));
  }
  pairs = pairs.sort((a, b) => b.score - a.score).slice(0, MAX_PAIRS);
  const base = `נקראו ${threads.length} דיונים ב-${pagesRead} עמודים` + (pagesRead < maxPages && pageUrl ? ` (מתוך ${maxPages} שביקשת — הפורום איטי מדי לקריאת כולם בסריקה אחת)` : "");
  if (!pairs.length) return finish(0, threads.length, `${base}, לא נמצאו הזדמנויות חדשות.`);

  // ---- 3) read the opening message of each picked thread ----
  const uniq = [...new Map(pairs.map((p) => [p.t.key, p.t])).values()];
  const question = new Map<string, string>();
  await pool(uniq, 4, async (t) => {
    const { html } = await fetchHtml(t.url, 12000);
    question.set(t.key, html ? extractFirstPost(html) : "");
  });

  // ---- 4) Claude drafts a helpful reply per (thread, client) and picks the page to link ----
  const byClient = new Map<number, typeof pairs>();
  for (const p of pairs) { if (!byClient.has(p.client)) byClient.set(p.client, []); byClient.get(p.client)!.push(p); }
  const jobs: { client: ClientCtx; items: typeof pairs }[] = [];
  for (const [cid, items] of byClient) {
    const client = clients.find((c) => c.id === cid)!;
    for (let i = 0; i < items.length; i += 5) jobs.push({ client, items: items.slice(i, i + 5) });
  }
  const rows: any[] = [], checks: any[] = [];
  let draftFailed = 0;
  await pool(jobs, 3, async (job) => {
    const system =
      "אתה מומחה SEO ותוכן. לכל דיון שסופק, כתוב תגובה אמיתית ומועילה שעונה על שאלת הגולש ונותנת ערך בפני עצמה, ומשלבת באופן טבעי קישור אחד לעמוד המתאים ביותר באתר של הלקוח. " +
      "התגובה צריכה להישמע אנושית, לא שיווקית ולא ספאם. אל תמציא עובדות על העסק ואל תמציא כתובות — השתמש רק בכתובות מהרשימה. " +
      "כשמצורף למטה 'הטקסט המלא של עמודים רלוונטיים' — בסס את התגובה על מה שכתוב בהם: תן לגולש חלק אמיתי מהתשובה מתוך הטקסט של העמוד שאליו אתה מקשר (עיקרון, נתון, שלב ראשון או דוגמה), במילים שלך ולא בהעתקה, והשאר את ההמשך והפירוט לעמוד עצמו — כך שלגולש יש סיבה אמיתית ללחוץ. אל תכתוב שהעמוד מכיל משהו שלא מופיע בטקסט שלו, ואל תוסיף מידע מקצועי שסותר אותו. " +
      'אם אחרי קריאת השאלה המלאה מתברר שהתוכן של הלקוח לא באמת עוזר — סמן "relevant":false ואל תכתוב תגובה. ' +
      'החזר אך ורק JSON: {"leads":[{"n":<מספר הדיון>,"relevant":true,"question":"תקציר השאלה","suggested_reply":"טקסט התגובה כולל הקישור","target_url":"<כתובת העמוד באתר הלקוח>","score":<0-100>}]}. ' +
      "כתוב בעברית (למעט כתובות). התחל ישירות ב-{." +
      (notes.text ? `\n\n${notes.text}` : "") +
      (job.client.prefs ? `\n\nהנחיות הצוות ללקוח הזה: ${job.client.prefs}` : "");
    const block = job.items.map((p, i) =>
      `--- דיון ${i} ---\nכותרת: ${p.t.title}\nלמה נבחר: ${p.why || "—"}\nתוכן השאלה: ${question.get(p.t.key) || "(לא נמשך תוכן — השתמש בכותרת)"}`).join("\n\n");
    // The full text of the client's pages closest to these threads (from the site scan), so the reply can give a
    // real part of the answer that the linked page continues. Without a scanned text the reply relies on titles only.
    let pageTexts = "";
    try {
      const near = closestPages(job.client.pages, job.items.map((p) => `${p.t.title} ${p.why} ${(question.get(p.t.key) || "").slice(0, 600)}`).join(" "), 4);
      if (near.length) {
        const { data: txt } = await sb.from("pages").select("url, content_text, text_scanned_at").eq("client_id", job.client.id).in("url", near);
        const withText = ((txt || []) as any[]).filter((p) => p.content_text);
        if (withText.length) {
          pageTexts = "\n\nהטקסט המלא של עמודים רלוונטיים באתר הלקוח (מסריקת האתר):\n" +
            withText.map((p) => `--- ${safeDecode(p.url)}${p.text_scanned_at ? ` (נסרק ב-${String(p.text_scanned_at).slice(0, 10)})` : ""} ---\n${String(p.content_text).replace(/\s+/g, " ").slice(0, 3500)}`).join("\n\n");
        }
      }
    } catch (_e) { /* the reply is still drafted from the page list */ }
    let list: any[] = [];
    try {
      const resp = await withTimeout(callClaude({
        model: DEFAULT_MODEL, max_tokens: 5000, system,
        messages: [{ role: "user", content: `${job.client.full}${pageTexts}\n\nתת-פורום: ${sub.name} (${folder.name})\n\nדיונים לטיפול:\n${block}` }],
      }), left() - 8000);
      const parsed = extractJson(textOf(resp));
      list = Array.isArray(parsed) ? parsed : (parsed?.leads || []);
    } catch (_e) { draftFailed += job.items.length; return; }
    const done = new Set<number>();
    for (const l of list) {
      const n = parseInt(l.n);
      if (!(n >= 0 && n < job.items.length) || done.has(n)) continue;
      done.add(n);
      const p = job.items[n];
      const reply = String(l.suggested_reply || "").trim();
      if (l.relevant === false || !reply) { checks.push({ client_id: job.client.id, thread_key: p.t.key, checked_at: new Date().toISOString() }); continue; }
      // The link must point at the client's own site.
      let target = String(l.target_url || "").trim();
      let targetHost = "";
      try { targetHost = new URL(target).host.replace(/^www\./, "").toLowerCase(); } catch { /* not a URL */ }
      if (!targetHost || (job.client.host && targetHost !== job.client.host && !targetHost.endsWith("." + job.client.host))) target = job.client.home;
      rows.push({
        client_id: job.client.id, forum_site_id: null, thread_url: p.t.url,
        thread_title: p.t.title.slice(0, 500),
        question: (String(l.question || "").trim() || question.get(p.t.key) || "").slice(0, 4000) || null,
        suggested_reply: reply.slice(0, 4000),
        target_url: target ? target.slice(0, 1000) : null,
        score: Math.max(0, Math.min(100, parseInt(l.score) || p.score)),
        status: "new",
        folder_id: folder.id, sub_id: sub.id, folder_name: folder.name, sub_name: sub.name, run_id: run.id,
        match_reason: p.why || null,
      });
    }
    // Picked but not answered by the model → treated as dropped.
    job.items.forEach((p, i) => { if (!done.has(i)) checks.push({ client_id: job.client.id, thread_key: p.t.key, checked_at: new Date().toISOString() }); });
  });

  let inserted = 0;
  if (rows.length) {
    const { data, error } = await sb.from("forum_leads").upsert(rows, { onConflict: "client_id,thread_url", ignoreDuplicates: true }).select("id");
    if (error) return finish(0, threads.length, `${base}, אבל השמירה נכשלה: ${error.message}`);
    inserted = (data || []).length;
  }
  if (checks.length) await sb.from("forum_thread_checks").upsert(checks, { onConflict: "client_id,thread_key" });
  const failNote = draftFailed ? ` (${draftFailed} דיונים לא נוסחו בזמן וייבדקו בסריקה הבאה)` : "";
  return finish(inserted, threads.length, inserted ? `${base}, נוספו ${inserted} הזדמנויות.${failNote}` : `${base}, לא נמצאו הזדמנויות חדשות.${failNote}`);
}

async function runStep(sb: any, runId: number) {
  const { data: subId, error } = await sb.rpc("forum_run_pop", { p_run: runId });
  if (error) { console.error("forum_run_pop:", error.message); return; }
  if (!subId) return;
  let found = 0;
  try {
    const { data: run } = await sb.from("forum_scan_runs").select("*").eq("id", runId).maybeSingle();
    const { data: sub } = await sb.from("forum_subs").select("*").eq("id", subId).maybeSingle();
    const { data: folder } = sub ? await sb.from("forum_folders").select("*").eq("id", sub.folder_id).maybeSingle() : { data: null };
    // Deleted or switched off after the scan started → skipped.
    if (run && sub && folder) found = await scanSub(sb, run, sub, folder);
  } catch (e) {
    console.error(`forum-global sub ${subId} failed:`, (e as Error).message);
    await sb.from("forum_subs").update({ last_scanned_at: new Date().toISOString(), last_scan_found: 0, last_scan_note: `שגיאה: ${(e as Error).message}`.slice(0, 500) }).eq("id", subId);
  }
  const { data: status } = await sb.rpc("forum_run_step_done", { p_run: runId, p_found: found });
  if (status === "running") await selfInvoke({ action: "step", run_id: runId });
}

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  try {
    const isInternal = req.headers.get("x-internal") === "1" &&
      (req.headers.get("Authorization") || "") === `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`;
    if (!isInternal) await requireTeamMember(req);
    const body = await req.json();
    const action = String(body.action || "");
    const sb = serviceClient();

    if (action === "step") {
      if (!isInternal) return errorResponse("פעולה פנימית", 403);
      const work = runStep(sb, Number(body.run_id));
      if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(work); else await work;
      return jsonResponse({ ok: true });
    }

    if (action === "learn") {
      const url = String(body.url || "").trim();
      const username = String(body.username || "").trim();
      let question = String(body.question || "").trim();
      let reply = String(body.reply || "").trim();
      let source = "";
      const placed = String(body.link || "").trim();
      if (placed && !/^https?:\/\//i.test(placed)) return errorResponse("הקישור לאתר הלקוח חייב להתחיל ב-http:// או https://", 400);
      if (url) {
        if (!/^https?:\/\//i.test(url)) return errorResponse("הקישור חייב להתחיל ב-http:// או https://", 400);
        if (!username) return errorResponse("חסר שם המשתמש שלך בפורום, כדי לזהות איזו הודעה היא שלך", 400);
        const page = await fetchHtml(url, 20000);
        if (!page.html) {
          return errorResponse(page.status === 403 || page.status === 401 || page.status === 429
            ? `הפורום חוסם גישה אוטומטית (status ${page.status}), ולכן אי אפשר לקרוא את ההודעה מהקישור. השתמש באפשרות "שאלה ותשובה" והדבק את הטקסטים בעצמך.`
            : `לא הצלחתי לקרוא את העמוד${page.status ? ` (status ${page.status})` : ""}. בדוק את הקישור, או השתמש באפשרות "שאלה ותשובה" והדבק את הטקסטים בעצמך.`, 502);
        }
        const text = htmlToText(page.html);
        const at = text.toLowerCase().indexOf(username.toLowerCase());
        if (at < 0) return errorResponse(`שם המשתמש "${username}" לא מופיע בעמוד הזה. בדוק שהשם כתוב בדיוק כמו בפורום ושהקישור מוביל לעמוד שבו ההודעה שלך (בדיון ארוך היא יכולה להיות בעמוד אחר).`, 400);
        // The opening post is at the top; the team's message is around the user name. Keep both inside the budget.
        const head = text.slice(0, 7000);
        const around = at > 7000 ? text.slice(Math.max(7000, at - 5000), at + 6000) : text.slice(7000, 16000);
        const firstPost = extractFirstPost(page.html);
        const ask =
          `זה טקסט של עמוד דיון בפורום. שם המשתמש של איש הצוות שלנו בפורום: "${username}".\n` +
          "מצא בעמוד את ההודעה (או ההודעות) ש\"" + username + "\" כתב, ואת השאלה או ההודעה שהוא ענה עליה (בדרך כלל ההודעה הפותחת של הדיון, אלא אם ברור שהוא ענה למישהו אחר). " +
          "העתק את שתיהן כלשונן, בלי חתימות, תאריכים, כפתורים ושאר טקסט של האתר. אם בתשובה יש קישור או הפניה לאתר — השאר אותם. אם אינך מוצא הודעה של המשתמש הזה החזר found=false.\n\n" +
          (firstPost ? `ההודעה הפותחת (כפי שחולצה אוטומטית, לעזרה):\n${firstPost.slice(0, 2000)}\n\n` : "") +
          `תחילת העמוד:\n${head}\n\n${around ? `המשך העמוד (האזור שבו מופיע שם המשתמש):\n${around}\n\n` : ""}` +
          'החזר JSON בלבד: {"found":true,"question":"<השאלה>","reply":"<התשובה של איש הצוות>"}';
        const r1 = await callClaude({ model: DEFAULT_MODEL, max_tokens: 3000, messages: [{ role: "user", content: ask }] });
        let j: any = null;
        try { j = extractJson(textOf(r1)); } catch { /* handled below */ }
        if (!j || j.found === false || !String(j.reply || "").trim()) return errorResponse(`לא הצלחתי לזהות בעמוד הודעה של "${username}". אפשר להשתמש באפשרות "שאלה ותשובה" ולהדביק את הטקסטים בעצמך.`, 422);
        question = String(j.question || "").trim(); reply = String(j.reply || "").trim(); source = url;
      }
      if (!question || !reply) return errorResponse("חסרה שאלת המשתמש או התשובה שלך", 400);
      // The client page the link points to, as the system knows it (title + text from the site scan).
      let placedInfo = "";
      if (placed) {
        const key = (u: string) => safeDecode(u).replace(/^https?:\/\/(www\.)?/i, "").replace(/[#?].*$/, "").replace(/\/+$/, "").toLowerCase();
        const host = key(placed).split("/")[0];
        const { data: pg } = await sb.from("pages").select("url, title, h1, content_text").ilike("url", `%${host}%`).limit(600);
        const hit = ((pg || []) as any[]).find((p) => key(p.url) === key(placed));
        placedInfo = `הקישור ששילבנו בתשובה: ${safeDecode(placed)}\n` +
          (hit ? `העמוד הזה באתר הלקוח: "${hit.h1 || hit.title || ""}"${hit.content_text ? `\nתחילת הטקסט שלו: ${String(hit.content_text).replace(/\s+/g, " ").slice(0, 1500)}` : ""}\n\n` : "(העמוד הזה לא נמצא בסריקת האתר שבמערכת.)\n\n");
      }
      const { data: cl } = await sb.from("clients").select("name, domain").order("name");
      const clientsLine = ((cl || []) as any[]).filter((c) => c.domain).map((c) => `${c.name} (${String(c.domain).replace(/^sc-domain:/, "")})`).join(", ");
      const ask2 =
        "אתה כותב הנחיה לסורק פורומים אוטומטי (מודל שפה) שמחפש בפורומים דיונים שבהם הצוות שלנו יכול לענות תשובה מועילה ולשלב בה קישור טבעי לאתר של לקוח. " +
        "לפניך דוגמה אמיתית: שאלה של גולש בפורום, והתשובה שאיש הצוות שלנו כתב לו. הסק ממנה מה צריך ללמוד, וכתוב את זה כהנחיה שהסורק יקרא לפני הסריקה הבאה — גם בשלב איתור הדיונים וגם בשלב ניסוח התגובה.\n\n" +
        (clientsLine ? `הלקוחות שלנו (כדי לזהות לאיזה אתר קישרנו): ${clientsLine}\n\n` : "") +
        `שאלת הגולש:\n${question.slice(0, 4000)}\n\nהתשובה שלנו:\n${reply.slice(0, 5000)}\n\n` + placedInfo +
        (placed ? "התייחס במפורש לקישור: למה דווקא העמוד הזה התאים לשאלה, ואיזה חלק מהתשובה ניתן בתגובה עצמה ואיזה נשאר לעמוד. " : "") +
        "כתוב בעברית פשוטה וברורה, עד 220 מילים, בפנייה ישירה לסורק (\"חפש…\", \"כשאתה מנסח…\"), במבנה הזה בדיוק (כותרת כל חלק בשורה משלה):\n" +
        "מה היה כאן: משפט עד שניים — מה הגולש שאל, ומה ענינו (כולל לאיזה עמוד קישרנו, אם קישרנו).\n" +
        "מה אפשר ללמוד מזה: 2–4 נקודות — איזה סוג שאלות ודיונים כדאי לאתר (נושא, ניסוח, שלב שבו הגולש נמצא, סימנים בכותרת או בתוכן), ולמה התשובה והקישור התאימו כאן.\n" +
        "איך לנסח תגובה במקרה דומה: 2–4 נקודות — הטון, האורך, מה נותנים לגולש לפני הקישור, איפה ואיך הקישור משתלב, ומה לא לעשות.\n" +
        "הסתמך רק על מה שכתוב בדוגמה; אל תמציא פרטים, ואם משהו לא ברור מהדוגמה — אל תכלול אותו. בלי הקדמות ובלי סיכום.";
      const r2 = await callClaude({ model: DEFAULT_MODEL, max_tokens: 1500, messages: [{ role: "user", content: ask2 }] });
      const insight = textOf(r2).trim();
      if (!insight) return errorResponse("המערכת לא החזירה תובנה. נסה שוב.", 502);
      return jsonResponse({ insight, question, reply, source, link: placed });
    }

    if (action === "discover") {
      const { data: folder } = await sb.from("forum_folders").select("*").eq("id", body.folder_id).maybeSingle();
      if (!folder) return errorResponse("התיקייה לא נמצאה", 404);
      const { status, html, finalUrl } = await fetchHtml(folder.url);
      if (!html) {
        if (status === 403 || status === 401) return errorResponse(`האתר חוסם גישה אוטומטית (status ${status}).`, 502);
        return errorResponse(status ? `לא ניתן למשוך את העמוד (status ${status}).` : "לא ניתן להגיע לכתובת (שגיאת רשת או כתובת שגויה).", 502);
      }
      const found = new Map<string, { url: string; title: string }>();
      for (const f of extractSubforumLinks(html, finalUrl)) found.set(forumUrlKey(f.url), f);
      // XenForo keeps the complete list of forums on its own page.
      if (isXenForo(html) && !/\/forums\/-\/list/.test(finalUrl)) {
        try {
          const listUrl = new URL("/forums/-/list", finalUrl).toString();
          const more = await fetchHtml(listUrl);
          if (more.html) for (const f of extractSubforumLinks(more.html, more.finalUrl)) if (!found.has(forumUrlKey(f.url))) found.set(forumUrlKey(f.url), f);
        } catch (_e) { /* the first page is enough */ }
      }
      found.delete(forumUrlKey(folder.url));
      if (!found.size) return jsonResponse({ found: 0, added: 0, note: "לא זוהו תתי-פורומים בעמוד הזה. בדוק שהכתובת היא עמוד רשימת הפורומים, או הוסף תתי-פורומים ידנית בתוך התיקייה." });
      const { data: existing } = await sb.from("forum_subs").select("url").eq("folder_id", folder.id);
      const have = new Set(((existing || []) as any[]).map((r) => forumUrlKey(r.url)));
      const rows = [...found.entries()].filter(([k]) => !have.has(k)).slice(0, 400)
        .map(([, f]) => ({ folder_id: folder.id, name: (f.title || f.url).slice(0, 200), url: f.url, active: true }));
      if (rows.length) {
        const { error } = await sb.from("forum_subs").insert(rows);
        if (error) return errorResponse(`שגיאה בשמירה: ${error.message}`, 500);
      }
      await sb.from("forum_folders").update({ last_discovered_at: new Date().toISOString() }).eq("id", folder.id);
      return jsonResponse({ found: found.size, added: rows.length });
    }

    const { data: runs } = await sb.from("forum_scan_runs").select("*").eq("status", "running").order("id", { ascending: false });
    const live = ((runs || []) as any[]).find((r) => Date.now() - new Date(r.heartbeat_at).getTime() < STALE_MS);
    const stale = ((runs || []) as any[]).filter((r) => r !== live);

    if (action === "stop") {
      await sb.from("forum_scan_runs").update({ status: "stopped", finished_at: new Date().toISOString(), current_sub_id: null }).eq("status", "running");
      return jsonResponse({ stopped: (runs || []).length });
    }

    if (action === "resume") {
      if (live) return errorResponse("הסריקה עדיין רצה.", 409);
      const run = stale[0];
      if (!run) return errorResponse("אין סריקה שנעצרה באמצע.", 404);
      // The sub-forum that was being scanned when the chain stopped counts as done (it has its own note).
      const { data: status } = run.current_sub_id != null
        ? await sb.rpc("forum_run_step_done", { p_run: run.id, p_found: 0 })
        : { data: (run.queue || []).length ? "running" : null };
      if (status == null) await sb.from("forum_scan_runs").update({ status: "done", finished_at: new Date().toISOString() }).eq("id", run.id);
      else if (status === "running") {
        await sb.from("forum_scan_runs").update({ heartbeat_at: new Date().toISOString() }).eq("id", run.id);
        await selfInvoke({ action: "step", run_id: run.id });
      }
      return jsonResponse({ resumed: true, run_id: run.id });
    }

    if (action === "scan") {
      if (live) return errorResponse("סריקה כבר רצה כרגע. המתן לסיומה או עצור אותה.", 409);
      if (stale.length) await sb.from("forum_scan_runs").update({ status: "stopped", finished_at: new Date().toISOString(), current_sub_id: null }).in("id", stale.map((r) => r.id));
      const pages = Math.max(1, Math.min(MAX_PAGES, parseInt(body.pages) || 3));
      const { data: folders } = await sb.from("forum_folders").select("id").eq("active", true);
      const folderIds = ((folders || []) as any[]).map((f) => f.id);
      const { data: subs } = folderIds.length
        ? await sb.from("forum_subs").select("id, folder_id").eq("active", true).in("folder_id", folderIds).order("folder_id").order("id")
        : { data: [] };
      const queue = ((subs || []) as any[]).map((s) => s.id);
      if (!queue.length) return errorResponse("אין תתי-פורומים פעילים לסריקה. הוסף תיקייה, גלה את תתי-הפורומים שלה והפעל אותם.", 400);
      const { data: run, error } = await sb.from("forum_scan_runs").insert({ pages_per_sub: pages, queue, total: queue.length }).select("id").single();
      if (error) return errorResponse(`לא הצלחתי להתחיל סריקה: ${error.message}`, 500);
      await selfInvoke({ action: "step", run_id: run.id });
      return jsonResponse({ started: true, run_id: run.id, total: queue.length, pages });
    }

    return errorResponse("פעולה לא מוכרת", 400);
  } catch (e) {
    return errorResponse(`שגיאה: ${(e as Error).message}`, 500);
  }
});
