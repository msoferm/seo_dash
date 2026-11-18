/**
 * Auto-blog engine. Two paths:
 *  - Semi-automatic (default): proposeForClient() suggests a topic + rationale; the team
 *    approves; approveProposal() writes & publishes the approved topic.
 *  - Full-auto: publishForClient() picks a topic and publishes in one step.
 * Topic is chosen from GSC opportunities + ZEFO rank data; articles follow the per-client
 * blog_instructions; published to WordPress with a featured image + SEO title/meta.
 */
import { callClaude, callClaudeLong, DEFAULT_MODEL, textOf } from "./anthropic.ts";

function ymd(d: Date): string { return d.toISOString().slice(0, 10); }
function normalizeSite(u: string): string {
  let s = (u || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  return s;
}
function basicAuth(user: string, pass: string): string { return "Basic " + btoa(`${user}:${pass}`); }

export interface PublishResult { title: string; url: string; status: string; keyword: string; image?: boolean; preview?: string; body?: string; excerpt?: string }
export interface ProposalResult { keyword: string; title: string; reason: string }

// ---------- topic selection ----------
async function pickTopic(sb: any, clientId: number): Promise<{ keyword: string; related: string[]; stats: string } | null> {
  const to = ymd(new Date());
  const from = ymd(new Date(Date.now() - 90 * 86400000));
  const [{ data: opps }, { data: recent }, { data: zefo }, { data: kw }] = await Promise.all([
    sb.rpc("gsc_query_opportunities", { p_client_id: clientId, p_from: from, p_to: to }),
    sb.from("blog_posts").select("keyword").eq("client_id", clientId).order("created_at", { ascending: false }).limit(60),
    sb.from("zefo_keywords").select("keyword, ranking, local_searches, difficulty").eq("client_id", clientId).order("local_searches", { ascending: false, nullsFirst: false }).limit(60),
    sb.from("keywords").select("term, monthly_searches").eq("client_id", clientId).order("monthly_searches", { ascending: false }).limit(40),
  ]);
  const used = new Set((recent || []).map((r: any) => (r.keyword || "").trim()).filter(Boolean));

  const scored = new Map<string, number>();
  const meta = new Map<string, string>();
  for (const o of (opps || []) as any[]) {
    if (o.position >= 6 && o.position <= 40 && o.impressions >= 15) {
      const t = (o.term || "").trim();
      if (t && !used.has(t)) { scored.set(t, Math.max(scored.get(t) || 0, o.impressions * 2)); meta.set(t, `GSC: ${o.impressions} חשיפות במיקום ${o.position}`); }
    }
  }
  for (const z of (zefo || []) as any[]) {
    const vol = z.local_searches || 0;
    if (vol < 10) continue;
    const t = (z.keyword || "").trim();
    if (!t || used.has(t)) continue;
    const posBonus = z.ranking && z.ranking >= 4 && z.ranking <= 30 ? 1.6 : 1;
    const diffPenalty = z.difficulty && z.difficulty > 60 ? 0.6 : 1;
    const score = vol * posBonus * diffPenalty;
    if (score > (scored.get(t) || 0)) { scored.set(t, score); meta.set(t, `ZEFO: ${vol} חיפושים חודשיים${z.ranking ? `, מיקום נוכחי ${z.ranking}` : ", לא מדורג"}${z.difficulty ? `, קושי ${z.difficulty}` : ""}`); }
  }
  for (const k of (kw || []) as any[]) {
    const t = (k.term || "").trim();
    if (!t || used.has(t)) continue;
    const score = (k.monthly_searches || 0) * 0.5;
    if (score > (scored.get(t) || 0)) { scored.set(t, score); meta.set(t, `נפח חיפוש ${k.monthly_searches}`); }
  }

  const keyword = [...scored.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!keyword) return null;
  const related = ((zefo || []) as any[])
    .filter((z) => z.keyword && z.keyword !== keyword && (z.local_searches || 0) > 0)
    .slice(0, 15)
    .map((z) => `${z.keyword}${z.local_searches ? ` (${z.local_searches} חיפושים${z.ranking ? `, מיקום ${z.ranking}` : ""})` : ""}`);
  return { keyword, related, stats: meta.get(keyword) || "" };
}

// ---------- propose (semi-auto step 1) ----------
export async function proposeForClient(sb: any, clientId: number): Promise<ProposalResult> {
  const { data: client } = await sb.from("clients").select("*").eq("id", clientId).maybeSingle();
  if (!client) throw new Error("לקוח לא נמצא");
  const topic = await pickTopic(sb, clientId);
  if (!topic) throw new Error("אין נושא זמין להצעה — הוסף מילות מפתח / סנכרן GSC ו-ZEFO");
  const { data: cw } = await sb.from("client_wordpress").select("blog_instructions").eq("client_id", clientId).maybeSingle();
  const instructions = (cw?.blog_instructions || "").trim();

  const system =
    "אתה יועץ SEO שמציע נושא למאמר בלוג ומסביר בקצרה למה. בהינתן מילת המפתח והנתונים, החזר בפורמט המדויק (בלי טקסט נוסף):\n" +
    "TITLE: <כותרת מוצעת למאמר>\n" +
    "REASON: <2-4 משפטים: למה כדאי לכתוב על זה עכשיו (לפי הנתונים) ומה המאמר יכסה>";
  const userMsg =
    `עסק: ${client.name} (${client.domain}). ${client.notes ? "הערות: " + client.notes + ". " : ""}` +
    (instructions ? `הנחיות הצוות: ${instructions}. ` : "") +
    `מילת מפתח יעד: "${topic.keyword}". נתוני הזדמנות: ${topic.stats}.`;

  const resp = await callClaude({ model: DEFAULT_MODEL, max_tokens: 800, system, messages: [{ role: "user", content: userMsg }] });
  // A cut-off article is never published.
  if (resp.stop_reason === "max_tokens") throw new Error("המאמר יצא ארוך מדי ונחתך באמצע, ולכן לא פורסם. בחר כמות מילים קטנה יותר ונסה שוב.");
  const text = textOf(resp);
  const title = (text.match(/TITLE:\s*(.+)/)?.[1] || topic.keyword).trim();
  const reasonBody = (text.match(/REASON:\s*([\s\S]+)$/)?.[1] || "").trim();
  const reason = `נבחר לפי: ${topic.stats}.\n${reasonBody}`;

  const { error } = await sb.from("blog_posts").insert({ client_id: clientId, keyword: topic.keyword, title, reason, status: "proposed" });
  if (error) throw new Error(error.message);
  return { keyword: topic.keyword, title, reason };
}

// ---------- write + publish a specific keyword ----------
// Fetch a web source and reduce it to plain-ish text for use as reference material.
async function fetchSourceText(url: string): Promise<string> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36" } });
    if (!res.ok) return "";
    let html = await res.text();
    html = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ");
    const text = html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
    return text.slice(0, 3000);
  } catch { return ""; }
}

