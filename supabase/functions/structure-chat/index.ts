/**
 * "ביטויי יעד ועמודי יעד" AI consultant. POST { client_id, from, to, messages: [{role, content}] }
 * Loads a full snapshot of the client's site-structure data (GSC keyword→page map, target
 * decisions, secondary keywords, user-intent analyses, crawled page titles/H1, cannibalization)
 * into a cached system prompt, and lets Claude drill into the long tail with lookup tools.
 * Stateless: the frontend keeps the conversation and sends it with each call. Read-only.
 * action "analyze" + stage: the combined analysis, one stage per request (orchestrated by the UI):
 *   map → every keyword into an intent cluster; hierarchy → hubs/children site map with alternatives;
 *   recs (hub_id | "SITE") → recommendations with structured considerations. Saved in structure_ai_analysis.
 * action "rec_intent": detailed user intent for one recommendation's keyword group.
 * The chat sees the latest analysis and can add a recommendation to it (propose_recommendation).
 * Keywords = GSC page↔query map (every keyword, no impressions floor) + keywords that exist only in
 * uploaded files (no page data), minus keywords the team removed (excluded_keywords).
 * Big hubs are analysed in parts ("H1.0", "H1.1" … CHILDREN_PER_PART children each) so every request
 * stays well under the edge-function time limit.
 * action "rec_details": internal links (from → to, anchor, quoted/new text), title+meta and heading outlines for one recommendation.
 * Service pages ("money pages": auto-detected from the URL + clients.key_pages corrections) are always parent
 * pages in the site map, and recommendations strengthen them — a service keyword is never moved to an article.
 * rev: 2026-11-19a (service stage: small-sample positions flagged, service-vs-information ambiguity returned as `unsure`)
 * rev: 2026-11-18b (third state "mention": the service page only mentions the keyword and links to its owner page; internal-link rules; service-page role)
 * rev: 2026-11-19c (rec_details: kept alive while it runs + links and titles/outlines generated in parallel — it took over 150s)
 * rev: 2026-11-18a (stage "service_kws": the team chooses which keywords compete on each main service page)
 * rev: 2026-11-17a
 */
import { handleCors, jsonResponse, errorResponse, keepAliveJson } from "../_shared/cors.ts";
import { FRAMEWORK } from "../_shared/intent_framework.ts";
import { requireTeamMember } from "../_shared/supabase.ts";
import { callClaude, DEFAULT_MODEL, textOf, extractJson, type Message, type ToolDefinition } from "../_shared/anthropic.ts";

const MAX_KW_IN_SNAPSHOT = 700;   // keywords listed in the system prompt (by impressions)
const MAX_PAGES_PER_KW = 5;
const CHILDREN_PER_PART = 4;       // must match the UI (StructureAiPlan.unitIds)

type Row = { page: string; term: string; clicks: number; impressions: number; ctr: number; position: number };
interface KwAgg { term: string; impressions: number; clicks: number; best: number; pages: Row[]; file?: { impressions: number; position: number | null; files: string[] } }

const norm = (u: string) => (u || "").replace(/\/+$/, "").toLowerCase();
/** Pages under a services section of the site, e.g. /שירותים/כתב-כמויות/ (the section's index page itself is not one). Must match the UI (api.ts SERVICE_PATH_RE). */
const SERVICE_PATH_RE = new RegExp("^/(?:[a-z]{2}/)?(שירותים|שירות|השירותים-שלנו|שירותי-[^/]+|services?|our-services|solutions|פתרונות|תחומי-התמחות|תחומי-פעילות|תחומי-עיסוק)/[^/]+/?$", "i");
function decodePath(u: string): string {
  try { return decodeURIComponent(u.replace(/^https?:\/\/[^/]+/, "")) || u; } catch { return u; }
}

const TOOLS: ToolDefinition[] = [
  {
    name: "search_keywords",
    description: "חיפוש מילות מפתח בכל נתוני Search Console של הלקוח (כולל מילים שלא נכנסו לתמונת המצב). מחזיר לכל מילה את כל העמודים שמדורגים עליה עם מיקום, חשיפות וקליקים, והחלטת היעד שלה.",
    input_schema: { type: "object", properties: { query: { type: "string", description: "טקסט לחיפוש (חלק ממילת המפתח)" }, limit: { type: "number" } }, required: ["query"] },
  },
  {
    name: "get_page",
    description: "כל הנתונים על עמוד אחד: כל מילות המפתח שמדורגות עליו (מיקום/חשיפות/קליקים), ביטויי היעד והמשנה שהוגדרו לו, title/H1/meta, וניתוח כוונת המשתמש המלא שנשמר.",
    input_schema: { type: "object", properties: { page: { type: "string", description: "מזהה עמוד (למשל P12) או כתובת URL / חלק מהנתיב" } }, required: ["page"] },
  },
];
// What a main service page is for — shared by the chat, the analysis stages and the per-recommendation details.
const SERVICE_ROLE =
  "תפקידו של עמוד שירות ראשי: להפוך גולש שמחפש את השירות לפנייה. הוא מתמקד במילה ראשית אחת ובכמה וריאציות קרובות מאותה כוונה, ולא מנסה ללמד את כל הנושא. " +
  "עמוד שירות טוב כולל: מענה ברור וישיר לכוונת הגולש כבר בפתיחה; למי השירות מתאים; מה כלול ואיך נראה התהליך; היתרונות ומה השירות חוסך; דוגמאות לעבודות; מה משפיע על המחיר; הוכחות אמינות (ניסיון, המלצות, לקוחות); " +
  "טעויות נפוצות או מה קורה כשמוותרים על השירות — בניסוח ענייני שלא מאיים ולא מעורר התנגדות; שאלות נפוצות; והנעה ברורה לפעולה. " +
  "מידע מעמיק, מדריכים, דוגמאות להורדה וכלים יושבים במאמרים ובעמודים ייעודיים, ועמוד השירות מקשר אליהם רק כשזה עוזר לגולש להחליט. ";
const LINK_RULES =
  "כללי קישורים פנימיים (חובה): " +
  "(א) קישור פנימי נכתב רק כשהוא טבעי והגיוני: העמוד היוצא באמת עוסק בנושא, והקישור עוזר לגולש להמשיך — להבין מושג, לראות דוגמה או להגיע לשירות. כשאין קשר הגיוני לא מקשרים; עדיף מעט קישורים טובים על הרבה מאולצים. " +
  "(ב) מעמוד שירות ראשי יוצאים מעט קישורים: רק קישור שמחזק את הזרימה של הגולש, בונה לו הבנה או אמון בבעל העסק (דוגמה, הסבר על מושג שנדרש להחלטה, עמוד שנקבע לו 'אזכור וקישור'). לא רשימת קישורים, ולא קישור לעמוד שמתחרה על מילות היעד של עמוד השירות. " +
  "(ג) ככל שעמוד מקבל יותר חיפושים, הוא צריך לקבל יותר קישורים נכנסים מעמודים אחרים באתר: קודם כל עמודי השירות הראשיים, ואחריהם עמודים פנימיים עם הרבה חשיפות — יותר מעמוד פנימי רגיל. " +
  "(ד) טקסט הקישור הוא מילת היעד של עמוד היעד או וריאציה טבעית שלה, משולב במשפט; אותו טקסט קישור לא מפנה לשני עמודים שונים. ";
