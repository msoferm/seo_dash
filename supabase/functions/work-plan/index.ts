/**
 * POST { client_id }
 * Builds a strategic 3-month SEO work plan: 6 pillars (main tasks) each with concrete
 * subtasks. Subtasks are built deterministically from REAL data (pending recommendations +
 * audit issues are carried verbatim with their source id so they're executable; plus a few
 * advisory tasks for speed/UX/conversions/authority/FAQ). Claude only does a COMPACT
 * scheduling pass (month/priority/impact/effort per item) — and if that fails for any
 * reason, sensible defaults are used, so a plan is always produced.
 *
 * Replaces any previous generated plan (source='plan'); manual/upload tasks are untouched.
 * Content work comes ONLY from recommendations approved in "ביטויי יעד ועמודי יעד" (recommendations with a
 * rec_key, all statuses — done ones show as done), split by department. Other areas (technical audit issues,
 * speed, authority, conversions/UX) stay; content-type audit issues, the old keyword-target / user-intent /
 * FAQ content tasks are no longer added.
 * The new plan is written first and the previous one removed only afterwards, so a failure never leaves the
 * client without a plan.
 * rev: 2026-11-17a
 */
import { handleCors, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { requireTeamMember } from "../_shared/supabase.ts";
import { callClaude, DEFAULT_MODEL, textOf, extractJson } from "../_shared/anthropic.ts";

const PILLARS: { key: string; title: string }[] = [
  { key: "technical", title: "תשתית טכנית ואינדוקס" },
  { key: "speed", title: "מהירות ו-Core Web Vitals" },
  { key: "content", title: "אופטימיזציית תוכן על-עמודית" },
  { key: "traffic", title: "הרחבת תנועה ותוכן חדש" },
  { key: "authority", title: "סמכות וקישורים" },
  { key: "conversions", title: "המרות ו-UX" },
  { key: "meta", title: "כותרות ותיאורי META" },
  { key: "links", title: "קישורים פנימיים" },
  { key: "structure", title: "מבנה האתר, איחוד עמודים והעברת מילים" },
];
const PILLAR_KEYS = new Set(PILLARS.map((p) => p.key));
const CLAUDE_REC_TYPES = new Set(["title_meta", "improve_page", "add_keywords", "new_content"]);

function pillarForRec(type: string): string {
  if (type === "new_content" || type === "performance_drop") return "traffic";
  if (type === "technical") return "technical";
  if (type === "title_meta") return "meta";
  if (type === "internal_link") return "links";
  if (type === "cannibalization" || type === "site_structure") return "structure";
  return "content";
}
const REC_STATUS: Record<string, string> = { pending: "open", applied: "done", done: "done", ignored: "ignored" };
function auditPillar(issue: string): string {
  return /h1|מטא|meta|כותר|title|תוכן|content|faq|alt|תיאור/i.test(issue) ? "content" : "technical";
}
const DEFAULT_MONTH: Record<string, number> = { technical: 1, content: 1, speed: 1, meta: 1, structure: 1, links: 2, traffic: 2, authority: 2, conversions: 3 };
const clampMonth = (m: any, def: number): number => { const n = parseInt(m); return n >= 1 && n <= 3 ? n : def; };
const valLevel = (v: any, def = "medium"): string => (["high", "medium", "low"].includes(v) ? v : def);

interface Sub {
  key: string; pillar: string; kind: string; title: string; details: string;
  source_type: string; source_ref: string;
  month: number; priority: string; impact: string; effort: string; note: string | null;
  writes_text?: boolean; page_url?: string | null; due_date?: string; status?: string; done_at?: string | null;
}
const WRITES_TEXT_REC = new Set(["new_content", "improve_page"]);

const PRI_ORDER: Record<string, number> = { high: 0, medium: 1, low: 2 };
function iso(d: Date): string { return d.toISOString().slice(0, 10); }
/** Spread subtasks across Israeli working days (Sun–Thu) within each month block. */
function assignDueDates(subs: Sub[]) {
  const today = new Date();
  const workdays: Date[][] = [[], [], []]; // month blocks 1..3
  for (let i = 0; i < 95; i++) {
    const d = new Date(today); d.setDate(d.getDate() + i);
    const wd = d.getDay(); if (wd === 5 || wd === 6) continue; // skip Fri/Sat
    const block = i < 30 ? 0 : i < 60 ? 1 : 2;
    workdays[block].push(d);
  }
  for (const m of [1, 2, 3]) {
    const block = workdays[m - 1].length ? workdays[m - 1] : workdays.flat();
    const items = subs.filter((s) => s.month === m)
      .sort((a, b) => (PRI_ORDER[a.priority] ?? 1) - (PRI_ORDER[b.priority] ?? 1));
    items.forEach((s, i) => {
      const idx = Math.min(block.length - 1, Math.floor((i * block.length) / Math.max(1, items.length)));
      s.due_date = iso(block[idx] || today);
    });
  }
}

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  try {
    const { sb } = await requireTeamMember(req);
    const { client_id } = await req.json();
    if (!client_id) return errorResponse("חסר client_id", 400);

    const { data: client } = await sb.from("clients").select("*").eq("id", client_id).maybeSingle();
    if (!client) return errorResponse("לקוח לא נמצא", 404);

    const [recRes, auditRes, forumRes, prospectRes, pagesRes, convRes] = await Promise.all([
      sb.from("recommendations").select("id, type, title, action, opportunity, potential, page, status, keywords, approved_at, applied_at, brief").eq("client_id", client_id).not("rec_key", "is", null).order("score", { ascending: false }).limit(400),
      sb.from("audit_issues").select("id, issue, fix, severity, page").eq("client_id", client_id).eq("status", "pending").limit(15),
      sb.from("forum_leads").select("id").eq("client_id", client_id).eq("status", "new"),
      sb.from("link_prospects").select("id").eq("client_id", client_id).eq("status", "new"),
      sb.from("pages").select("id, has_faq").eq("client_id", client_id),
      sb.from("ga4_conversions").select("source, channel, conversions, sessions").eq("client_id", client_id).order("sessions", { ascending: false }).limit(6),
    ]);

    // Never rebuild from a failed read — that would drop the approved items from the plan.
    if (recRes.error) return errorResponse(`לא הצלחתי לקרוא את ההמלצות שאושרו, התכנית לא שונתה: ${recRes.error.message}`, 500);
    const recs = recRes.data || [], audits = auditRes.data || [], pages = pagesRes.data || [], conv = convRes.data || [];
    const forumNew = (forumRes.data || []).length, prospectNew = (prospectRes.data || []).length;
    const pagesNoFaq = pages.filter((p: any) => !p.has_faq).length;

    const subs: Sub[] = [];
    const push = (s: Partial<Sub> & { pillar: string; kind: string; title: string; source_type: string; source_ref: string; key: string }) =>
      subs.push({
        details: "", note: null, writes_text: false, page_url: null, month: DEFAULT_MONTH[s.pillar] ?? 2, priority: "medium", impact: "medium", effort: "medium",
        ...s,
      } as Sub);

    // --- Approved recommendations (from "ביטויי יעד ועמודי יעד", via "הצעות שיפור תוכן") ---
    const he = (d: string | null) => (d ? new Date(d).toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem" }) : "");
    for (const r of recs) {
      const b = r.brief || {};
      const details = [
        r.action ? `מה עושים: ${r.action}` : "",
        b.why || r.opportunity ? `למה: ${b.why || r.opportunity}` : "",
        (r.keywords || []).length && r.type !== "internal_link" ? `מילות מפתח: ${(r.keywords || []).slice(0, 12).join(", ")}` : "",
        b.rec_title ? `מתוך ההמלצה שאושרה${r.approved_at ? ` ב-${he(r.approved_at)}` : ""}: ${b.rec_title}` : "",
      ].filter(Boolean).join("\n");
      push({
        key: `rec:${r.id}`, pillar: pillarForRec(r.type), kind: CLAUDE_REC_TYPES.has(r.type) ? "claude" : "manual",
        title: (r.title || "").slice(0, 200), details: details.slice(0, 1800),
        source_type: "recommendation", source_ref: String(r.id), page_url: r.page || null,
        priority: r.potential && ["high", "medium", "low"].includes(r.potential) ? r.potential : "medium",
        impact: r.potential && ["high", "medium", "low"].includes(r.potential) ? r.potential : "medium",
        effort: r.type === "new_content" ? "high" : r.type === "title_meta" || r.type === "internal_link" ? "low" : "medium",
        writes_text: WRITES_TEXT_REC.has(r.type), status: REC_STATUS[r.status] || "open", done_at: r.applied_at || null,
      });
    }
    // Other areas from the other tabs (SEO tools etc.) — everything except content, which comes from approvals.
    for (const a of audits.filter((a: any) => auditPillar(a.issue || "") !== "content")) push({
      key: `audit:${a.id}`, pillar: auditPillar(a.issue || ""), kind: "claude",
      title: (a.issue || "").slice(0, 160), details: (a.fix || "").slice(0, 300),
      source_type: "audit", source_ref: String(a.id), page_url: a.page || null,
      priority: a.severity === "high" ? "high" : a.severity === "low" ? "low" : "medium",
      writes_text: auditPillar(a.issue || "") === "content",
    });

    // --- Deterministic advisory (always reliable) ---
    let adv = 0;
    push({ key: `adv:${adv++}`, pillar: "speed", kind: "manual", title: "בדיקת מהירות ו-Core Web Vitals", details: "הרץ PageSpeed Insights לעמודים המובילים וטפל ב-LCP / CLS / INP (תמונות, קאשינג, סקריפטים).", source_type: "tool", source_ref: "speed", month: 1, priority: "high", impact: "high" });
    if (forumNew + prospectNew > 0) push({ key: `adv:${adv++}`, pillar: "authority", kind: "manual", title: `טיפול ב-${forumNew + prospectNew} הזדמנויות קישור`, details: `${forumNew} בפורומים, ${prospectNew} באיתור קישורים — עבור, אשר ובצע את המתאימות.`, source_type: "tool", source_ref: forumNew ? "forums" : "prospects", month: 2, priority: "medium", impact: "high" });
    if (conv.length) push({ key: `adv:${adv++}`, pillar: "conversions", kind: "manual", title: "שיפור מקורות עם המרה נמוכה", details: conv.map((c: any) => `${c.source || c.channel || "ישיר"}: ${c.conversions}/${c.sessions}`).slice(0, 4).join(" | "), source_type: "tool", source_ref: "conversions", month: 3, priority: "medium", impact: "high" });
    push({ key: `adv:${adv++}`, pillar: "conversions", kind: "manual", title: "שיפור חווית משתמש (UX) בעמודים המובילים", details: "בדוק CTA, טפסים, בהירות הצעת הערך ומסלול ההמרה בעמודים המובילים.", source_type: "tool", source_ref: "ux", month: 3, priority: "medium", impact: "medium" });

    if (subs.length === 0) return jsonResponse({ created: 0, pillars: 0, note: "אין מספיק נתונים לבניית תכנית. אשר המלצות בלשונית ביטויי יעד ועמודי יעד." });

    // --- Compact scheduling pass with Claude (best-effort; defaults on failure) ---
    try {
      // Links and titles keep their fixed defaults (many small items); the rest is scheduled by the AI, bounded in size and time.
      const list = subs.filter((s) => (s.status || "open") === "open" && s.pillar !== "links" && s.pillar !== "meta").slice(0, 120).map((s) => `${s.key} | ${s.pillar} | ${s.title}`).join("\n");
      if (!list) throw new Error("nothing to schedule");
      const system =
        "אתה אסטרטג SEO. לפניך רשימת תתי-משימות (מפתח | עמוד-תווך | כותרת). שבץ כל אחת לתכנית 3 חודשים: " +
        "חודש 1 = ניצחונות מהירים + תשתית קריטית; חודש 2 = עומק תוכן ותוכן חדש; חודש 3 = סמכות והמרות. " +
        'החזר אך ורק JSON קומפקטי: {"schedule":{"<key>":{"month":1,"priority":"high|medium|low","impact":"high|medium|low","effort":"high|medium|low"}}}. ' +
        "התחל ישירות ב-{ ואל תוסיף טקסט.";
      const resp: any = await Promise.race([
        callClaude({ model: DEFAULT_MODEL, max_tokens: 6000, system, messages: [{ role: "user", content: list }] }),
        new Promise((_, rej) => setTimeout(() => rej(new Error("schedule timeout")), 70000)),
      ]);
      const parsed = extractJson(textOf(resp));
      const sched = parsed?.schedule || parsed || {};
      for (const s of subs) {
        const a = sched[s.key];
        if (a && typeof a === "object") {
          s.month = clampMonth(a.month, s.month);
          s.priority = valLevel(a.priority, s.priority);
          s.impact = valLevel(a.impact, s.impact);
          s.effort = valLevel(a.effort, s.effort);
        }
      }
    } catch (_e) { /* keep deterministic defaults */ }

    // --- Spread across actual working dates over the 3 months ---
    assignDueDates(subs.filter((s) => (s.status || "open") === "open"));

    // --- Persist: replace previous generated plan ---
    // The new plan is inserted first; the previous one is removed only after everything was written.
    const { data: oldPlan, error: oldErr } = await sb.from("tasks").select("id").eq("client_id", client_id).eq("source", "plan");
    if (oldErr) throw new Error(oldErr.message);
    const oldIds = ((oldPlan || []) as any[]).map((t) => t.id);
    const newPillarIds: number[] = [];
    let created = 0, pillarCount = 0;
    try {

    const usedPillars = PILLARS.filter((p) => subs.some((s) => s.pillar === p.key));
    const pillarId = new Map<string, number>();
    let order = 0;
    for (const p of usedPillars) {
      const { data, error } = await sb.from("tasks").insert({
        client_id, title: p.title, is_pillar: true, category: p.key, source: "plan", status: "open", sort_order: order++,
      }).select("id").single();
      if (error) throw new Error(`pillar insert: ${error.message}`);
      pillarId.set(p.key, data.id); newPillarIds.push(data.id);
    }

    const rows = subs
      .sort((a, b) => a.month - b.month)
      .map((s, i) => ({
        client_id, parent_id: pillarId.get(s.pillar)!, category: s.pillar, is_pillar: false,
        title: s.title, details: s.details || null, kind: s.kind, target_month: s.month, due_date: s.due_date || null,
        writes_text: !!s.writes_text, page_url: s.page_url || null, priority: s.priority, impact: s.impact, effort: s.effort, note: s.note,
        source_type: s.source_type, source_ref: s.source_ref || null, source: "plan", status: s.status || "open", sort_order: i,
        done_at: s.status === "done" ? (s.done_at || new Date().toISOString()) : null,
      }));
    for (let i = 0; i < rows.length; i += 200) {
      const { error } = await sb.from("tasks").insert(rows.slice(i, i + 200));
      if (error) throw new Error(`subtask insert: ${error.message}`);
    }
    created = rows.length; pillarCount = usedPillars.length;
    } catch (e) {
      // Roll the half-written new plan back (sub-tasks go with their pillar); the previous plan is untouched.
      if (newPillarIds.length) await sb.from("tasks").delete().in("id", newPillarIds);
      throw e;
    }
    for (let i = 0; i < oldIds.length; i += 200) await sb.from("tasks").delete().in("id", oldIds.slice(i, i + 200));

    // A recommendation done before the plan existed got a stand-alone "done" task (sync trigger) — the plan task replaces it.
    const recRefs = recs.map((r: any) => String(r.id));
    if (recRefs.length) await sb.from("tasks").delete().eq("client_id", client_id).neq("source", "plan").eq("source_type", "recommendation").in("source_ref", recRefs);
    const approved = recs.length;
    return jsonResponse({ created, pillars: pillarCount, note: approved ? `כולל ${approved} משימות מההמלצות שאושרו.` : "אין עדיין המלצות שאושרו — התכנית כוללת רק את הנושאים הטכניים/מהירות/סמכות/המרות. אשר המלצות בלשונית ביטויי יעד ועמודי יעד ובנה מחדש." });
  } catch (e) {
    return errorResponse(`שגיאה בבניית התכנית: ${(e as Error).message}`, 500);
  }
});