export interface InternalLink { url: string; anchor?: string }

/** The approved recommendation's writing guide (recommendations.brief) as text for the writer. */
export function guideText(g: any): string {
  if (!g) return "";
  const L: string[] = [];
  const add = (t: string, v: unknown) => { const s = String(v || "").trim(); if (s) L.push(`## ${t}\n${s}`); };
  add("סוג העבודה", g.kind === "rewrite" ? `שכתוב וחיזוק של העמוד הקיים ${g.page_label || g.target_url || ""} — כתוב את התוכן המלא והמשופר של העמוד` : g.kind === "new_page" ? `עמוד/מאמר חדש: ${g.page_label || ""}` : g.kind);
  add("מה עושים ולמה", [g.summary, g.why ? `בשורה התחתונה: ${g.why}` : ""].filter(Boolean).join("\n"));
  add("מה המחפשים רוצים (כוונת המשתמש)", g.intent);
  if (Array.isArray(g.keywords) && g.keywords.length) add("מילות מפתח לשלב (הראשונה היא הראשית)", g.keywords.map((k: any) => `- ${k.term} (${k.impressions || 0} חשיפות${k.position ? `, מיקום היום ${k.position}` : ""})`).join("\n"));
  if (g.outline) {
    const o = g.outline;
    add("מבנה הכותרות (חובה לבנות את המאמר לפיו)", [o.h1 ? `H1: ${o.h1}` : "", ...(o.sections || []).map((x: any) => `H2: ${x.h2}${(x.h3 || []).length ? `\n${x.h3.map((h: string) => `  H3: ${h}`).join("\n")}` : ""}`)].filter(Boolean).join("\n"));
    if ((o.must_include || []).length) add("העמוד חייב לכלול", o.must_include.map((m: string) => `- ${m}`).join("\n"));
  }
  if (g.meta?.new_title || g.meta?.new_meta) add("כותרת SEO ותיאור מטא מומלצים", `TITLE: ${g.meta.new_title || ""}\nMETA: ${g.meta.new_meta || ""}`);
  if ((g.links_out || []).length) add("קישורים פנימיים לשלב בתוך המאמר", g.links_out.map((l: any) => `- "${l.anchor}" → ${l.to_url || l.to_label} (${l.reason})`).join("\n"));
  if ((g.links_in || []).length) add("עמודים שיקשרו לעמוד הזה (לידיעה — כדי שהמאמר יענה על מה שהם מבטיחים)", g.links_in.map((l: any) => `- מ${l.from_label} על "${l.anchor}"`).join("\n"));
  add("צעדים נוספים", g.extra_steps);
  add("כוונת המשתמש של הקבוצה (מפורט)", String(g.intent_detail || "").slice(0, 4000));
  add("סיכונים להימנע מהם", g.risks);
  add("הערת הצוות באישור ההמלצה", g.note);
  return L.join("\n\n");
}