// Chat-only tools — keep the chat and the combined analysis in sync.
const CHAT_TOOLS: ToolDefinition[] = [
  {
    name: "get_recommendation",
    description: "הפרטים המלאים של המלצה מהניתוח הכולל לפי המפתח שלה (key): שיקולים, מילים, עמודים, פעולות, והאם כבר אושרה.",
    input_schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  },
  {
    name: "propose_recommendation",
    description: "הוסף המלצה חדשה לרשימת ההמלצות של הניתוח הכולל (המשתמש יוכל לקבל/לדחות אותה שם). השתמש רק כשהמשתמש מבקש להפוך רעיון מהשיחה להמלצה, או כשהגעתם יחד למסקנה ברורה. השתמש במזהי עמודים (P..) ב-pages וב-actions.target, ו-new לעמוד חדש.",
    input_schema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["same_intent", "cannibalization", "relocate", "unassigned", "new_page", "site_strategy"] },
        title: { type: "string" }, summary: { type: "string" },
        considerations: { type: "object", properties: { facts: { type: "array", items: { type: "string" } }, intent: { type: "string" }, options: { type: "array", items: { type: "object", properties: { option: { type: "string" }, pros: { type: "string" }, cons: { type: "string" }, chosen: { type: "boolean" } } } }, risks: { type: "string" }, why: { type: "string" } } },
        keywords: { type: "array", items: { type: "string" } }, pages: { type: "array", items: { type: "string" } },
        actions: { type: "array", items: { type: "object", properties: { keyword: { type: "string" }, target: { type: "string" } }, required: ["keyword", "target"] } },
        extra_steps: { type: "string" }, new_page_title: { type: "string" }, priority: { type: "string", enum: ["high", "medium", "low"] },
      },
      required: ["type", "title", "summary"],
    },
  },
];

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  try {
    const { sb } = await requireTeamMember(req);
    const body = await req.json();
    const { client_id, from, to } = body;
    const analyze = body.action === "analyze";
    const convo: { role: string; content: string }[] = Array.isArray(body.messages) ? body.messages : [];
    if (body.action !== "rec_intent" && (!client_id || !from || !to || (!analyze && body.action !== "rec_details" && convo.length === 0))) return errorResponse("חסר client_id / טווח תאריכים / הודעה", 400);

    const { data: client } = await sb.from("clients").select("name, domain, notes, key_pages").eq("id", client_id).maybeSingle();
    if (!client) return errorResponse("לקוח לא נמצא", 404);

    // Detailed user intent for one recommendation's keyword group (same framework as "כוונת המשתמש").
    if (body.action === "rec_intent") {
      const rec = body.rec || {};
      const kws: string[] = (rec.keywords || []).slice(0, 40);
      const lines: string[] = (body.lines || []).slice(0, 60);
      const sys = "אתה אסטרטג SEO ותוכן בעברית. נתח לעומק את כוונת המשתמש מאחורי קבוצת מילות מפתח שהומלץ לטפל בה יחד. אם יש בקבוצה מילים עם כוונה שונה — ציין אותן במפורש והסבר את ההשלכה (אולי צריך לפצל). כתוב בעברית, עם כותרות קצרות לכל שאלה, בלי מלל מיותר. ציין עמודים לפי הנתיב שלהם.";
      const msg = `עסק: ${client.name} (${client.domain}). ${client.notes ? `הערות: ${client.notes}` : ""}\n\nההמלצה: ${rec.title || ""}\nנימוק: ${rec.explanation || ""}\n\nמילות המפתח בקבוצה: ${kws.join(", ") || "—"}\n` +
        (lines.length ? `\nנתוני חיפוש (מילה | חשיפות | עמודים מדורגים עם מיקום):\n${lines.join("\n")}\n` : "") +
        `\n${FRAMEWORK}\n\nבסיום: סכם ב-2-3 משפטים "מי המשתמש ומה הוא צריך", ומה העמוד שמשרת את הקבוצה הזו חייב לכלול כדי לענות על הכוונה.`;
      const resp = await callClaude({ model: DEFAULT_MODEL, max_tokens: 3000, system: sys, messages: [{ role: "user", content: msg }] });
      return jsonResponse({ intent_analysis: textOf(resp).trim() });
    }

    // ---- Load everything ----
    const rows: Row[] = [];
    for (let off = 0; off < 100000; off += 1000) {
      const { data, error } = await sb.rpc("gsc_page_query_map", { p_client_id: client_id, p_from: from, p_to: to, p_min_impr: 1 }).range(off, off + 999);
      if (error) throw error;
      for (const r of data || []) rows.push({ page: r.page, term: r.term, clicks: +r.clicks || 0, impressions: +r.impressions || 0, ctr: +r.ctr || 0, position: +r.position || 0 });
      if (!data || data.length < 1000) break;
    }
    const [{ data: targets }, { data: secondary }, { data: intents }, { data: crawled }, { data: written }] = await Promise.all([
      sb.from("keyword_targets").select("keyword, page_url, intent, status, notes").eq("client_id", client_id),
      sb.from("page_keywords").select("page_url, keyword").eq("client_id", client_id),
      sb.from("page_intent").select("page_url, intent_analysis, conclusions, quality_score, saved_summary, primary_keywords, secondary_keywords").eq("client_id", client_id),
      sb.from("pages").select("url, title, h1, meta_description, content_text, text_scanned_at, page_elements").eq("client_id", client_id).not("last_full_crawl", "is", null),
      sb.from("kw_written").select("keyword, written_url").eq("client_id", client_id),
    ]);
    const [{ data: excludedRows }, { data: fileKwRows }, { data: skipRows }] = await Promise.all([
      sb.from("excluded_keywords").select("keyword").eq("client_id", client_id),
      sb.rpc("uploaded_keywords", { p_client_id: client_id }),
      sb.from("analysis_skip_keywords").select("keyword").eq("client_id", client_id),
    ]);
    // Removed keywords + keywords the team kept out of the analysis (low impressions / irrelevant).
    const excluded = new Set([...(excludedRows || []), ...(skipRows || [])].map((e: any) => String(e.keyword).trim().toLowerCase()));
    for (let i = rows.length - 1; i >= 0; i--) if (excluded.has(rows[i].term.trim().toLowerCase())) rows.splice(i, 1);
    const { data: decisions } = await sb.from("structure_decisions").select("title, keywords, note, rec_key").eq("client_id", client_id).order("created_at");
    const { data: analysisRow } = await sb.from("structure_ai_analysis").select("hierarchy, recs, created_at, service_kws").eq("client_id", client_id).maybeSingle();
    const acceptedKeys = new Set((decisions || []).map((d: any) => d.rec_key));
    const scanDate = (crawled || []).map((p: any) => p.text_scanned_at).filter(Boolean).sort().pop() || null;

    // ---- Page registry (short ids keep the prompt compact) ----
    const pageId = new Map<string, string>();
    const pageUrl = new Map<string, string>();
    const idOf = (u: string) => {
      const k = norm(u);
      if (!pageId.has(k)) { const id = `P${pageId.size + 1}`; pageId.set(k, id); pageUrl.set(id, u); }
      return pageId.get(k)!;
    };
    const crawlByUrl = new Map<string, any>();
    for (const p of crawled || []) crawlByUrl.set(norm(p.url), p);
    const intentByUrl = new Map<string, any>();
    for (const p of intents || []) intentByUrl.set(norm(p.page_url), p);
    const targetByKw = new Map<string, any>();
    for (const t of targets || []) targetByKw.set(t.keyword, t);
    const secByUrl = new Map<string, string[]>();
    for (const s of secondary || []) { const k = norm(s.page_url); secByUrl.set(k, [...(secByUrl.get(k) || []), s.keyword]); }

    // ---- Aggregate per keyword ----
    const byKw = new Map<string, KwAgg>();
    const byPage = new Map<string, Row[]>();
    for (const r of rows) {
      const a = byKw.get(r.term) || { term: r.term, impressions: 0, clicks: 0, best: 999, pages: [] };
      a.impressions += r.impressions; a.clicks += r.clicks; a.best = Math.min(a.best, r.position || 999); a.pages.push(r);
      byKw.set(r.term, a);
      const pk = norm(r.page);
      byPage.set(pk, [...(byPage.get(pk) || []), r]);
    }
    // Keywords from uploaded files: enrich known ones, add the ones with no page data at all.
    const byLower = new Map([...byKw.values()].map((k) => [k.term.trim().toLowerCase(), k]));
    for (const f of fileKwRows || []) {
      const low = String(f.term || "").trim().toLowerCase();
      if (!low || excluded.has(low)) continue;
      const file = { impressions: +f.impressions || 0, position: f.position == null ? null : +f.position, files: f.files || [] };
      const cur = byLower.get(low);
      if (cur) cur.file = file;
      else { const a: KwAgg = { term: String(f.term).trim(), impressions: file.impressions, clicks: +f.clicks || 0, best: file.position ?? 999, pages: [], file }; byKw.set(a.term, a); byLower.set(low, a); }
    }
    const kws = [...byKw.values()].sort((a, b) => b.impressions - a.impressions);
    for (const k of kws) k.pages.sort((a, b) => b.impressions - a.impressions);
    // Register pages in order of total impressions so the busiest pages get the lowest ids.
    [...byPage.entries()].sort((a, b) => b[1].reduce((s, r) => s + r.impressions, 0) - a[1].reduce((s, r) => s + r.impressions, 0))
      .forEach(([, rs]) => idOf(rs[0].page));
    for (const t of targets || []) if (t.page_url) idOf(t.page_url);
    for (const s of secondary || []) idOf(s.page_url);
    for (const p of intents || []) idOf(p.page_url);
    for (const p of crawled || []) idOf(p.url); // indexed/crawled pages with no search data yet

    // ---- The business's main service pages (money pages): URL pattern + the team's corrections ----
    const pathKey = (u: string) => norm(decodePath(String(u || "")));
    const kp = (client as any).key_pages || {};
    const kpInc = new Set<string>((kp.include || []).map(pathKey));
    const kpExc = new Set<string>((kp.exclude || []).map(pathKey));
    for (const u of kp.include || []) if (u) idOf(u);
    const isService = (u: string | null | undefined) => {
      if (!u) return false;
      const k = pathKey(u);
      if (kpExc.has(k)) return false;
      return kpInc.has(k) || SERVICE_PATH_RE.test(decodePath(u));
    };
    const servicePages = [...pageUrl.values()].filter(isService);
    // The target keywords the team chose for each main service page (stage "service_kws", confirmed in the UI).
    // Once confirmed they are binding: such a keyword belongs to its service page only, and every other keyword
    // is placed by intent — a service page is no longer the default home of whatever it happens to rank for.
    const svcKw = (analysisRow as any)?.service_kws || null;
    const svcConfirmed = !!svcKw?.confirmed_at;
    const assigned = new Map<string, string>();
    if (svcConfirmed) {
      for (const [k, u] of Object.entries(svcKw.assigned || {})) {
        const real = typeof u === "string" ? servicePages.find((s) => pathKey(s) === pathKey(u)) : null;
        if (real && byKw.has(k)) assigned.set(k, real);
      }
    }
    const assignedOf = (u: string | null | undefined) => (u ? [...assigned.entries()].filter(([, x]) => norm(x) === norm(u)).map(([k]) => k) : []);
    // "אזכור וקישור": the service page does not compete on the keyword. Another page owns it (article / guide / new
    // page), and the service page only mentions the topic in a short paragraph that links to that page.
    const mentions = new Map<string, string>();
    if (svcConfirmed) {
      for (const [k, u] of Object.entries(svcKw.mentions || {})) {
        const real = typeof u === "string" ? servicePages.find((s) => pathKey(s) === pathKey(u)) : null;
        if (real && byKw.has(k) && !assigned.has(k)) mentions.set(k, real);
      }
    }
    const mentionsOf = (u: string | null | undefined) => (u ? [...mentions.entries()].filter(([, x]) => norm(x) === norm(u)).map(([k]) => k) : []);
    // How many incoming internal links a page deserves: the more it is searched for, the more links it should get.
    const pageTotal = (u: string) => (byPage.get(norm(u)) || []).reduce((s, r) => s + r.impressions, 0);
    const pageTotals = [...byPage.values()].map((rs) => rs.reduce((s, r) => s + r.impressions, 0)).filter((n) => n > 0).sort((a, b) => a - b);
    const strongFrom = pageTotals.length >= 4 ? pageTotals[Math.floor(pageTotals.length * 0.75)] : Infinity;
    const linkPriority = (u: string) => (isService(u)
      ? (pageTotal(u) >= strongFrom ? "גבוהה מאוד (עמוד שירות ראשי עם הרבה חיפושים)" : "גבוהה (עמוד שירות ראשי)")
      : pageTotal(u) >= strongFrom ? "גבוהה (עמוד פנימי עם הרבה חיפושים)" : "רגילה");

    const targetLabel = (term: string) => {
      const t = targetByKw.get(term);
      if (!t) return "";
      if (t.status === "parked") return " | החלטה: בצד";
      if (t.intent === "new_page" && !t.page_url) return " | החלטה: עמוד חדש";
      return ` | יעד: ${t.page_url ? idOf(t.page_url) : "—"}${t.intent === "new_page" ? " (עמוד חדש)" : ""}`;
    };
    const kwLine = (k: KwAgg, maxPages = MAX_PAGES_PER_KW) => {
      const ps = k.pages.slice(0, maxPages).map((r) => `${idOf(r.page)}(מ${r.position},ח${r.impressions},ק${r.clicks})`).join(" ");
      const more = k.pages.length > maxPages ? ` +${k.pages.length - maxPages}` : "";
      const fileNote = !k.pages.length && k.file ? `מקובץ שהועלה בלבד (מ${k.file.position ?? "?"}) — אין נתון על איזה עמוד מדורג` : "";
      return `${k.term} | ח${k.impressions} ק${k.clicks} | ${ps || fileNote}${more}${targetLabel(k.term)}`;
    };

    // ---- Snapshot text ----
    const pageLines = [...pageUrl.entries()].map(([id, u]) => {
      const c = crawlByUrl.get(norm(u));
      const tot = (byPage.get(norm(u)) || []).reduce((s, r) => s + r.impressions, 0);
      const bits = [`${id} = ${decodePath(u)}`];
      if (c?.title) bits.push(`title: ${c.title}`);
      if (c?.h1 && c.h1 !== c.title) bits.push(`H1: ${c.h1}`);
      bits.push(`ח${tot}`);
      if (isService(u)) bits.push("★ עמוד שירות ראשי");
      return bits.join(" | ");
    });
    const targetLines = (targets || []).map((t: any) =>
      `${t.keyword} → ${t.status === "parked" ? "בצד" : t.page_url ? idOf(t.page_url) : "עמוד חדש (טרם נכתב)"}${t.notes ? ` | הערה: ${t.notes}` : ""}`);
    const secLines = [...secByUrl.entries()].map(([k, list]) => `${pageId.get(k) || k}: ${list.join(", ")}`);
    const intentLines = (intents || []).map((p: any) => {
      const txt = (p.saved_summary || p.intent_analysis || "").replace(/\s+/g, " ").trim().slice(0, 700);
      const concl = (p.conclusions || "").replace(/\s+/g, " ").trim().slice(0, 300);
      return `${idOf(p.page_url)}${p.quality_score ? ` (ציון ${p.quality_score}/10)` : ""}: ${txt}${concl ? ` | מסקנות: ${concl}` : ""}`;
    });
    const cannibal = kws.filter((k) => k.pages.length > 1 && k.pages[1].impressions >= 5).slice(0, 150);
    const decisionLines = (decisions || []).map((d: any) => `${d.title} | מילים: ${(d.keywords || []).join(", ")}${d.note ? ` | הערת צוות: ${d.note}` : ""}`);
    // Page text from the site scan — an excerpt per page within a total budget (full text via get_page).
    const withText = (crawled || []).filter((p: any) => p.content_text);
    const perPage = Math.max(400, Math.min(1500, Math.floor(60000 / Math.max(1, withText.length))));
    const textLines = withText.map((p: any) => `${idOf(p.url)}: ${String(p.content_text).slice(0, perPage)}${p.content_text.length > perPage ? "…" : ""}`);
    const elemText = (p: any) => {
      const e = p?.page_elements; if (!e) return "";
      const bits: string[] = [];
      if (e.files?.length) bits.push(`קבצים להורדה: ${e.files.map((x: any) => x.name).join(", ")}`);
      if (e.forms) bits.push(`טפסים: ${e.forms}`);
      if (e.videos) bits.push(`סרטונים: ${e.videos}`);
      if (e.internal_links != null) bits.push(`קישורים פנימיים בתוכן: ${e.internal_links}`);
      if (e.headings?.length) bits.push(`כותרות: ${e.headings.slice(0, 14).join(" / ")}`);
      return bits.join(" | ");
    };
    const elemLines = (crawled || []).filter((p: any) => p.page_elements).map((p: any) => `${idOf(p.url)}: ${elemText(p)}`);
    const writtenLines = (written || []).map((w: any) => `${w.keyword}${w.written_url ? ` → ${decodePath(w.written_url)}` : ""}`);

    const snapshot = [
      `=== עמודים (מזהה = נתיב | title | H1 | סה"כ חשיפות) — ${pageUrl.size} ===`, ...pageLines,
      `\n=== ★ עמודי השירות הראשיים של העסק (עמודי הכסף — ${servicePages.length}) ===`,
      ...(servicePages.length ? servicePages.map((u) => `${idOf(u)} = ${decodePath(u)}`) : ["לא זוהו עמודי שירות"]),
      ...(svcConfirmed && servicePages.length ? [
        `\n=== מילות היעד שהצוות קבע לכל עמוד שירות ראשי (החלטה מחייבת) ===`,
        ...servicePages.map((u) => `${idOf(u)}: ${assignedOf(u).join(", ") || "לא נקבעו מילים"}`),
      ] : []),
      ...(mentions.size ? [
        `\n=== מילים שהצוות קבע להן "אזכור וקישור" (עמוד השירות רק מזכיר אותן ומקשר לעמוד שמתחרה עליהן — החלטה מחייבת) ===`,
        ...servicePages.filter((u) => mentionsOf(u).length).map((u) => `${idOf(u)}: ${mentionsOf(u).join(", ")}`),
      ] : []),
      `\n=== מילות מפתח מ-Search Console (${from} עד ${to}) — ${kws.length} סה"כ, מוצגות ${Math.min(kws.length, MAX_KW_IN_SNAPSHOT)} המובילות בחשיפות ===`,
      `פורמט: מילה | ח=חשיפות ק=קליקים | עמודים מדורגים: מזהה(מ=מיקום ממוצע, ח, ק) | החלטת יעד. מילים "מקובץ שהועלה בלבד" הגיעו מקובץ Search Console שהועלה (ללא פילוח לפי עמוד) — הנתונים שלהן מצטברים לתקופת הקובץ.`,
      ...kws.slice(0, MAX_KW_IN_SNAPSHOT).map((k) => kwLine(k)),
      `\n=== קניבליזציה: מילים שיותר מעמוד אחד מדורג עליהן (${cannibal.length}) ===`,
      ...cannibal.map((k) => kwLine(k, 8)),
      `\n=== החלטות ביטוי יעד → עמוד יעד (לשונית "ביטויי יעד ועמודי יעד") — ${targetLines.length} ===`, ...(targetLines.length ? targetLines : ["אין עדיין"]),
      `\n=== ביטויי משנה שהוגדרו לעמודים ===`, ...(secLines.length ? secLines : ["אין עדיין"]),
      `\n=== ניתוחי כוונת משתמש שנשמרו (לשונית "כוונת המשתמש") ===`, ...(intentLines.length ? intentLines : ["אין עדיין"]),
      `\n=== החלטות מבנה שהצוות כבר אישר מניתוחי AI קודמים (אל תמליץ עליהן שוב) ===`, ...(decisionLines.length ? decisionLines : ["אין"]),
      `\n=== מילים שסומנו "נכתב" (לשונית "מילים ללא עמוד") ===`, ...(writtenLines.length ? writtenLines : ["אין"]),
      `\n=== תוכן העמודים (${scanDate ? `מסריקת דפי האתר מ-${String(scanDate).slice(0, 10)}` : "לא בוצעה סריקת טקסטים — יש רק title/H1"}) ===`,
      ...(textLines.length ? textLines : ["אין טקסט שמור"]),
      `\n=== מה יש בכל עמוד מעבר לטקסט (קבצים להורדה, טפסים, סרטונים, קישורים, כותרות H2/H3 — מהסריקה) ===`,
      ...(elemLines.length ? elemLines : ["לא נאסף (צריך להריץ סריקת דפי אתר מחדש)"]),
      // The chat sees the latest combined analysis so both stay in sync (not used by the analysis stages themselves).
      ...(!analyze && analysisRow ? [
        `\n=== הניתוח הכולל האחרון (${String(analysisRow.created_at || "").slice(0, 10)}) — מפת האתר ===`,
        ...((analysisRow.hierarchy?.hubs || []) as any[]).map((h) => `${h.name} → ${h.page_url ? decodePath(h.page_url) : `עמוד חדש "${h.new_title}"`}; בנים: ${(h.children || []).map((c: any) => `${c.name} → ${c.page_url ? decodePath(c.page_url) : `חדש "${c.new_title}"`}`).join(", ") || "—"}`),
        `=== המלצות הניתוח (key | סוג | כותרת | מצב) — לפרטים get_recommendation ===`,
        ...((analysisRow.recs || []) as any[]).map((r) => `${r.key} | ${r.type} | ${r.title} | ${acceptedKeys.has(r.key) ? "אושרה" : "פתוחה"}`),
      ] : []),
    ].join("\n");

    const system = [
      {
        type: "text" as const,
        text:
          "אתה יועץ SEO בכיר בעברית, ובו בזמן אסטרטג שיווקי ומומחה לארכיטקטורת אתר היררכית: שיוך מילות מפתח לעמודים, כוונת משתמש, קיבוץ מילים לעמוד אחד מול פיצול לעמודים נפרדים, מניעת קניבליזציה, עמודי עוגן ואשכולות, וקישוריות פנימית — במטרה למקסם חשיפות וכניסות מגוגל לטווח הארוך. " +
          "חשוב אסטרטגית: מילה שכבר מדורגת היא נכס — שקול סיכון מול רווח לפני שמזיזים אותה; מילה בלי עמוד לא תמיד מצדיקה עמוד חדש — הכרע לפי כוונה, פוטנציאל וערך עסקי. " +
          "עמודי שירות ראשיים (מסומנים ★ ברשימת העמודים) הם עמודי הכסף של העסק: הם גבוהים בהיררכיית האתר, מקבלים קישור מהתפריט, ומהם מגיעות הפניות. לכן: " +
          (svcConfirmed
            ? "הצוות כבר קבע אילו מילות מפתח מתחרות על כל עמוד שירות (הרשימה 'מילות היעד שהצוות קבע' למטה), וזו החלטה מחייבת. " +
              "(1) מילת יעד שנקבעה לעמוד שירות שייכת רק לו — לעולם לא מעבירים אותה לעמוד אחר. אם עמוד אחר מדורג עליה היום טוב יותר, מחזקים את עמוד השירות (תוכן, כותרת, קישורים פנימיים עם המילה כטקסט הקישור) וממקדים את העמוד האחר בכוונה שלו. " +
              "(2) מילה שלא נקבעה לעמוד שירות — גם אם עמוד שירות מדורג עליה היום — משייכים לפי כוונת המשתמש, המיקומים והפוטנציאל לעמוד שהכי מתאים לה (מאמר, מדריך, עמוד קיים אחר או עמוד חדש). אל תדחוס מילים לעמוד השירות רק כי הוא חזק: זה מטשטש את המיקוד שלו ופוגע בכוונת המשתמש. " +
              "(3) מאמרים ומדריכים הם עמודי בן שתומכים בעמוד השירות ומקשרים אליו. "
            : "(1) מילים עם כוונת שירות/רכישה (שם השירות, מחיר, חברה/איש מקצוע, 'שירות X') שייכות לעמוד השירות — גם אם היום מאמר או עמוד הבית מדורגים עליהן טוב יותר; חשיפות נמוכות של עמוד שירות הן בעיה שצריך לפתור, לא סיבה לוותר עליו. " +
          "(2) לעולם אל תמליץ להעביר מילת שירות מעמוד שירות אל מאמר. כשמאמר מתחרה בעמוד השירות — מחזקים את עמוד השירות (תוכן, כותרת, קישורים פנימיים מהמאמר עם מילת השירות כעוגן) וממקדים את המאמר בכוונת המידע שלו. " +
          "(3) מאמרים ומדריכים הם עמודי בן שתומכים בעמוד השירות ומקשרים אליו. ") +
          (mentions.size
            ? "(4) מילים שהצוות קבע להן 'אזכור וקישור' (הרשימה למטה): העמוד שמתחרה עליהן הוא עמוד אחר — מאמר, מדריך, עמוד קיים או עמוד חדש — ולא עמוד השירות. בעמוד השירות הן מקבלות רק פסקה קצרה או כותרת משנה (לא H1 ולא title) עם קישור אל העמוד הזה, והעמוד הזה מקשר חזרה לעמוד השירות. "
            : "") +
          SERVICE_ROLE + LINK_RULES +
          "זהירות (חובה): אל תמליץ למחוק עמוד, להפנות 301 או לשנות כתובת של עמוד שמדורג ומקבל חשיפות, בלי לכתוב במפורש את הסיכון ומה בודקים קודם; בספק — עדיף לחזק ולקשר מאשר למחוק. " +
          "לרשותך תמונת מצב מלאה של נתוני הלקוח (למטה). התבסס עליה ועל הכלים — אל תמציא מספרים, עמודים או מילים. " +
          "מיקום של עמוד על מילה שמבוסס על פחות מ-10 חשיפות אינו אמין: אל תציג אותו כדירוג של העמוד ואל תבסס עליו המלצה. כשאתה מצטט מיקום, כתוב תמיד של איזה עמוד הוא. " +
          "למילים שלא מופיעות בתמונת המצב השתמש ב-search_keywords; לפרטים מלאים על עמוד (כולל ניתוח כוונה מלא) השתמש ב-get_page.\n" +
          "כללים לשיוך מילים לעמוד: מילים עם אותה כוונת משתמש (אותו צורך, אותו שלב במסע, אותה תשובה מצופה) — באותו עמוד; כוונה שונה (מידע מול רכישה, מוצר שונה, קהל שונה) — עמודים נפרדים. " +
          "רמז חזק לכוונה זהה: גוגל כבר מדרג את אותו עמוד על שתי המילים. קניבליזציה: כמה עמודים של האתר מתחרים על אותה מילה ומפצלים חשיפות/מיקום. " +
          "כשאתה ממליץ — נמק (חשיפות, מיקום, איזה עמוד חזק יותר, כוונה), ציין עמודים תמיד לפי הנתיב או ה-title שלהם — לעולם אל תכתוב למשתמש מזהים כמו P8 (הם קיצור פנימי בלבד ואינם מוכרים לו), והבחן בין עובדה מהנתונים לבין הערכה שלך. " +
          "ענה בעברית, ממוקד וברור. אתה רק מייעץ — אינך משנה דבר באתר או במערכת.\n" +
          "עיצוב התשובה (חובה, כדי שיהיה קל לקרוא): כותרות קצרות עם ##, רשימות עם -, **הדגשה** למסקנות ולמספרים החשובים, שורה ריקה בין חלקים, וטבלת מרקדאון (| עמודה | עמודה |) כשמשווים כמה עמודים או מילים. " +
          "לפני שאתה ממליץ להוסיף משהו לעמוד (קובץ להורדה, טבלה, טופס, סרטון, פרק) — בדוק בתוכן העמוד וב'מה יש בכל עמוד' שהוא באמת חסר; אם התוכן שלפניך הוא רק קטע — אל תקבע שמשהו חסר, כתוב 'לבדוק אם קיים'.\n" +
          "שפה פשוטה (חובה): בטקסט למשתמש אל תשתמש בקיצורים של הנתונים — כתוב '192 חשיפות', 'מיקום ממוצע 3.2', '5 קליקים' (לא ח192 / מ3.2 / ק5), ואל תכתוב מזהים פנימיים (P8, C4, H1 כמזהה עמוד אב) — כתוב את שם הקבוצה או את נתיב העמוד. " +
          "פתח כל המלצה בפעולה ברורה במילים פשוטות, למשל: 'צריך ליצור עמוד חדש בשם…', 'לחזק את העמוד הקיים …', 'להעביר את המילה … לעמוד …', 'לאחד את שני העמודים ולהפנות (301) את … ל…', 'להוסיף קישור פנימי מ… ל…'. בלי ז'רגון מיותר; מונח מקצועי — הסבר אותו בכמה מילים.\n" +
          "כשאתה מזכיר עמוד — כתוב את הנתיב שלו (למשל /matrix/זיווד-לרכב-מסחרי-קטן/) והמערכת תהפוך אותו לקישור. כשאתה ממליץ — הפרד בין 'מה הנתונים מראים', 'השיקולים' ו'ההמלצה'.\n\n" +
          `לקוח: ${client.name} (${client.domain}).${client.notes ? ` הערות על העסק: ${client.notes}` : ""}\n\n${snapshot}`,
        cache_control: { type: "ephemeral" as const },
      },
    ];

    // Internal page ids (P8) must never reach the user: swap any that slip through for the page path,
    // and collapse the "path (path)" duplicates that appear when the model wrote "P8 (path)".
    const clusterName = new Map<string, string>();
    const unId = (t: string) => String(t || "")
      .replace(/\bP(\d+)\b/g, (m) => { const u = pageUrl.get(m); return u ? decodePath(u) : m; })
      .replace(/\b(C_OTHER|C\d+)\b/g, (m) => { const n = clusterName.get(m); return n ? `"${n}"` : m; })
      .replace(/(\/[^\s()]+)\s*\(\1\)/g, "$1");

    // ---- Shared helpers: keyword/page resolution, robust JSON parsing, rec normalization ----
    const kwKey = (k: string) => String(k || "").replace(/["'״׳]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
    const kwByKey = new Map<string, string>();
    for (const k of byKw.keys()) kwByKey.set(kwKey(k), k);
    const realKw = (k: unknown) => kwByKey.get(kwKey(String(k))) || null;
    const resolve = (t: unknown) => {
      const s = String(t || "").trim();
      const byId = pageUrl.get(s.toUpperCase()); if (byId) return byId;
      if (!s || s.toLowerCase() === "new") return null;
      const n = norm(s).replace(/^https?:\/\/[^/]+/, "");
      return [...pageUrl.values()].find((u) => norm(u) === norm(s) || norm(decodePath(u)) === norm(decodePath(n))) || null;
    };
    /** Parse {"<key>":[...]} — if the answer was cut off, keep every array item that did complete. */
    const parseObj = (text: string, key: string): any[] => {
      try { const j = extractJson(text); if (Array.isArray(j?.[key])) return j[key]; if (Array.isArray(j)) return j; } catch { /* salvage below */ }
      const km = text.search(new RegExp(`"${key}"\\s*:\\s*\\[`));
      const i = km >= 0 ? text.indexOf("[", km) : text.indexOf("["); if (i < 0) return [];
      const out: any[] = []; let depth = 0, objStart = -1, inStr = false, esc = false;
      for (let k = i + 1; k < text.length; k++) {
        const ch = text[k];
        if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') inStr = true;
        else if (ch === "{") { if (depth === 0) objStart = k; depth++; }
        else if (ch === "}") { depth--; if (depth === 0 && objStart >= 0) { try { out.push(JSON.parse(text.slice(objStart, k + 1))); } catch { /* skip */ } objStart = -1; } }
      }
      return out;
    };
    const callWithRetry = async (content: string, maxTokens = 8000) => {
      for (let attempt = 0; ; attempt++) {
        try { return await callClaude({ model: DEFAULT_MODEL, max_tokens: maxTokens, system, messages: [{ role: "user", content }] }); }
        catch (e) {
          const msg = (e as Error).message || "";
          if (attempt < 2 && /(429|529|500|503|overloaded|rate)/i.test(msg)) { await new Promise((r) => setTimeout(r, 5000 * (attempt + 1))); continue; }
          throw e;
        }
      }
    };
    const REC_TYPES = ["same_intent", "cannibalization", "relocate", "unassigned", "new_page", "site_strategy"];
    const normalizeRec = (r: any, key: string, hub: string) => {
      const actions = (Array.isArray(r.actions) ? r.actions : [])
        .map((a: any) => ({ a, kw: realKw(a?.keyword) })).filter((x: any) => x.kw)
        .map(({ a, kw }: any) => { const u = resolve(a.target); return { keyword: kw, page_url: u, intent: u ? "strengthen" : "new_page" }; });
      const keywords = [...new Set([...(r.keywords || []).map(realKw), ...actions.map((a: any) => a.keyword)].filter(Boolean))] as string[];
      const pages = [...new Set([...(r.pages || []).map(resolve), ...actions.map((a: any) => a.page_url)].filter(Boolean))] as string[];
      const c = r.considerations || {};
      return {
        key, type: REC_TYPES.includes(r.type) ? r.type : "site_strategy", hub,
        title: unId(r.title), explanation: unId(r.summary || r.explanation || ""),
        considerations: {
          facts: (Array.isArray(c.facts) ? c.facts : []).map((f: any) => unId(String(f))), intent: unId(c.intent || ""),
          options: (Array.isArray(c.options) ? c.options : []).map((o: any) => ({ option: unId(o.option || ""), pros: unId(o.pros || ""), cons: unId(o.cons || ""), chosen: !!o.chosen })),
          risks: unId(c.risks || ""), why: unId(c.why || ""),
        },
        extra_steps: unId(r.extra_steps || ""), new_page_title: r.new_page_title || "",
        priority: ["high", "medium", "low"].includes(r.priority) ? r.priority : "medium", keywords, pages, actions,
      };
    };

    const proposed: string[] = [];
    const runTool = async (name: string, input: any): Promise<unknown> => {
      if (name === "search_keywords") {
        const q = String(input.query || "").trim();
        const lim = Math.min(Number(input.limit) || 40, 100);
        const hits = kws.filter((k) => k.term.includes(q)).slice(0, lim);
        return { total_matches: kws.filter((k) => k.term.includes(q)).length, keywords: hits.map((k) => kwLine(k, 20)) };
      }
      if (name === "get_page") {
        const p = String(input.page || "").trim();
        let url = pageUrl.get(p.toUpperCase());
        if (!url) {
          const needle = norm(p).replace(/^https?:\/\/[^/]+/, "");
          url = [...pageUrl.values()].find((u) => norm(u) === norm(p)) || [...pageUrl.values()].find((u) => decodePath(u).toLowerCase().includes(decodePath(needle)) || norm(u).includes(needle));
        }
        if (!url) return { found: false };
        const k = norm(url);
        const c = crawlByUrl.get(k);
        const it = intentByUrl.get(k);
        return {
          found: true, id: pageId.get(k), url, path: decodePath(url),
          title: c?.title || null, h1: c?.h1 || null, meta: c?.meta_description || null,
          page_text: c?.content_text ? String(c.content_text).slice(0, 6000) : "לא נסרק טקסט לעמוד זה",
          target_keywords: (targets || []).filter((t: any) => t.page_url && norm(t.page_url) === k).map((t: any) => t.keyword),
          secondary_keywords: secByUrl.get(k) || [],
          ranking_keywords: (byPage.get(k) || []).sort((a, b) => b.impressions - a.impressions).slice(0, 150)
            .map((r) => `${r.term} (מ${r.position}, ח${r.impressions}, ק${r.clicks}, ${(byKw.get(r.term)?.pages.length || 1) > 1 ? "מדורגים עליה עוד עמודים" : "רק עמוד זה"})`),
          user_intent: it ? { intent_analysis: it.intent_analysis, page_analysis_conclusions: it.conclusions, quality_score: it.quality_score, summary: it.saved_summary } : null,
        };
      }
      if (name === "get_recommendation") {
        const r = (analysisRow?.recs || []).find((x: any) => x.key === String(input.key || ""));
        return r ? { ...r, accepted: acceptedKeys.has(r.key) } : { found: false };
      }
      if (name === "propose_recommendation") {
        const rec = normalizeRec(input, `chat-${Date.now().toString(36)}`, "מהשיחה");
        if (!rec.title) return { added: false, error: "חסרה כותרת" };
        const { data: row } = await sb.from("structure_ai_analysis").select("recs").eq("client_id", client_id).maybeSingle();
        if (row) await sb.from("structure_ai_analysis").update({ recs: [...(row.recs || []), rec] }).eq("client_id", client_id);
        else await sb.from("structure_ai_analysis").insert({ client_id, recs: [rec], date_from: from, date_to: to, stage: "chat" });
        proposed.push(rec.key);
        return { added: true, key: rec.key, note: "ההמלצה נוספה לרשימת ההמלצות; המשתמש יכול לקבל/לדחות אותה שם." };
      }
      return { error: "כלי לא מוכר" };
    };


    // One recommendation in full detail: the internal links to add (from → to, anchor, quoted text or a new
    // sentence), better titles/meta descriptions for its pages, and the heading outline of each content page.
    if (body.action === "rec_details") {
      const rec = ((analysisRow?.recs || []) as any[]).find((r) => r.key === String(body.rec_key || "")) || body.rec;
      if (!rec) return errorResponse("ההמלצה לא נמצאה", 404);
      const hubs: any[] = analysisRow?.hierarchy?.hubs || [];
      const hub = hubs.find((h) => h.name === rec.hub);
      const recKws: string[] = ((rec.keywords || []).length ? rec.keywords : rec.mention_keywords || []).filter((k: string) => byKw.has(k));
      const targetUrls = [...new Set([...(rec.pages || []), ...(rec.actions || []).map((a: any) => a.page_url)].filter(Boolean))] as string[];
      const newTitle = rec.new_page_title || ((rec.actions || []).some((a: any) => !a.page_url) ? "עמוד חדש" : "");
      const cand = new Set<string>();
      for (const u of targetUrls) cand.add(norm(u));
      if (hub) for (const u of [hub.page_url, ...(hub.children || []).map((c: any) => c.page_url)]) if (u) cand.add(norm(u));
      for (const k of recKws) for (const r of byKw.get(k)!.pages.slice(0, 2)) cand.add(norm(r.page));
      [...byPage.entries()].sort((a, b) => b[1].reduce((s, r) => s + r.impressions, 0) - a[1].reduce((s, r) => s + r.impressions, 0))
        .slice(0, 4).forEach(([k]) => cand.add(k));
      const pageBlock = (k: string) => {
        const c = crawlByUrl.get(k); const url = c?.url || pageUrl.get(pageId.get(k) || "") || k;
        const rs = (byPage.get(k) || []).slice().sort((a, b) => b.impressions - a.impressions);
        return `--- ${idOf(url)} ${decodePath(url)}${isService(url) ? " (★ עמוד שירות ראשי)" : ""} ---\n` +
          `title היום: ${c?.title || "—"} | meta היום: ${c?.meta_description || "—"} | H1: ${c?.h1 || "—"} | ${rs.reduce((s, r) => s + r.impressions, 0)} חשיפות | עדיפות לקישורים נכנסים: ${linkPriority(url)}\n` +
          `מדורג על: ${rs.slice(0, 10).map((r) => `${r.term} (מיקום ${r.position}, ${r.impressions} חשיפות)`).join("; ") || "—"}\n` +
          (elemText(c) ? `[${elemText(c)}]\n` : "") +
          `טקסט: ${c?.content_text ? String(c.content_text).slice(0, 2500) : "לא נסרק"}`;
      };
      const ask =
        `ההמלצה שאושרה לטיפול: "${rec.title}" (${rec.type}).\n${rec.explanation || ""}\n` +
        (rec.considerations?.why ? `בשורה התחתונה: ${rec.considerations.why}\n` : "") +
        `מילות המפתח: ${recKws.map((k) => { const a = byKw.get(k)!; return `${k} (${a.impressions} חשיפות${a.pages[0] ? `, היום מדורג ${idOf(a.pages[0].page)} במיקום ${a.pages[0].position}` : ""})`; }).join("; ") || "—"}\n` +
        `שיוך המילים: ${(rec.actions || []).map((a: any) => `${a.keyword} → ${a.page_url ? idOf(a.page_url) : `עמוד חדש "${newTitle}"`}`).join("; ") || "—"}\n` +
        (hub ? `עמוד האב של ההמלצה: "${hub.name}" ${hub.page_url ? idOf(hub.page_url) : `(עמוד חדש "${hub.new_title}")`}; עמודי הבן: ${(hub.children || []).map((c: any) => `${c.name} ${c.page_url ? idOf(c.page_url) : `(חדש "${c.new_title}")`}`).join(", ") || "—"}\n` : "") +
        `\nעמודים רלוונטיים (טקסט מהסריקה):\n${[...cand].slice(0, 10).map(pageBlock).join("\n\n")}\n\n` +
        (rec.bridge
          ? "שים לב — זו המלצת 'אזכור וקישור': עמוד השירות לא מתחרה על המילים האלה. בחלק 1 החזר רק שני קישורים: מעמוד השירות אל העמוד הייעודי (אם אין בעמוד השירות משפט מתאים — כתוב ב-new_text פסקה קצרה וטבעית של 2–3 משפטים שמזכירה את הנושא וכוללת את טקסט הקישור), ומהעמוד הייעודי חזרה אל עמוד השירות עם שם השירות כטקסט הקישור. " +
            "בחלק 2 ו-3: אל תכניס את המילים האלה ל-title או ל-H1 של עמוד השירות; כותרת, תיאור ומבנה כותרות — רק לעמוד הייעודי.\n\n"
          : "") +
        "המשימה — שלושה חלקים:\n" +
        "1. קישורים פנימיים שכדאי להוסיף באתר כדי לחזק את העמודים של ההמלצה, לפי חוקי הקידום: " +
        "קשר מעמודים חזקים ורלוונטיים (חשיפות גבוהות, נושא קרוב) אל העמוד שמחזקים; עמוד בן ↔ עמוד האב שלו; עמודי שירות (★) הם היעד המועדף לקישורים ממאמרים, ומילת שירות כעוגן מפנה תמיד לעמוד השירות ולא למאמר;עמוד שמאחדים/מעבירים ממנו מילה — מקשר לעמוד היעד עם המילה כעוגן; " +
        "טקסט העוגן = מילת היעד של עמוד היעד או וריאציה טבעית שלה, ולעולם לא אותו עוגן לשני עמודים שונים (זה יוצר קניבליזציה); לא לקשר עמוד לעצמו; קישור אחד לכל זוג עמודים; עדיף קישור בתוך פסקה על פני תפריט/פוטר. " +
        "לכל קישור: אם בטקסט של העמוד היוצא יש משפט קיים שאפשר להפוך בו מילים לקישור — העתק אותו מילה במילה ל-existing_text (רק משפט שבאמת מופיע בטקסט למעלה). אם אין — כתוב ב-new_text משפט קצר וטבעי להוספה לעמוד היוצא, שכולל את העוגן. " +
        "כשעמוד היעד עוד לא קיים (עמוד חדש) — to = \"new\". עד 8 קישורים, החשובים ביותר קודם, ורק קישורים טבעיים שגולש אמיתי היה רוצה ללחוץ עליהם — אם אין קשר הגיוני בין העמודים, החזר פחות. רוב הקישורים צריכים להיכנס אל עמודים עם עדיפות גבוהה לקישורים נכנסים (מצוינת ליד כל עמוד). מעמוד שירות ראשי (★) יוצאים לכל היותר שני קישורים, ורק כאלה שעוזרים לגולש להבין או לסמוך — אם אין כזה, אל תוציא ממנו קישור.\n" +
        "2. כותרת (title) ותיאור מטא לכל עמוד של ההמלצה (קיים וחדש): התאמה מדויקת לכוונת הגולש, מילת המפתח הראשית בתחילת הכותרת, הבטחה/יתרון ברור שמגדיל הקלקות. title עד 60 תווים, meta 140–155 תווים עם קריאה לפעולה. אם הקיים כבר טוב — אל תציע לשנות אותו.\n" +
        "3. מבנה כותרות (H1/H2/H3) לכל עמוד תוכן שצריך לכתוב או לשכתב בהמלצה (עמוד חדש, או עמוד קיים שמחזקים), שעונה על כוונת המשתמש ומשלב את המילים; ומה העמוד חייב לכלול. כשהעמוד הוא עמוד שירות ראשי (★) — בנה את המבנה לפי 'תפקידו של עמוד שירות ראשי' שלמעלה, ואל תכניס ל-H1 שלו מילים שנקבע להן 'אזכור וקישור'.\n\n" +
        'החזר JSON בלבד: {"links":[{"reason":"<למה הקישור, משפט אחד>","from":"<מזהה העמוד היוצא>","to":"<מזהה עמוד היעד או new>","anchor":"<טקסט העוגן>","existing_text":"<משפט קיים מילה במילה או ריק>","new_text":"<משפט להוספה או ריק>"}],' +
        '"meta":[{"page":"<מזהה או new>","new_title":"<כותרת>","new_meta":"<תיאור>","why":"<למה זה מתאים לכוונה ויביא יותר הקלקות>"}],' +
        '"outlines":[{"page":"<מזהה או new>","h1":"<H1>","sections":[{"h2":"<H2>","h3":["<H3>"]}],"must_include":["<מה חייב להיות בעמוד>"]}]}. ' +
        "בטקסט כתוב נתיבי עמודים ולא מזהים.";
      // Two calls in parallel (links | titles + outlines), and the response is kept alive while they run:
      // one call for all three parts took longer than the platform's 150s idle limit.
      return keepAliveJson(async () => {
      const [r1, r2] = await Promise.all([
        callWithRetry(ask + "\n\nבתשובה הזו החזר רק את חלק 1 (links). meta ו-outlines — מערכים ריקים.", 6000),
        callWithRetry(ask + "\n\nבתשובה הזו החזר רק את חלקים 2 ו-3 (meta ו-outlines). links — מערך ריק.", 7000),
      ]);
      const rawLinks = textOf(r1), raw = textOf(r2);
      const resp = { stop_reason: `${r1.stop_reason}/${r2.stop_reason}` };
      const pageOf = (p: unknown) => { const s = String(p || "").trim(); return !s || s.toLowerCase() === "new" ? null : resolve(s); };
      const label = (u: string | null) => (u ? decodePath(u) : `עמוד חדש: ${newTitle || "עמוד חדש"}`);
      // Every link is checked against the real page text: a "quoted" sentence that isn't on the page (or doesn't
      // contain the anchor) becomes a sentence to add; one anchor never points at two pages; one link per page pair.
      const flat = (t: string) => String(t || "").replace(/[\s ]+/g, " ").replace(/["'״׳“”‘’]/g, "").trim().toLowerCase();
      const anchorTo = new Map<string, string>();
      const svcOut = new Map<string, number>();
      const pairs = new Set<string>();
      const links = parseObj(rawLinks, "links").map((l: any) => {
        const from = pageOf(l.from), toU = pageOf(l.to);
        const anchor = String(l.anchor || "").trim();
        let existing = unId(l.existing_text || "").trim(), fresh = unId(l.new_text || "").trim();
        const pageText = from ? flat(crawlByUrl.get(norm(from))?.content_text || "") : "";
        if (existing && !(pageText.includes(flat(existing)) && flat(existing).includes(flat(anchor)))) { if (!fresh) fresh = existing; existing = ""; }
        if (fresh && !flat(fresh).includes(flat(anchor))) fresh = `${fresh} (טקסט הקישור: ${anchor})`;
        return { reason: unId(l.reason || ""), from_url: from, from_label: label(from), to_url: toU, to_label: label(toU), anchor, existing_text: existing, new_text: existing ? "" : fresh, to_service: isService(toU) };
      }).filter((l: any) => l.from_url && l.anchor && (l.existing_text || l.new_text) && norm(l.from_url) !== norm(l.to_url || ""))
        .filter((l: any) => {
          const tk = l.to_url ? norm(l.to_url) : "new", ak = flat(l.anchor), pk = `${norm(l.from_url)}>${tk}`;
          if (pairs.has(pk) || (anchorTo.has(ak) && anchorTo.get(ak) !== tk)) return false;
          pairs.add(pk); anchorTo.set(ak, tk); return true;
        })
        .filter((l: any) => {
          if (!isService(l.from_url)) return true;
          const k = norm(l.from_url); const n = svcOut.get(k) || 0;
          if (n >= 2) return false;
          svcOut.set(k, n + 1); return true;
        });
      const meta = parseObj(raw, "meta").map((m: any) => {
        const u = pageOf(m.page); const c = u ? crawlByUrl.get(norm(u)) : null;
        return { page_url: u, page_label: label(u), current_title: c?.title || "", current_meta: c?.meta_description || "", new_title: String(m.new_title || "").trim(), new_meta: String(m.new_meta || "").trim(), why: unId(m.why || "") };
      }).filter((m: any) => (m.new_title && m.new_title !== m.current_title) || (m.new_meta && m.new_meta !== m.current_meta));
      const outlines = parseObj(raw, "outlines").map((o: any) => {
        const u = pageOf(o.page);
        return { page_url: u, page_label: label(u), h1: String(o.h1 || ""), sections: (Array.isArray(o.sections) ? o.sections : []).map((s: any) => ({ h2: String(s.h2 || ""), h3: (Array.isArray(s.h3) ? s.h3 : []).map(String) })).filter((s: any) => s.h2), must_include: (Array.isArray(o.must_include) ? o.must_include : []).map((x: any) => unId(String(x))) };
      }).filter((o: any) => o.h1 || o.sections.length);
      const details = { links, meta, outlines, at: new Date().toISOString() };
      // Keep it on the recommendation so it's generated once.
      if (analysisRow?.recs?.some((r: any) => r.key === rec.key)) {
        // One statement, so recommendations prepared in parallel don't overwrite each other.
        const { error: se } = await sb.rpc("set_structure_rec_details", { p_client_id: client_id, p_key: rec.key, p_details: details });
        if (se) throw se;
      }
      return { details, stop: resp.stop_reason };
      });
    }

    if (analyze) {
      // Staged, exhaustive analysis (each stage is its own request, orchestrated by the UI):
      //   map       → every keyword into exactly one intent cluster (nothing skipped)
      //   hierarchy → the site map: hubs (parent pages) → children, with alternatives weighed
      //   recs      → per hub (or "SITE"): concrete recommendations with structured considerations
      const stage = String(body.stage || "map");
      const { data: cur } = await sb.from("structure_ai_analysis").select("*").eq("client_id", client_id).maybeSingle();

      if (stage === "map") {
        const listed = kws.slice(0, MAX_KW_IN_SNAPSHOT).map((k) => k.term);
        const ask =
          `שלב 1 — מיפוי מלא. סווג את כל ${listed.length} מילות המפתח שבנתונים לקבוצות לפי כוונת משתמש. כל מילה חייבת להופיע בדיוק בקבוצה אחת — אל תדלג על אף מילה. ` +
          "קבוצה = מילים שמשתמש שמחפש אותן מצפה לאותה תשובה/אותו עמוד (אותו צורך, אותו מוצר/שירות, אותו שלב במסע). מילים כלליות (גג) וממוקדות (למשל לפי גודל/דגם) — בקבוצות נפרדות. " +
          'מילים שלא רלוונטיות לעסק בכלל (שירות/מוצר שהעסק לא מציע, מותג אחר, חיפוש לא קשור) — שים בקבוצה מיוחדת עם id "C_IRR" ושם "לא רלוונטיות לעסק", ולא בקבוצות האחרות. בספק — המילה רלוונטית. ' +
          'החזר JSON בלבד: {"clusters":[{"id":"C1","name":"<שם קצר לקבוצה>","intent":"<משפט אחד: מי מחפש ומה הוא רוצה>","stage":"מידע|השוואה|רכישה|ניווט","keywords":["<מילה בדיוק כפי שהיא בנתונים>"]}]}';
        const resp = await callWithRetry(ask, 14000);
        const parsed = parseObj(textOf(resp), "clusters");
        const used = new Set<string>();
        const clusters = parsed.map((c: any, i: number) => {
          const keywords = [...new Set((c.keywords || []).map(realKw).filter((k: string | null) => k && !used.has(k)))] as string[];
          keywords.forEach((k) => used.add(k));
          const irr = String(c.id || "") === "C_IRR";
          return { id: String(c.id || `C${i + 1}`), name: irr ? "לא רלוונטיות לעסק" : String(c.name || ""), intent: String(c.intent || ""), stage: String(c.stage || ""), keywords };
        }).filter((c: any) => c.keywords.length);
        const missing = listed.filter((k) => !used.has(k));
        if (missing.length) clusters.push({ id: "C_OTHER", name: "לא סווגו", intent: "מילים שה-AI לא שייך לקבוצה — כדאי לבדוק ידנית", stage: "", keywords: missing });
        const map = { clusters, total: kws.length, mapped: used.size, missing: missing.length, stop: resp.stop_reason, scan_date: scanDate };
        await sb.from("structure_ai_analysis").upsert({ client_id, map, hierarchy: null, recs: [], service_kws: null, stage: "map", date_from: from, date_to: to, created_at: new Date().toISOString(), debug: null });
        return jsonResponse({ map });
      }

      const clusters: any[] = cur?.map?.clusters || [];
      for (const c of clusters) clusterName.set(c.id, `קבוצת ${c.name}`);
      const clusterText = (c: any) => `${c.id} "${c.name}" (${c.stage || "—"}) — ${c.intent}\n  מילים: ${c.keywords.map((k: string) => { const a = byKw.get(k); return a ? `${k} [ח${a.impressions}${a.pages[0] ? `, ${idOf(a.pages[0].page)} מ${a.pages[0].position}` : ""}${a.pages.length > 1 ? `, ${a.pages.length} עמודים` : ""}]` : k; }).join("; ")}`;

      // Stage 2 — one main service page: which keywords should compete on it. Covers what the page ranks for
      // today, its existing targets, and a few service keywords it doesn't rank for yet. Only a recommendation:
      // the team decides keyword by keyword in the UI.
      if (stage === "service_kws") {
        if (!clusters.length) return errorResponse("חסר שלב המיפוי — הרץ ניתוח מחדש", 400);
        const want = String(body.page || "");
        const target = servicePages.find((u) => pathKey(u) === pathKey(want));
        if (!target) return errorResponse("העמוד אינו ברשימת עמודי השירות הראשיים", 400);
        const pk = norm(target);
        const clusterOf = new Map<string, any>();
        for (const c of clusters) for (const k of c.keywords) clusterOf.set(k, c);
        const source = new Map<string, string>();
        for (const r of byPage.get(pk) || []) source.set(r.term, "ranking");
        for (const t of targets || []) if (t.page_url && norm(t.page_url) === pk && byKw.has(t.keyword) && !source.has(t.keyword)) source.set(t.keyword, "target");
        const list = [...source.keys()].map((k) => byKw.get(k)).filter((k): k is KwAgg => !!k && clusterOf.get(k.term)?.id !== "C_IRR")
          .sort((a, b) => b.impressions - a.impressions).slice(0, 60);
        const MODES = ["assign", "mention", "none"];
        const groupInfo = new Map<string, { name: string; stage: string; intent: string; size: number; impressions: number; others: string }>();
        for (const c of clusters) {
          const ks: KwAgg[] = c.keywords.map((x: string) => byKw.get(x)).filter(Boolean);
          const perPage = new Map<string, number>();
          for (const k of ks) { const t = k.pages[0]; if (t && norm(t.page) !== pk) perPage.set(t.page, (perPage.get(t.page) || 0) + t.impressions); }
          const others = [...perPage.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([u, n]) => `${idOf(u)} ${decodePath(u)}${isService(u) ? " ★" : ""} (ח${n})`).join(", ");
          groupInfo.set(c.id, { name: String(c.name || ""), stage: String(c.stage || ""), intent: String(c.intent || ""), size: ks.length, impressions: ks.reduce((s, x) => s + x.impressions, 0), others });
        }
        const item = (k: KwAgg, mode: string, reason: string, src: string, unsure = false) => {
          const own = k.pages.find((r) => norm(r.page) === pk); const top = k.pages[0];
          const g = groupInfo.get(clusterOf.get(k.term)?.id);
          return {
            keyword: k.term, impressions: k.impressions, position: own ? own.position : null, page_impressions: own ? own.impressions : 0,
            best_page: top ? top.page : null, best_position: top ? top.position : (k.file?.position ?? null),
            keep: mode === "assign", mode, unsure, reason: unId(reason).slice(0, 600), source: src,
            group: g?.name || "", group_size: g?.size || 0, group_impressions: g?.impressions || 0,
          };
        };
        const line = (k: KwAgg, i: number) => {
          const own = k.pages.find((r) => norm(r.page) === pk); const top = k.pages[0]; const c = clusterOf.get(k.term);
          return `${i}. ${k.term} | סה"כ ח${k.impressions} | בעמוד הזה: ${own ? `מ${own.position} ח${own.impressions}${own.impressions < 10 ? " (מדגם קטן — המיקום לא אמין)" : ""}` : "לא מדורג"} | העמוד המוביל היום: ${top ? `${idOf(top.page)} מ${top.position}` : "—"}` +
            `${k.pages.length > 1 ? ` | ${k.pages.length} עמודים מדורגים` : ""}${c ? ` | קבוצה: ${c.id}` : ""}`;
        };
        const usedGroups = [...new Set(list.map((k) => clusterOf.get(k.term)?.id).filter(Boolean))] as string[];
        const groupLines = usedGroups.map((id) => {
          const g = groupInfo.get(id)!;
          return `${id} "${g.name}" (${g.stage || "—"}) — ${g.intent} | ${g.size} מילים, ח${g.impressions} בסך הכול | עמודים אחרים שמדורגים על הקבוצה: ${g.others || "אין"}`;
        });
        const c0 = crawlByUrl.get(pk);
        const ask =
          `שלב 2 — מילות היעד של עמוד שירות ראשי. עמוד השירות: ${idOf(target)} = ${decodePath(target)}${c0?.h1 || c0?.title ? ` ("${c0.h1 || c0.title}")` : ""}.\n` +
          `שאר עמודי השירות של העסק: ${servicePages.filter((u) => u !== target).map((u) => `${idOf(u)} ${decodePath(u)}`).join(", ") || "—"}.\n` +
          (c0?.content_text ? `תוכן העמוד (מהסריקה):\n${String(c0.content_text).slice(0, 5000)}\n\n` : "") +
          "המטרה: לקבוע לכל מילה מה התפקיד שלה בעמוד השירות הזה. לכל מילה יש באתר עמוד אחד שמתחרה עליה; עמוד אחר יכול רק להזכיר אותה ולקשר אליו. לא כל מילה שהעמוד מדורג עליה צריכה להישאר בו: עמוד שירות חזק הוא עמוד ממוקד. שלוש אפשרויות:\n" +
          "assign = לשייך לעמוד השירות. כוונת שירות/רכישה של השירות הזה (שם השירות, מחיר, חברה/איש מקצוע, הזמנת השירות). המילה נכנסת לכותרת, ל-H1 ולתוכן והעמוד מתחרה עליה — גם אם היום מאמר או עמוד אחר מדורג עליה טוב יותר.\n" +
          "mention = אזכור וקישור. הנושא קשור ישירות לשירות, אבל המחפש רוצה מידע, דוגמה, כלי או מדריך (מה זה, איך עושים, דוגמה, אקסל, טופס להורדה). עמוד ייעודי — מאמר/מדריך קיים או עמוד חדש — יתחרה עליה, ובעמוד השירות תהיה רק פסקה קצרה שמזכירה את הנושא ומקשרת אליו. " +
          "בחר כך רק כשהאזכור באמת עוזר למי ששוקל להזמין את השירות (מבין מושג, רואה דוגמה, מקבל אמון). מעמוד שירות יוצאים מעט קישורים: לכל היותר 3–4 נושאים (קבוצות) שונים בעמוד אחד, החשובים ביותר; לשאר — none.\n" +
          "none = לא לשייך. מילה של שירות אחר (ראה שאר עמודי השירות), נושא שלא שייך לעמוד, או כוונת מידע שאזכור שלה לא יועיל לקורא של עמוד השירות. היא תשובץ בהמשך לעמוד אחר לפי כוונת המשתמש.\n" +
          "איך מכריעים — שלוש שאלות לכל מילה: (1) כוונה: האם מי שמחפש אותה יהיה מרוצה מעמוד שמוכר את השירות? " +
          "(2) קבוצה: כמה מילים וחשיפות יש בקבוצת הכוונה שלה, והאם כבר יש באתר עמוד אחר שמדורג עליה (ראה 'קבוצות הכוונה' למטה). קבוצה גדולה מצדיקה עמוד ייעודי; מילה בודדת עם מעט חשיפות עדיף לשלב בעמוד קיים. " +
          "(3) מיקום: מילה שעמוד השירות מדורג עליה במקומות 1–3 היא נכס — אל תוציא אותה ממנו אלא אם הכוונה שונה בבירור, וכתוב את הסיכון בנימוק. מיקום 8–20 עם כוונה שלא מתאימה מרמז שגוגל לא רואה בעמוד השירות תשובה טובה למילה. " +
          "מיקום שמבוסס על פחות מ-10 חשיפות של העמוד (מסומן 'מדגם קטן') אינו מיקום אמיתי: אל תכתוב שהעמוד 'כבר מדורג' על המילה ואל תבסס עליו החלטה — התייחס לעמוד המוביל היום ולחשיפות שלו. כשאתה מצטט מיקום בנימוק, כתוב של איזה עמוד הוא. " +
          "זהירות בקביעת כוונה: לפני שאתה קובע 'כוונת מידע', בדוק אם המילה מתארת פעולה שהעסק עצמו מבצע עבור לקוחות (למשל 'ניהול…', 'פיקוח…', 'הכנת…', 'בדיקת…'). מילה כזו יכולה להיות חיפוש של שירות גם כשמאמר מדורג עליה היום: מאמר שמדורג טוב לא מוכיח שהכוונה היא מידע — ייתכן שפשוט אין באתר עמוד שירות טוב לנושא. " +
          "אין לך גישה לתוצאות החיפוש של גוגל, ולכן כששתי הכוונות אפשריות אל תכריע בביטחון: החזר sure=false, כתוב בנימוק ששתי הכוונות אפשריות ומה מטה לכל כיוון, ואם זה שירות שהעסק מציע בחר assign או mention (לא none). " +
          "היה עקבי: מילים מאותה קבוצת כוונה מקבלות בדרך כלל אותה החלטה.\n\n" +
          (groupLines.length ? `קבוצות הכוונה של המילים שברשימה:\n${groupLines.join("\n")}\n\n` : "") +
          (list.length ? `המילים לבדיקה (העמוד מדורג עליהן היום או שהן נקבעו לו כיעד):\n${list.map(line).join("\n")}\n\n` : "העמוד לא מדורג היום על אף מילה ואין לו מילות יעד.\n\n") +
          "לכל מילה ברשימה החזר mode (assign / mention / none) ונימוק (reason): משפט עד שניים, עד 30 מילים, במילים פשוטות, שמסביר את הבחירה — מה כוונת המחפש, מה אומרים המיקום והחשיפות, ואם המילה לא נשארת בעמוד השירות: לאן היא הולכת (נתיב של עמוד קיים, או 'עמוד חדש על…'). בלי קיצורים כמו ח/מ ובלי מזהים כמו P8 או C4 — כתוב נתיב עמוד ושם קבוצה. " +
          "בנוסף, ב-add: עד 8 מילים מתוך הנתונים שאינן ברשימה (העמוד עוד לא מדורג עליהן) אבל הן מילות שירות מובהקות של העמוד הזה שכדאי שיתחרה עליהן — בדיוק כפי שהן כתובות בנתונים.\n" +
          'החזר JSON בלבד: {"items":[{"i":0,"mode":"assign","sure":true,"reason":"<נימוק>"}],"add":[{"keyword":"<מילה>","reason":"<נימוק>"}]}';
        const resp = await callWithRetry(ask, 8000);
        const text = textOf(resp);
        const answers = parseObj(text, "items");
        const adds = (() => { try { const j = extractJson(text); return Array.isArray(j?.add) ? j.add : []; } catch { return []; } })();
        const got = new Map<number, any>();
        for (const a of answers) { const i = parseInt(a?.i); if (i >= 0 && i < list.length && !got.has(i)) got.set(i, a); }
        const modeOf = (a: any) => (MODES.includes(String(a?.mode)) ? String(a.mode) : a?.keep === true ? "assign" : "none");
        const items = list.map((k, i) => {
          const a = got.get(i);
          return a ? item(k, modeOf(a), String(a.reason || ""), source.get(k.term) || "ranking", a.sure === false)
            : item(k, "none", "המערכת לא החזירה המלצה למילה הזו — החלט ידנית.", source.get(k.term) || "ranking");
        });
        const have = new Set(list.map((k) => k.term));
        for (const a of adds.slice(0, 8)) {
          const k = realKw(a?.keyword); const agg = k ? byKw.get(k) : null;
          if (!agg || have.has(agg.term) || clusterOf.get(agg.term)?.id === "C_IRR") continue;
          have.add(agg.term);
          items.push(item(agg, "assign", String(a.reason || ""), "suggested"));
        }
        return jsonResponse({ page: { url: target, title: c0?.h1 || c0?.title || decodePath(target), items }, stop: resp.stop_reason });
      }

      if (stage === "hierarchy") {
        if (!clusters.length) return errorResponse("חסר שלב המיפוי — הרץ ניתוח מחדש", 400);
        const ask =
          "שלב 2 — מפת אתר היררכית. על בסיס קבוצות הכוונה למטה, הנתונים ותוכן העמודים, בנה את המבנה האידיאלי של האתר: עמודי אב (hub / עמוד עוגן) ומתחתם עמודי בן. " +
          "לכל קבוצה קבע לאיזה עמוד היא שייכת — עמוד קיים (לפי מזהה) או עמוד חדש. כל קבוצה חייבת להופיע פעם אחת במפה. " +
          "כשיש יותר מדרך סבירה אחת (למשל: להשתמש בעמוד קיים חזק כעמוד אב מול לפתוח עמוד אב חדש וממוקד) — פרט את החלופות עם יתרונות וחסרונות וסמן את המומלצת. " +
          "שקול: מילים שכבר מדורגות הן נכס (סיכון בהזזה), עומק קליקים, קישוריות פנימית, וערך עסקי.\n" +
          (servicePages.length
            ? `חובה — עמודי השירות הראשיים (★): ${servicePages.map((u) => idOf(u)).join(", ")}. ` +
              "כל אחד מהם חייב להיות עמוד אב (hub) במפה, של קבוצות הכוונה של השירות שלו — כולל קבוצות עם כוונת שירות/רכישה שמאמר או עמוד הבית מדורגים עליהן היום. " +
              "מאמרים ומדריכים באותו נושא הם עמודי הבן שלו. מאמר לא יהיה עמוד אב מעל עמוד שירות, ועמוד שירות לא יהיה עמוד בן. אל תאגד עמודי שירות כבנים תחת עמוד רשימת השירותים הכללי. " +
              "עמוד שירות שאין לו קבוצה מתאימה — עדיין עמוד אב עם clusters ריק, וכתוב ב-why אילו מילים חסרות לו.\n" +
              (svcConfirmed
                ? `מילות היעד שהצוות קבע לכל עמוד שירות: ${servicePages.map((u) => `${idOf(u)}: ${assignedOf(u).join(", ") || "לא נקבעו"}`).join(" ; ")}. ` +
                  "קבוצת כוונה שעיקר המילים שלה הן מילות יעד של עמוד שירות — שייכת לעמוד האב הזה עצמו. קבוצה שהמילים שלה לא נקבעו לעמוד שירות לא חייבת לשבת על עמוד השירות: שבץ אותה לפי כוונת המשתמש — כעמוד בן שלו (מאמר/מדריך קיים או עמוד חדש) או תחת עמוד אב אחר.\n"
                  + (mentions.size
                    ? `מילים שהצוות קבע להן "אזכור וקישור": ${servicePages.filter((u) => mentionsOf(u).length).map((u) => `${idOf(u)}: ${mentionsOf(u).join(", ")}`).join(" ; ")}. ` +
                      "קבוצת כוונה שעיקר המילים שלה ברשימה הזו לא יושבת על עמוד השירות עצמו: שבץ אותה כעמוד בן שלו — עמוד קיים שמתאים לכוונה (מאמר/מדריך) או עמוד חדש — כי עמוד השירות רק יזכיר את הנושא ויקשר אליו.\n"
                    : "")
                : "")
            : "") +
          "\n" +
          `קבוצות הכוונה:\n${clusters.filter((c) => c.id !== "C_IRR").map(clusterText).join("\n")}\n\n` +
          'החזר JSON בלבד: {"hubs":[{"id":"H1","name":"<שם עמוד האב>","page":"<מזהה עמוד קיים או new>","new_title":"<רק אם new>","clusters":["C1"],"why":"<למה זה עמוד האב — בקצרה, עם נתונים>",' +
          '"children":[{"name":"<שם עמוד הבן>","page":"<מזהה או new>","new_title":"<רק אם new>","clusters":["C2"],"why":"<למה>"}],' +
          '"alternatives":[{"option":"<חלופה>","pros":"<יתרונות>","cons":"<חסרונות>","recommended":true}]}],"notes":"<הערות כלליות על המבנה, במרקדאון קצר>"}';
        const resp = await callWithRetry(ask, 12000);
        const j = (() => { try { return extractJson(textOf(resp)); } catch { return null; } })();
        if (!j?.hubs) return errorResponse("ה-AI לא החזיר מפת אתר תקינה — נסה שוב", 502);
        const fixPage = (p: any) => (String(p || "").toLowerCase() === "new" ? null : resolve(p));
        let hubs: any[] = (j.hubs || []).map((h: any, i: number) => ({
          id: String(h.id || `H${i + 1}`), name: unId(h.name), page_url: fixPage(h.page), new_title: h.new_title || "", clusters: h.clusters || [], why: unId(h.why || ""),
          children: (h.children || []).map((c: any) => ({ name: unId(c.name), page_url: fixPage(c.page), new_title: c.new_title || "", clusters: c.clusters || [], why: unId(c.why || "") })),
          alternatives: (h.alternatives || []).map((a: any) => ({ option: unId(a.option), pros: unId(a.pros || ""), cons: unId(a.cons || ""), recommended: !!a.recommended })),
        }));
        // Safety net for the service-pages rule: a service page listed as a child becomes a parent page of its own
        // groups; one that is missing from the map is added. Each intent group stays in one place only.
        const validCl = new Set(clusters.map((c: any) => c.id));
        const seenCl = new Set<string>();
        const own = (ids: any[]) => (Array.isArray(ids) ? ids : []).map(String).filter((id) => validCl.has(id) && id !== "C_IRR" && !seenCl.has(id) && (seenCl.add(id), true));
        const promoted: any[] = [];
        for (const h of hubs) {
          h.clusters = own(h.clusters);
          const keep: any[] = [];
          for (const c of h.children) {
            c.clusters = own(c.clusters);
            if (c.page_url && isService(c.page_url) && norm(c.page_url) !== norm(h.page_url || "")) promoted.push(c); else keep.push(c);
          }
          h.children = keep;
        }
        const hubOf = (u: string) => hubs.find((h) => h.page_url && norm(h.page_url) === norm(u));
        for (const c of promoted) {
          const ex = hubOf(c.page_url);
          if (ex) ex.clusters.push(...c.clusters);
          else hubs.push({ id: "", name: c.name, page_url: c.page_url, new_title: "", clusters: c.clusters, why: c.why, children: [], alternatives: [] });
        }
        for (const u of servicePages) {
          if (hubOf(u)) continue;
          const c = crawlByUrl.get(norm(u));
          hubs.push({ id: "", name: c?.h1 || c?.title || decodePath(u), page_url: u, new_title: "", clusters: [], why: "עמוד שירות ראשי של העסק שאין לו עדיין קבוצת מילים משלו בנתוני החיפוש — צריך לקבוע לו מילות יעד ולחזק אותו.", children: [], alternatives: [] });
        }
        // "אזכור וקישור" safety net: a group that sits directly on a service page although the team gave that page none
        // of its keywords (and marked some "mention") gets a page of its own under the service page.
        if (mentions.size) {
          for (const h of hubs) {
            if (!h.page_url || !isService(h.page_url)) continue;
            const stay: string[] = [];
            for (const id of h.clusters) {
              const c = clusters.find((x: any) => x.id === id);
              const ks: string[] = c?.keywords || [];
              const nAssign = ks.filter((k) => { const u = assigned.get(k); return !!u && norm(u) === norm(h.page_url); }).length;
              const nMention = ks.filter((k) => { const u = mentions.get(k); return !!u && norm(u) === norm(h.page_url); }).length;
              if (c && nAssign === 0 && nMention > 0) {
                h.children.push({ name: c.name, page_url: null, new_title: c.name, clusters: [id], why: "קבעתם למילים של הקבוצה הזו \"אזכור וקישור\": עמוד השירות רק מזכיר את הנושא ומקשר, ולכן הקבוצה צריכה עמוד משלה. בהמלצות ייקבע אם עמוד קיים מתאים לה או שצריך עמוד חדש." });
              } else stay.push(id);
            }
            h.clusters = stay;
          }
        }
        // Groups the AI left out of the map stay visible instead of disappearing.
        const leftover = clusters.filter((c: any) => c.id !== "C_IRR" && !seenCl.has(c.id)).map((c: any) => c.id);
        if (leftover.length) hubs.push({ id: "", name: "קבוצות שלא שובצו במפה", page_url: null, new_title: "", clusters: leftover, why: "ה-AI לא שיבץ את הקבוצות האלה לעמוד — כדאי לבדוק ידנית.", children: [], alternatives: [], unplaced: true });
        // Service pages first, stable ids.
        hubs = [...hubs.filter((h) => isService(h.page_url)), ...hubs.filter((h) => !isService(h.page_url))]
          .map((h, i) => ({ ...h, id: `H${i + 1}`, service: isService(h.page_url) }));
        const hierarchy = { hubs, notes: unId(j.notes || "") };
        await sb.from("structure_ai_analysis").update({ hierarchy, stage: "hierarchy" }).eq("client_id", client_id);
        return jsonResponse({ hierarchy });
      }

      if (stage === "recs") {
        const hubs: any[] = cur?.hierarchy?.hubs || [];
        const hubId = String(body.hub_id || "");
        const [baseId, partStr] = hubId.split(".");
        const part = partStr == null ? null : Number(partStr);
        const hub = hubs.find((h) => h.id === baseId);
        if (!hub && hubId !== "SITE") return errorResponse("עמוד אב לא נמצא", 400);
        const pageRef = (u: string | null, t: string) => (u ? idOf(u) : `עמוד חדש "${t}"`);
        // The page that owns a "mention" keyword according to the site map (null = the map left its group on the service page itself).
        const clusterIdOf = new Map<string, string>();
        for (const c of clusters) for (const k of c.keywords) clusterIdOf.set(k, c.id);
        const mentionOwner = (k: string, home: string): { url: string | null; title: string } | null => {
          const id = clusterIdOf.get(k); if (!id) return null;
          for (const h of hubs) {
            for (const n of [h, ...(h.children || [])]) {
              if (!(n.clusters || []).includes(id)) continue;
              if (n.unplaced || (n.page_url && norm(n.page_url) === norm(home))) return null;
              return { url: n.page_url || null, title: n.page_url ? "" : String(n.new_title || n.name || "עמוד חדש") };
            }
          }
          return null;
        };
        let scope: string;
        if (hub) {
          const cl = (ids: string[]) => clusters.filter((c) => ids.includes(c.id));
          const kids = part == null ? hub.children : hub.children.slice(part * CHILDREN_PER_PART, (part + 1) * CHILDREN_PER_PART);
          const withHub = part == null || part === 0;
          scope =
            (hub.unplaced
              ? "קבוצות מילים שלא שובצו לאף עמוד במפה — קבע לכל קבוצה עמוד קיים מתאים (עדיף עמוד שירות ★ כשהכוונה היא שירות) או עמוד חדש.\n"
              : `עמוד אב: "${hub.name}" → ${pageRef(hub.page_url, hub.new_title)}${isService(hub.page_url) ? " (★ עמוד שירות ראשי)" : ""}. למה: ${hub.why}\n`) +
            (withHub ? `קבוצות של עמוד האב:\n${cl(hub.clusters).map(clusterText).join("\n")}\n`
              : `(חלק ${part! + 1} של עמוד האב: התמקד רק בעמודי הבן שלמטה ובקשר שלהם לעמוד האב. עמוד האב עצמו נותח בחלק אחר)\n`) +
            kids.map((c: any) => `עמוד בן: "${c.name}" → ${pageRef(c.page_url, c.new_title)}. למה: ${c.why}\n${cl(c.clusters).map(clusterText).join("\n")}`).join("\n") +
            (isService(hub.page_url) && withHub
              ? svcConfirmed
              ? "\nעמוד האב הזה הוא עמוד שירות ראשי (עמוד כסף). " +
                (assignedOf(hub.page_url).length
                  ? `מילות היעד שהצוות קבע לו: ${assignedOf(hub.page_url).map((k) => { const a = byKw.get(k); return a ? `${k} [ח${a.impressions}${a.pages[0] ? `, ${idOf(a.pages[0].page)} מ${a.pages[0].position}` : ""}]` : k; }).join("; ")}. ` +
                    "חובה לכלול המלצה אחת לפחות שמחזקת את עמוד השירות על המילים האלה (ב-actions: כל מילת יעד → העמוד הזה): מה חסר בתוכן שלו מול כוונת מי שמחפש את השירות (לפי הטקסט המלא שלמעלה), ואילו עמודים צריכים לקשר אליו ובאיזה טקסט קישור. אם עמוד אחר מדורג היום טוב ממנו על מילת יעד — מחזקים את עמוד השירות וממקדים את העמוד האחר בכוונה שלו. "
                  : "הצוות לא קבע לו מילות יעד — כתוב המלצה מסוג site_strategy (העמוד ב-pages) שמסבירה מה חסר כדי שיהיה לו מיקוד. ") +
                (mentionsOf(hub.page_url).length
                  ? `מילים שהצוות קבע להן "אזכור וקישור" בעמוד השירות הזה: ${mentionsOf(hub.page_url).map((k) => { const a = byKw.get(k); const o = mentionOwner(k, hub.page_url); return `${k}${a ? ` [ח${a.impressions}]` : ""} → ${o ? pageRef(o.url, o.title) : "עוד אין לה עמוד במפה"}`; }).join("; ")}. ` +
                    "עמוד השירות לא מתחרה על המילים האלה: אל תכניס אותן לכותרת (title) או ל-H1 שלו, וב-actions היעד שלהן הוא העמוד הייעודי (עמוד בן קיים או new) ולעולם לא עמוד השירות. למילה שעוד אין לה עמוד במפה — קבע עמוד קיים שמתאים לכוונה, או עמוד חדש שמרכז את כל המילים מאותה כוונה. " +
                    "ההנחיה להוסיף בעמוד השירות פסקה וקישור נוצרת אוטומטית כהמלצה נפרדת — אל תכתוב אותה בעצמך. "
                  : "") +
                "שאר המילים שבקבוצות (שלא נקבעו לעמוד השירות): שייך אותן לפי כוונת המשתמש לעמוד המתאים ביותר — עמוד בן קיים, מאמר או עמוד חדש — ולא לעמוד השירות עצמו, אלא אם ברור שזו בדיוק כוונת השירות.\n"
              : "\nעמוד האב הזה הוא עמוד שירות ראשי (עמוד כסף). חובה לכלול המלצה אחת לפחות שמחזקת את עמוד השירות עצמו: אילו מילים מרכזים בו, מה חסר בתוכן שלו מול כוונת מי שמחפש את השירות (לפי הטקסט המלא שלמעלה), ואילו מאמרים צריכים לקשר אליו ובאיזה טקסט קישור. " +
                "אם מאמר או עמוד הבית מדורגים היום טוב ממנו על מילת השירות — לא מעבירים את המילה אליהם: מחזקים את עמוד השירות וממקדים את המאמר בכוונת המידע. אם אין לעמוד קבוצת מילים — כתוב המלצה מסוג site_strategy עם העמוד ב-pages.\n"
              : "") +
            (hub.alternatives?.length ? `\nחלופות שנשקלו: ${hub.alternatives.map((a: any) => `${a.recommended ? "[מומלץ] " : ""}${a.option} (+ ${a.pros} / − ${a.cons})`).join(" | ")}` : "");
        } else {
          scope = `המלצות ברמת האתר כולו, על בסיס מפת האתר:\n${hubs.map((h) => `- ${h.name} → ${pageRef(h.page_url, h.new_title)}; בנים: ${h.children.map((c: any) => `${c.name} → ${pageRef(c.page_url, c.new_title)}`).join(", ") || "—"}`).join("\n")}\nהערות מבנה: ${cur?.hierarchy?.notes || "—"}\n` +
            "התמקד רק במה שלא שייך לעמוד אב אחד: קישוריות פנימית בין עמודי האב (ובמיוחד אל עמודי השירות ★), תפריט וניווט, עמודים כפולים או כתובות שגויות, ועמודים שאינם במפה. " +
            "כל ההמלצות כאן מסוג site_strategy בלבד, בלי שיוך מילים (actions ריק) — שיוך מילים וקניבליזציה כבר טופלו בעמודי האב, אל תחזור עליהם. עד 5 המלצות, המשמעותיות ביותר; אם אין מה להוסיף — החזר רשימה ריקה.";
        }
        // The pages this unit is about: their full text + elements, so recommendations match what is really on them.
        const scopeKws = new Set<string>();
        const scopePages = new Set<string>();
        if (hub) {
          const kids = part == null ? hub.children : hub.children.slice(part * CHILDREN_PER_PART, (part + 1) * CHILDREN_PER_PART);
          const ids = [...((part == null || part === 0) ? hub.clusters : []), ...kids.flatMap((c: any) => c.clusters)];
          for (const c of clusters.filter((c) => ids.includes(c.id))) for (const k of c.keywords) scopeKws.add(k);
          if (svcConfirmed) {
            // A keyword the team set for a service page is handled only in that page's own unit.
            for (const k of [...scopeKws]) { const home = assigned.get(k); if (home && norm(home) !== norm(hub.page_url || "")) scopeKws.delete(k); }
            if (part == null || part === 0) for (const k of assignedOf(hub.page_url)) scopeKws.add(k);
          }
          for (const u of [hub.page_url, ...kids.map((c: any) => c.page_url)]) if (u) scopePages.add(norm(u));
          for (const k of scopeKws) { const a = byKw.get(k); if (a?.pages[0]) scopePages.add(norm(a.pages[0].page)); }
        }
        const fullPages = [...scopePages].slice(0, 8).map((k) => crawlByUrl.get(k)).filter(Boolean)
          .map((p: any) => `--- ${idOf(p.url)} ${decodePath(p.url)} ---\n${elemText(p) ? `[${elemText(p)}]\n` : ""}${String(p.content_text || "אין טקסט").slice(0, 5000)}`);
        const existing: string[] = Array.isArray(body.existing) ? body.existing.slice(0, 80) : [];
        const ask =
          (fullPages.length ? `תוכן מלא של העמודים הרלוונטיים (מהסריקה):\n${fullPages.join("\n\n")}\n\n` : "") +
          (hub ? "המלץ רק על מילות המפתח של הקבוצות שלמטה (מילים של עמודי אב אחרים מטופלות בנפרד — אל תכלול אותן).\n" : "") +
          (existing.length ? `המלצות שכבר נכתבו לעמודי האב — אל תחזור עליהן, רק מה שחוצה עמודי אב:\n${existing.map((t) => `- ${t}`).join("\n")}\n\n` : "") +
          "שלב 3 — המלצות. השווה את המבנה המומלץ למצב הקיים (איזה עמוד מדורג היום על כל מילה, החלטות יעד קיימות, תוכן העמודים) והמלץ מה לעשות בפועל. " +
          "כל מילה מופיעה בהמלצה אחת לכל היותר. אל תמליץ על מה שכבר מתקיים או שכבר אושר. היה תמציתי: עד 8 המלצות, ובכל שדה טקסט רק מה שחשוב להחלטה. " +
          "סוגים: same_intent (ריכוז מילים באותו עמוד), cannibalization (כמה עמודים מתחרים), relocate (מילה מדורגת שמתאימה יותר לעמוד אחר), unassigned (שיוך מילים בלי יעד), new_page (עמוד חדש), site_strategy (מבנה/קישוריות/איחוד).\n\n" +
          `${scope}\n\n` +
          'החזר JSON בלבד: {"recs":[{"type":"<אחד מהסוגים>","title":"<כותרת קצרה>","summary":"<משפט-שניים שמתחיל בפעולה בשפה פשוטה (\"צריך ליצור עמוד חדש…\" / \"לחזק את העמוד…\" / \"להעביר את…\") ואז למה, עם מספרי חשיפות ומיקום>",' +
          '"considerations":{"facts":["<עובדה אחת קצרה במילים מלאות + מה היא אומרת, למשל: \"«כתב כמויות»: 192 חשיפות, העמוד /a/ במיקום 3.2 — כבר בעמוד הראשון בגוגל\">"],"intent":"<מה כוונת המשתמש ולמה המילים שייכות יחד/לחוד>","options":[{"option":"<דרך פעולה>","pros":"<יתרונות>","cons":"<חסרונות>","chosen":true}],"risks":"<סיכונים ואיך לצמצם אותם>","why":"<בשורה התחתונה, 1-2 משפטים פשוטים: מה עושים ולמה זו הדרך הנכונה>"},' +
          '"keywords":["<מילים מדויקות>"],"pages":["<מזהי עמודים>"],"actions":[{"keyword":"<מילה>","target":"<מזהה עמוד היעד או new>"}],"extra_steps":"<צעדים נוספים כרשימה במרקדאון>","new_page_title":"<אם יש עמוד חדש>","priority":"high|medium|low"}]}. ' +
          "בטקסט החופשי כתוב נתיבי עמודים (לא מזהים), השתמש ב-**הדגשה** ובשורות נפרדות כשיש כמה נקודות.";
        const resp = await callWithRetry(ask, 7000);
        const stamp = Date.now().toString(36);
        const recs = parseObj(textOf(resp), "recs").map((r: any, i: number) => normalizeRec(r, `${hubId}-${stamp}-${i}`, hub ? hub.name : "ברמת האתר"))
          // A hub's recommendations stay inside its own keyword groups; site-wide ones carry no keyword moves.
          .map((r: any) => (hub ? { ...r, keywords: r.keywords.filter((k: string) => scopeKws.has(k)), actions: r.actions.filter((a: any) => scopeKws.has(a.keyword)) } : { ...r, type: "site_strategy", keywords: [], actions: [] }))
          // Confirmed service keywords: whatever the model answered, such a keyword goes to its service page.
          .map((r: any) => {
            if (!svcConfirmed) return r;
            // "אזכור וקישור": such a keyword is never targeted at its service page — it goes to the page that owns it.
            const dropped: string[] = [];
            const fixed = r.actions.map((a: any) => {
              const home = assigned.get(a.keyword);
              if (home) return { keyword: a.keyword, page_url: home, intent: "strengthen" };
              const mh = mentions.get(a.keyword);
              if (mh && a.page_url && norm(a.page_url) === norm(mh)) {
                const o = mentionOwner(a.keyword, mh);
                if (o) return { keyword: a.keyword, page_url: o.url, intent: o.url ? "strengthen" : "new_page" };
                if (r.new_page_title) return { keyword: a.keyword, page_url: null, intent: "new_page" };
                dropped.push(a.keyword); return null;
              }
              return a;
            }).filter(Boolean);
            const extra = r.keywords.filter((k: string) => assigned.has(k) && !fixed.some((a: any) => a.keyword === k)).map((k: string) => ({ keyword: k, page_url: assigned.get(k)!, intent: "strengthen" }));
            const actions = [...fixed, ...extra];
            return { ...r, actions, keywords: r.keywords.filter((k: string) => !dropped.includes(k)), pages: [...new Set([...r.pages, ...actions.map((a: any) => a.page_url).filter(Boolean)])] };
          })
          // Guard (only before the team chose service keywords): a keyword that lives on a service page is never moved onto a non-service page.
          .map((r: any) => {
            if (svcConfirmed) return r;
            const bad = (a: any) => {
              const cur = byKw.get(a.keyword)?.pages[0]?.page; const t = targetByKw.get(a.keyword)?.page_url;
              const home = cur && isService(cur) ? cur : t && isService(t) ? t : null;
              return !!home && !!a.page_url && !isService(a.page_url) && norm(a.page_url) !== norm(home);
            };
            const dropped: string[] = r.actions.filter(bad).map((a: any) => a.keyword);
            return dropped.length ? { ...r, actions: r.actions.filter((a: any) => !bad(a)), keywords: r.keywords.filter((k: string) => !dropped.includes(k)), _guard: true } : r;
          })
          .filter((r: any) => !(r._guard && r.keywords.length === 0)) // the whole point of it was the blocked move
          .map(({ _guard, ...r }: any) => r)
          .map((r: any) => (r.keywords.length === 0 && r.type !== "site_strategy" && r.pages.length ? { ...r, type: "site_strategy" } : r))
          .filter((r: any) => r.title.trim() && (r.keywords.length > 0 || r.type === "site_strategy"));
        // Every keyword the team set for this service page appears in the results, even if the model skipped it.
        if (svcConfirmed && hub && hub.page_url && (part == null || part === 0)) {
          const covered = new Set(recs.flatMap((r: any) => r.keywords));
          const missing = assignedOf(hub.page_url).filter((k) => !covered.has(k));
          if (missing.length) {
            const home = hub.page_url as string;
            const facts = missing.slice(0, 12).map((k) => {
              const a = byKw.get(k)!; const top = a.pages[0]; const own = a.pages.find((r) => norm(r.page) === norm(home));
              const where = !top ? "אף עמוד באתר עוד לא מדורג עליה"
                : own && top === own ? `עמוד השירות כבר מדורג עליה במיקום ממוצע ${own.position}`
                : `היום מדורג עליה ${decodePath(top.page)} במיקום ממוצע ${top.position}${own ? `, ועמוד השירות במיקום ${own.position}` : ", ועמוד השירות עוד לא מדורג"}`;
              return `«${k}»: ${a.impressions} חשיפות. ${where}.`;
            });
            recs.push({
              key: `${hubId}-${stamp}-svc`, type: "same_intent", hub: hub.name,
              title: `לחזק את עמוד השירות "${hub.name}" במילות היעד שנקבעו לו`,
              explanation: `לחזק את העמוד ${decodePath(home)} על ${missing.length === 1 ? "מילת היעד" : `${missing.length} מילות היעד`} שקבעתם לו: לוודא שהן מופיעות בכותרת, בכותרות המשנה ובתוכן, ושעמודים קשורים באתר מקשרים אליו עם המילים האלה כטקסט הקישור.`,
              considerations: {
                facts, intent: "מילים עם כוונת שירות: מי שמחפש אותן רוצה את השירות עצמו, ולכן הן שייכות לעמוד השירות.",
                options: [], risks: "אם עמוד אחר מדורג היום על אחת המילים — לא מוחקים אותו ולא מפנים אותו: ממקדים אותו בכוונה שלו ומוסיפים ממנו קישור לעמוד השירות.",
                why: "אלה המילים שקבעתם שיתחרו על עמוד השירות הזה.",
              },
              extra_steps: "", new_page_title: "", priority: "high", keywords: missing, pages: [home],
              actions: missing.map((k) => ({ keyword: k, page_url: home, intent: "strengthen" })),
            });
          }
        }
        // "אזכור וקישור": one extra recommendation per owner page — the paragraph + link to add on the service page.
        // Built from the team's choice and the site map (not by the model), so it always matches both.
        if (svcConfirmed && hub && hub.page_url && isService(hub.page_url) && (part == null || part === 0)) {
          const home = hub.page_url as string;
          const groups = new Map<string, { url: string | null; title: string; unknown: boolean; kws: string[] }>();
          for (const k of mentionsOf(home)) {
            let o: { url: string | null; title: string } | null = null;
            for (const r of recs as any[]) {
              const a = (r.actions || []).find((x: any) => x.keyword === k);
              if (a && !(a.page_url && norm(a.page_url) === norm(home))) { o = { url: a.page_url || null, title: a.page_url ? "" : String(r.new_page_title || "עמוד חדש") }; break; }
            }
            o = o || mentionOwner(k, home);
            const gk = !o ? "?" : o.url ? norm(o.url) : `new:${o.title}`;
            const g = groups.get(gk) || { url: o?.url ?? null, title: o?.title || "", unknown: !o, kws: [] };
            g.kws.push(k); groups.set(gk, g);
          }
          let n = 0;
          for (const g of groups.values()) {
            const ownerLabel = g.unknown ? "העמוד הייעודי של המילים האלה (עוד לא נקבע במפת האתר)" : g.url ? `העמוד ${decodePath(g.url)}` : `העמוד החדש "${g.title}"`;
            const shown = g.kws.slice(0, 6).map((k) => `«${k}»`).join(", ") + (g.kws.length > 6 ? ` ועוד ${g.kws.length - 6}` : "");
            const facts = g.kws.slice(0, 12).map((k) => {
              const a = byKw.get(k)!; const top = a.pages[0]; const own = a.pages.find((r) => norm(r.page) === norm(home));
              const where = !top ? "אף עמוד באתר עוד לא מדורג עליה"
                : own && top === own ? `היום מדורג עליה עמוד השירות עצמו, במיקום ממוצע ${own.position}`
                : `היום מדורג עליה ${decodePath(top.page)} במיקום ממוצע ${top.position}${own ? `, ועמוד השירות במיקום ${own.position}` : ""}`;
              return `«${k}»: ${a.impressions} חשיפות. ${where}.`;
            });
            const first = g.unknown ? "קודם קובעים איזה עמוד מתחרה על המילים האלה (עמוד קיים שמתאים לכוונה או עמוד חדש), ומעלים אותו."
              : g.url ? `לוודא ש-${decodePath(g.url)} עונה היטב על המילים האלה (כותרת, כותרות משנה ותוכן), ולחזק אותו אם צריך.`
              : `קודם כותבים ומעלים את העמוד החדש "${g.title}". את הקישור מוסיפים רק אחרי שהוא באוויר.`;
            recs.push({
              key: `${hubId}-${stamp}-m${n++}`, type: "site_strategy", hub: hub.name, bridge: true,
              title: `בעמוד השירות "${hub.name}": פסקה וקישור אל ${g.unknown ? "עמוד ייעודי" : g.url ? decodePath(g.url) : `העמוד החדש "${g.title}"`}`,
              explanation: `להוסיף בעמוד ${decodePath(home)} פסקה קצרה (או להרחיב פסקה קיימת) שמזכירה את ${shown}, ולקשר ממנה אל ${ownerLabel}. עמוד השירות לא מתחרה על המילים האלה: הן לא נכנסות לכותרת העמוד ולא ל-H1, רק לכותרת משנה או לגוף הטקסט.`,
              considerations: {
                facts,
                intent: "מי שמחפש את המילים האלה רוצה מידע, דוגמה או כלי, ולא להזמין שירות. לכן עמוד ייעודי עונה עליהן, ועמוד השירות רק מפנה אליו את מי שרוצה להעמיק.",
                options: [],
                risks: "אם עמוד השירות מדורג היום על אחת המילים, המיקום שלו עליה עשוי לרדת עד שהעמוד הייעודי יתפוס את מקומו. לכן לא מוחקים תוכן קיים מעמוד השירות, ומוסיפים את הקישור רק כשהעמוד הייעודי באוויר.",
                why: "זו ההחלטה שקבעתם (\"אזכור וקישור\"): קישור אחד, טבעי, שעוזר לגולש להבין את הנושא ומחזק את האמון בעסק, בלי לטשטש את המיקוד של עמוד השירות.",
              },
              extra_steps: [
                `1. ${first}`,
                "2. בעמוד השירות: פסקה של 2–4 משפטים במקום שבו הנושא עולה באופן טבעי (לא בתחתית העמוד ולא ברשימת קישורים). הקישור יוצא מתוך המשפט, והמילה עצמה היא טקסט הקישור.",
                "3. מהעמוד הייעודי: קישור חזרה לעמוד השירות, עם שם השירות כטקסט הקישור והנעה לפעולה.",
                "4. לא מוסיפים מעמוד השירות קישורים נוספים לאותו נושא.",
              ].join("\n"),
              new_page_title: !g.unknown && !g.url ? g.title : "", priority: "medium", keywords: [], mention_keywords: g.kws,
              pages: [home, ...(g.url ? [g.url] : [])], actions: [],
            });
          }
        }
        return jsonResponse({ recs, stop: resp.stop_reason });
      }
      return errorResponse("stage לא מוכר", 400);
    }

    const messages: Message[] = convo.slice(-16).map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "") }));
    let reply = "";
    for (let iter = 0; iter < 6; iter++) {
      const resp = await callClaude({ model: DEFAULT_MODEL, max_tokens: 4000, system, tools: [...TOOLS, ...CHAT_TOOLS], messages });
      messages.push({ role: "assistant", content: resp.content });
      if (resp.stop_reason !== "tool_use") {
        reply = resp.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
        break;
      }
      const results: any[] = [];
      for (const b of resp.content) {
        if (b.type !== "tool_use") continue;
        results.push({ type: "tool_result", tool_use_id: (b as any).id, content: JSON.stringify(await runTool((b as any).name, (b as any).input || {})) });
      }
      messages.push({ role: "user", content: results });
    }
    reply = unId(reply);
    return jsonResponse({ reply: reply || "לא הצלחתי להגיע לתשובה מלאה — נסה לנסח את השאלה אחרת.", proposed, stats: { keywords: kws.length, pages: pageUrl.size } });
  } catch (e) {
    console.error(e);
    return errorResponse((e as Error).message, 500);
  }
});