export async function writeAndPublish(sb: any, clientId: number, keyword: string, opts: { proposalId?: number; dryRun?: boolean; modification?: string; sources?: string[]; internalLinks?: InternalLink[]; brief?: any; words?: number; forceDraft?: boolean } = {}): Promise<PublishResult> {
  const startedAt = Date.now();
  const { data: client } = await sb.from("clients").select("*").eq("id", clientId).maybeSingle();
  if (!client) throw new Error("לקוח לא נמצא");
  const { data: cw } = await sb.from("client_wordpress").select("*").eq("client_id", clientId).maybeSingle();
  // Publishing requires a WordPress connection. The `enabled` flag governs ONLY the weekly
  // automation (the cron selects enabled clients itself) — manual publish/approve works regardless.
  if (!opts.dryRun && !cw) throw new Error("הלקוח לא מחובר ל-WordPress");
  const { data: zefo } = await sb.from("zefo_keywords").select("keyword, ranking, local_searches").eq("client_id", clientId).order("local_searches", { ascending: false, nullsFirst: false }).limit(30);
  const related = ((zefo || []) as any[]).filter((z) => z.keyword && z.keyword !== keyword && (z.local_searches || 0) > 0).slice(0, 15)
    .map((z) => `${z.keyword}${z.local_searches ? ` (${z.local_searches} חיפושים${z.ranking ? `, מיקום ${z.ranking}` : ""})` : ""}`);
  const instructions = (cw?.blog_instructions || "").trim();

  // Part 2/3: if this keyword has a target page, weave in its secondary keywords and honor the
  // saved user-intent analysis (who the reader is + what the page must deliver).
  let secondaryKws: string[] = [];
  let intentConclusions = "";
  try {
    const { data: kt } = await sb.from("keyword_targets").select("page_url").eq("client_id", clientId).eq("keyword", keyword).maybeSingle();
    if (kt?.page_url) {
      const { data: pk } = await sb.from("page_keywords").select("keyword").eq("client_id", clientId).eq("page_url", kt.page_url);
      secondaryKws = [...new Set(((pk || []) as any[]).map((r) => r.keyword).filter((k) => k && k !== keyword))].slice(0, 10);
      const { data: pi } = await sb.from("page_intent").select("conclusions, intent_analysis").eq("client_id", clientId).eq("page_url", kt.page_url).maybeSingle();
      intentConclusions = ((pi?.conclusions || pi?.intent_analysis || "") as string).trim().slice(0, 1200);
    }
  } catch (_e) { /* optional */ }
  const secondaryRule = secondaryKws.length ? "שלב באופן טבעי גם את ביטויי המשנה שהוגדרו לעמוד (ראה רשימה למטה) — כותרות משנה/פסקאות סביבם, בלי לפגוע במיקוד של מילת המפתח הראשית. " : "";
  const intentRule = intentConclusions ? "כבד את ניתוח כוונת המשתמש שסופק למטה — כתוב בדיוק למי שמחפש את הביטוי, וענה על הצורך והחששות שלו. " : "";

  // Reference sources (#5c): fetch each URL the user attached and require the writer to draw on them.
  const sourceUrls = (opts.sources || []).filter((u) => typeof u === "string" && /^https?:\/\//i.test(u)).slice(0, 5);
  let sourcesBlock = "";
  if (sourceUrls.length) {
    const fetched = await Promise.all(sourceUrls.map(async (u) => ({ u, t: await fetchSourceText(u) })));
    const usable = fetched.filter((f) => f.t.length > 80);
    if (usable.length) {
      sourcesBlock = usable.map((f, i) => `מקור ${i + 1} (${f.u}):\n${f.t}`).join("\n\n");
    }
  }
  const hasSources = sourcesBlock.length > 0;
  const guide = guideText(opts.brief);
  // A rewrite starts from the page as it is today: its facts, services and prices must survive.
  let currentPage = "";
  const rewriteUrl: string | null = opts.brief?.kind === "rewrite" ? (opts.brief.target_url || null) : null;
  if (rewriteUrl) {
    try {
      const key = (u: string) => { try { return decodeURIComponent(String(u || "")).replace(/\/+$/, "").toLowerCase(); } catch { return String(u || "").replace(/\/+$/, "").toLowerCase(); } };
      const { data: pg } = await sb.from("pages").select("url, title, h1, content_text").eq("client_id", clientId).not("content_text", "is", null);
      const hit = ((pg || []) as any[]).find((p) => key(p.url) === key(rewriteUrl));
      if (hit?.content_text) currentPage = `כותרת: ${hit.h1 || hit.title || ""}\n${String(hit.content_text).slice(0, 14000)}`;
    } catch (_e) { /* optional */ }
    if (!currentPage) { try { currentPage = (await fetchSourceText(rewriteUrl)).slice(0, 14000); } catch (_e) { /* optional */ } }
    if (currentPage.length < 200) throw new Error("לא הצלחתי לקרוא את התוכן הנוכחי של העמוד שמשכתבים, ולכן לא כתבתי (שכתוב בלי התוכן הקיים עלול לאבד מידע). הרץ סריקת דפי אתר ונסה שוב.");
  }
  const lengthRule = opts.words && opts.words > 0
    ? `אורך: כ-${opts.words} מילים (פלוס-מינוס 10%) — זו דרישה מחייבת, והיא גוברת על היקף מדריך הכתיבה והתוכן הקיים: אם יש יותר חומר ממה שנכנס באורך הזה, בחר את החשוב ביותר וקצר, אל תחרוג. `
    : hasSources
    ? (opts.modification && opts.modification.trim()
        ? "אורך: מאמר מקיף אך תמציתי יחסית, 700-1000 מילים, תוך ניצול הרעיונות מהמקורות. "
        : "אורך: מאמר סופר-איכותי, מעמיק ומקיף, 1100-1600 מילים, עם כיסוי רחב של הנושא. ")
    : "600-900 מילים. ";

  // #1b: internal links are now OPT-IN. The writer links ONLY to pages the user explicitly
  // chose (with their exact URLs) — and adds no internal links at all otherwise.
  // The guide's internal links (to existing pages) are always woven in, plus any the user picked.
  const guideLinks: InternalLink[] = ((opts.brief?.links_out || []) as any[]).filter((l) => l?.to_url).map((l) => ({ url: l.to_url, anchor: l.anchor }));
  const internalLinks = [...guideLinks, ...(opts.internalLinks || [])].filter((l, i, a) => a.findIndex((x) => x.url === l.url) === i).filter((l) => l && typeof l.url === "string" && /^https?:\/\//i.test(l.url)).slice(0, 8);
  const linksRule = internalLinks.length
    ? "שלב במאמר בדיוק את הקישורים הפנימיים הבאים — ורק אותם. עגן כל קישור על טקסט עוגן טבעי ורלוונטי בתוך המשפט, והשתמש בכתובת ה-URL המדויקת כפי שסופקה. אל תמציא קישורים פנימיים אחרים ואל תקשר לעמוד הבית. "
    : "אל תוסיף קישורים פנימיים כלל (אלא אם סופקו במפורש למטה). ";
  const internalLinksBlock = internalLinks.length
    ? internalLinks.map((l) => `- ${l.anchor ? `עוגן מועדף "${l.anchor}" → ` : ""}${l.url}`).join("\n")
    : "";

  const system =
    "אתה כותב תוכן SEO מקצועי בעברית לבלוג עסקי. כתוב מאמר איכותי, מקורי ומועיל סביב מילת המפתח — כותרת ממוקדת-SEO, מבנה H2/H3, פסקאות ורשימות. " + lengthRule +
    "שלב את מילת המפתח באופן טבעי ושזור מונחים קשורים מהרשימה שסופקה. אל תמציא עובדות/מספרים/מחירים שאינך יכול לאמת. " +
    secondaryRule + intentRule +
    (currentPage ? "זהו שכתוב של עמוד קיים: שמור על כל העובדות, השירותים, המחירים, פרטי הקשר והנקודות הייחודיות שמופיעים בתוכן הנוכחי (למטה) — אל תשמיט ואל תמציא; שפר ניסוח, מבנה ועומק, והוסף את מה שחסר לפי המדריך. " : "") +
    (guide ? "חובה: עקוב אחרי מדריך הכתיבה שסופק למטה — מבנה הכותרות (H1/H2/H3), מילות המפתח, כוונת המשתמש, מה העמוד חייב לכלול, הקישורים הפנימיים והכותרת/תיאור המומלצים. אם יש הנחיה נוספת מהצוות — היא גוברת על המדריך כשיש סתירה. " : "") +
    (hasSources ? "חובה: התבסס על חומרי המקור שסופקו למטה — קח מהם רעיונות, נקודות, זוויות וטקסטים, שלב אותם בצורה מקורית (בלי העתקה מילולית) והתייחס לכל אחד מהמקורות. " : "") +
    (instructions ? `הנחיות חובה של הצוות (כבד תמיד): ${instructions}\n` : "") +
    (opts.modification && opts.modification.trim() ? `שינוי/הנחיה נוספת לכתיבה הספציפית הזו (חובה לכבד): ${opts.modification.trim()}\n` : "") +
    linksRule +
    "החזר בפורמט המדויק (בלי טקסט נוסף):\n" +
    "TITLE: <כותרת SEO, עד 60 תווים, כוללת את מילת המפתח>\n" +
    "EXCERPT: <תיאור מטא לקידום אורגני, 120-155 תווים, כולל את מילת המפתח>\n" +
    "IMAGE: <2-4 מילות חיפוש באנגלית לתמונה>\n" +
    "IMAGE_PROMPT: <תיאור באנגלית ליצירת תמונת AI איכותית ורלוונטית למאמר, סגנון מקצועי/נקי, בלי טקסט בתמונה>\n" +
    "IMAGE_ALT: <טקסט alt בעברית המתאר את התמונה וכולל את מילת המפתח>\n" +
    "BODY:\n<גוף המאמר ב-HTML בלבד — h2/h3/p/ul>";
  const userMsg =
    `עסק: ${client.name} (${client.domain}). הערות: ${client.notes || "—"}.\n` +
    `מילת מפתח יעד: "${keyword}".\n` +
    (related.length ? `מילות מפתח קשורות (ZEFO): ${related.join(" | ")}.\n` : "") +
    (secondaryKws.length ? `ביטויי משנה שהוגדרו לעמוד היעד (שלב אותם): ${secondaryKws.join(" | ")}.\n` : "") +
    (intentConclusions ? `\n=== ניתוח כוונת המשתמש לעמוד (כבד אותו) ===\n${intentConclusions}\n=== סוף ===\n` : "") +
    (guide ? `\n=== מדריך כתיבה למאמר (מההמלצה שאושרה — חובה לעקוב) ===\n${guide}\n=== סוף מדריך הכתיבה ===\n` : "") +
    (currentPage ? `\n=== התוכן הנוכחי של העמוד שמשכתבים (שמור על העובדות שבו) ===\n${currentPage}\n=== סוף התוכן הנוכחי ===\n` : "") +
    (hasSources ? `\n=== חומרי מקור שעליך להתבסס עליהם (חובה) ===\n${sourcesBlock}\n=== סוף חומרי המקור ===\n` : "") +
    (internalLinks.length ? `\n=== קישורים פנימיים לשילוב (השתמש בכתובות המדויקות, ורק בהן) ===\n${internalLinksBlock}\n=== סוף הקישורים הפנימיים ===\n` : "") +
    `כתוב מאמר בלוג שיווקי-מקצועי.`;

  // Streamed and bounded in time (WRITE_DEADLINE_S, default 300s — under the platform's hard limit), so a slow
  // write ends with a clear message and never with a half article.
  const deadlineMs = (Number(Deno.env.get("WRITE_DEADLINE_S")) || 300) * 1000 - (Date.now() - startedAt);
  const resp = await callClaudeLong({ model: DEFAULT_MODEL, max_tokens: Math.min(14000, Math.max(hasSources ? 12000 : 8000, (opts.words || 0) * 5)), system, messages: [{ role: "user", content: userMsg }] }, deadlineMs);
  const text = textOf(resp);
  const title = (text.match(/TITLE:\s*(.+)/)?.[1] || "").trim();
  const excerpt = (text.match(/EXCERPT:\s*(.+)/)?.[1] || "").trim();
  const imageQuery = (text.match(/IMAGE:\s*(.+)/)?.[1] || "").trim();
  const imagePrompt = (text.match(/IMAGE_PROMPT:\s*(.+)/)?.[1] || "").trim();
  const imageAlt = (text.match(/IMAGE_ALT:\s*(.+)/)?.[1] || "").trim();
  let html = (text.match(/BODY:\s*([\s\S]+)$/)?.[1] || "").trim();
  html = html.replace(/^```(?:html)?\s*/i, "").replace(/```\s*$/i, "").trim();
  if (!title || html.length < 40) throw new Error(`המאמר שנוצר לא תקין. פלט גולמי: ${text.slice(0, 300)}`);
  // Dry-run ("צור דוגמה"): return the FULL article so the UI can show the real draft,
  // not just a truncated opening that looks like an outline.
  if (opts.dryRun) return { title, url: "(dry-run)", status: "dry", keyword, image: !!imageQuery, excerpt, body: html, preview: html.slice(0, 350) };

  return await wpPublish(sb, clientId, cw, { title, html, excerpt, keyword, imageQuery, imagePrompt, imageAlt, proposalId: opts.proposalId, forceDraft: opts.forceDraft });
}

// Shared WordPress publishing step: fetch a featured image, create the post, set SEO meta,
// and record the result. Used by both the AI writer (writeAndPublish) and the manual
// "publish this edited version" path (publishEdited).
async function wpPublish(sb: any, clientId: number, cw: any, f: { title: string; html: string; excerpt: string; keyword: string; imageQuery?: string; imagePrompt?: string; imageAlt?: string; proposalId?: number; forceDraft?: boolean }): Promise<PublishResult> {
  // A rewrite of an existing page is written as a draft — never a second live page competing with it.
  if (f.proposalId && !f.forceDraft) {
    const { data: pp, error: ppErr } = await sb.from("blog_posts").select("target_url").eq("id", f.proposalId).maybeSingle();
    if (ppErr) throw new Error("לא הצלחתי לבדוק אם זה שכתוב של עמוד קיים, ולכן לא פרסמתי. נסה שוב.");
    if (pp?.target_url) f.forceDraft = true;
  }
  const { title, html, excerpt, keyword } = f;
  const site = normalizeSite(cw.site_url);
  const auth = basicAuth(cw.username, cw.app_password);
  let featuredMedia: number | null = null;
  try {
    // Prefer REAL stock photos (Pexels); AI image only as a fallback when Pexels is unavailable.
    let img = await fetchPexels(f.imageQuery || keyword);
    if (!img) img = await fetchAiImage(f.imagePrompt || `${keyword}, realistic professional photograph`);
    if (img) featuredMedia = await uploadMedia(site, auth, img, f.imageAlt || title);
  } catch { /* image best-effort */ }

  const postBody: any = { title, content: html, excerpt, status: f.forceDraft ? "draft" : cw.mode };
  if (featuredMedia) postBody.featured_media = featuredMedia;
  let res: Response;
  try {
    res = await fetch(`${site}/wp-json/wp/v2/posts`, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify(postBody) });
  } catch (e) {
    await recordError(sb, clientId, title, keyword, `שגיאת רשת ל-WordPress: ${(e as Error).message}`, f.proposalId);
    throw new Error(`לא ניתן להגיע ל-WordPress בכתובת ${site}`);
  }
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    await recordError(sb, clientId, title, keyword, `WordPress ${res.status}: ${body}`, f.proposalId);
    throw new Error(`WordPress דחה את הבקשה (${res.status}).`);
  }
  const post = await res.json();
  try {
    await fetch(`${site}/wp-json/wp/v2/posts/${post.id}`, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify({ meta: { _yoast_wpseo_title: title, _yoast_wpseo_metadesc: excerpt, rank_math_title: title, rank_math_description: excerpt } }) });
  } catch { /* meta best-effort */ }

  const row = { title, keyword, wp_post_id: post.id, url: post.link, status: post.status, error: null };
  if (f.proposalId) await sb.from("blog_posts").update(row).eq("id", f.proposalId);
  else await sb.from("blog_posts").insert({ client_id: clientId, ...row });
  await sb.from("client_wordpress").update({ last_published_at: new Date().toISOString() }).eq("client_id", clientId);
  return { title, url: post.link, status: post.status, keyword, image: !!featuredMedia };
}

// #1a: publish a user-EDITED article (title/body the team adjusted after "צור דוגמה"),
// exactly as given, without regenerating it.
export async function publishEdited(sb: any, clientId: number, f: { title: string; html: string; excerpt?: string; keyword?: string; imageQuery?: string; proposalId?: number }): Promise<PublishResult> {
  const { data: cw } = await sb.from("client_wordpress").select("*").eq("client_id", clientId).maybeSingle();
  if (!cw) throw new Error("הלקוח לא מחובר ל-WordPress");
  const title = (f.title || "").trim();
  const html = (f.html || "").trim();
  if (!title || html.length < 40) throw new Error("חסר תוכן לפרסום (כותרת או גוף המאמר).");
  return await wpPublish(sb, clientId, cw, { title, html, excerpt: (f.excerpt || "").trim(), keyword: (f.keyword || "").trim(), imageQuery: f.imageQuery, proposalId: f.proposalId });
}

// ---------- full-auto (pick + write + publish) ----------
export async function publishForClient(sb: any, clientId: number, opts: { dryRun?: boolean } = {}): Promise<PublishResult> {
  const topic = await pickTopic(sb, clientId);
  if (!topic) throw new Error("אין נושא זמין למאמר — הוסף מילות מפתח / סנכרן GSC ו-ZEFO");
  return await writeAndPublish(sb, clientId, topic.keyword, { dryRun: opts.dryRun });
}

// ---------- approve a proposal → write + publish ----------
export async function approveProposal(sb: any, proposalId: number, modification?: string, internalLinks?: InternalLink[]): Promise<PublishResult> {
  const { data: p } = await sb.from("blog_posts").select("*").eq("id", proposalId).maybeSingle();
  if (!p) throw new Error("ההצעה לא נמצאה");
  if (p.status !== "proposed") throw new Error("ההצעה כבר טופלה");
  // Claim it, so a second click (or a retry after a timeout while the first run is still writing) can't publish twice.
  const stale = new Date(Date.now() - 6 * 60000).toISOString();
  const { data: claimed, error: claimErr } = await sb.from("blog_posts").update({ writing_started_at: new Date().toISOString() })
    .eq("id", proposalId).eq("status", "proposed").or(`writing_started_at.is.null,writing_started_at.lt.${stale}`).select("id");
  if (claimErr) throw new Error(claimErr.message);
  if (!claimed?.length) throw new Error("המאמר הזה כבר נכתב עכשיו (לחיצה קודמת עדיין רצה). המתן כמה דקות ורענן.");
  try {
    return await approveClaimed(sb, p, proposalId, modification, internalLinks);
  } catch (e) {
    await sb.from("blog_posts").update({ writing_started_at: null }).eq("id", proposalId).eq("status", "proposed");
    throw e;
  }
}
async function approveClaimed(sb: any, p: any, proposalId: number, modification?: string, internalLinks?: InternalLink[]): Promise<PublishResult> {
  return await writeAndPublish(sb, p.client_id, p.keyword, { proposalId, modification, sources: (p.sources as string[]) || undefined, internalLinks, brief: p.brief || undefined, words: p.word_count || undefined, forceDraft: !!p.target_url });
}

/** Generate a featured image with AI (Pollinations — free, no API key). */
async function fetchAiImage(prompt: string): Promise<{ bytes: Uint8Array; filename: string; contentType: string } | null> {
  if (!prompt) return null;
  try {
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt.slice(0, 300))}?width=1200&height=630&nologo=true`;
    const r = await fetch(url);
    if (!r.ok) return null;
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (bytes.length < 2000) return null; // guard against tiny error responses
    const ct = r.headers.get("content-type") || "image/jpeg";
    return { bytes, filename: "ai-featured." + (ct.includes("png") ? "png" : "jpg"), contentType: ct.includes("png") ? "image/png" : "image/jpeg" };
  } catch { return null; }
}

async function fetchPexels(query: string): Promise<{ bytes: Uint8Array; filename: string; contentType: string } | null> {
  const key = Deno.env.get("PEXELS_API_KEY");
  if (!key || !query) return null;
  const r = await fetch(`https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=1&orientation=landscape`, { headers: { Authorization: key } });
  if (!r.ok) return null;
  const d = await r.json();
  const url = d.photos?.[0]?.src?.large || d.photos?.[0]?.src?.original;
  if (!url) return null;
  const ir = await fetch(url);
  if (!ir.ok) return null;
  return { bytes: new Uint8Array(await ir.arrayBuffer()), filename: (query.replace(/[^a-z0-9]+/gi, "-").slice(0, 40) || "featured") + ".jpg", contentType: "image/jpeg" };
}

async function uploadMedia(site: string, auth: string, img: { bytes: Uint8Array; filename: string; contentType: string }, alt?: string): Promise<number | null> {
  const r = await fetch(`${site}/wp-json/wp/v2/media`, { method: "POST", headers: { Authorization: auth, "Content-Type": img.contentType, "Content-Disposition": `attachment; filename="${img.filename}"` }, body: img.bytes });
  if (!r.ok) return null;
  const m = await r.json();
  if (m.id && alt) {
    try {
      await fetch(`${site}/wp-json/wp/v2/media/${m.id}`, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify({ alt_text: alt, title: alt }) });
    } catch { /* alt best-effort */ }
  }
  return m.id || null;
}

async function recordError(sb: any, clientId: number, title: string, keyword: string, error: string, proposalId?: number) {
  try {
    if (proposalId) await sb.from("blog_posts").update({ status: "error", error }).eq("id", proposalId);
    else await sb.from("blog_posts").insert({ client_id: clientId, title: title || "(שגיאה)", keyword, status: "error", error });
  } catch { /* best effort */ }
}
