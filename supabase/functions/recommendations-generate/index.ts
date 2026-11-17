/**
 * POST { client_id, months? }  (months: 3 | 6 | 12)
 * Builds the unified recommendation list from GSC/ZEFO data (data-driven, no LLM):
 * title/meta, improve-page, new-content, cannibalization — each scored with an estimated
 * number of new monthly visits, potential, and effort. Replaces the client's PENDING
 * recommendations; keeps ones already applied/ignored/done (and won't re-suggest them).
 * rev: 2026-11-03a (secondary keywords per page → on-page optimization recommendation)
 */
import { handleCors, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { requireTeamMember } from "../_shared/supabase.ts";

function expectedCtr(pos: number): number {
  const t: Record<number, number> = { 1: 0.30, 2: 0.15, 3: 0.10, 4: 0.07, 5: 0.05, 6: 0.04, 7: 0.035, 8: 0.03, 9: 0.025, 10: 0.02 };
  const p = Math.round(pos);
  if (p <= 1) return 0.30;
  if (p >= 11) return 0.012;
  return t[p] ?? 0.02;
}
function ymd(d: Date) { return d.toISOString().slice(0, 10); }
function potentialOf(v: number) { return v >= 50 ? "high" : v >= 15 ? "medium" : "low"; }

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  try {
    const { sb } = await requireTeamMember(req);
    const { client_id, months = 3 } = await req.json();
    if (!client_id) return errorResponse("חסר client_id", 400);
    const m = [3, 6, 12].includes(months) ? months : 3;
    const to = ymd(new Date());
    const from = ymd(new Date(Date.now() - m * 30 * 86400000));

    // Two sub-periods for drop detection (recent half vs prior half)
    const half = Math.max(1, Math.round(m / 2));
    const recentFrom = ymd(new Date(Date.now() - half * 30 * 86400000));
    const priorFrom = ymd(new Date(Date.now() - 2 * half * 30 * 86400000));
    const priorTo = recentFrom;

    const [{ data: opps }, { data: pmap }, { data: actioned }, { data: oppsRecent }, { data: oppsPrior }, { data: pageStats }, { data: pageLinks }] = await Promise.all([
      sb.rpc("gsc_query_opportunities", { p_client_id: client_id, p_from: from, p_to: to }),
      sb.rpc("gsc_page_query_map", { p_client_id: client_id, p_from: from, p_to: to }),
      sb.from("recommendations").select("dedupe_key").eq("client_id", client_id).neq("status", "pending"),
      sb.rpc("gsc_query_opportunities", { p_client_id: client_id, p_from: recentFrom, p_to: to }),
      sb.rpc("gsc_query_opportunities", { p_client_id: client_id, p_from: priorFrom, p_to: priorTo }),
      sb.rpc("gsc_page_stats", { p_client_id: client_id, p_from: from, p_to: to }),
      sb.from("page_links").select("to_url").eq("client_id", client_id),
    ]);
    const done = new Set((actioned || []).map((r: any) => r.dedupe_key).filter(Boolean));

    // term -> best page, and term -> #pages (cannibalization)
    const termBestPage = new Map<string, { page: string; clicks: number; impressions: number }>();
    const termPages = new Map<string, Set<string>>();
    for (const r of (pmap || []) as any[]) {
      const cur = termBestPage.get(r.term);
      if (!cur || r.clicks > cur.clicks || (r.clicks === cur.clicks && r.impressions > cur.impressions)) {
        termBestPage.set(r.term, { page: r.page, clicks: r.clicks, impressions: r.impressions });
      }
      if ((r.impressions || 0) >= 20) { const s = termPages.get(r.term) || new Set(); s.add(r.page); termPages.set(r.term, s); }
    }

    // #3 sync: the team's declared keyword→page targets steer every recommendation.
    const { data: ktargets } = await sb.from("keyword_targets").select("keyword, page_url, intent, status, notes").eq("client_id", client_id).eq("status", "active");
    const targetByTerm = new Map<string, { page: string | null; intent: string; notes: string | null }>();
    for (const t of (ktargets || []) as any[]) targetByTerm.set(t.keyword, { page: t.page_url || null, intent: t.intent, notes: (t.notes || null) });
    // A team note on a keyword (from the structure tab) is appended to every recommendation on
    // that term, so the strategic instruction travels into content suggestions and the work plan.
    // Accepted structure decisions (from the combined AI analysis) travel with every rec on their keywords.
    const { data: decData } = await sb.from("structure_decisions").select("title, keywords, note").eq("client_id", client_id);
    const decisionByTerm = new Map<string, string>();
    for (const d of (decData || []) as any[]) for (const k of d.keywords || []) decisionByTerm.set(k, `${d.title}${d.note ? ` — ${d.note}` : ""}`);
    const noteSuffix = (term: string) => {
      const n = targetByTerm.get(term)?.notes; const d = decisionByTerm.get(term);
      return `${n ? ` [הערת צוות (מבנה ומילות מפתח): ${n}]` : ""}${d ? ` [החלטת מבנה שאושרה: ${d}]` : ""}`;
    };

    // Part 2 sync: secondary keywords the team attached to a page ("עמודי יעד וביטויי משנה").
    const { data: pageKwData } = await sb.from("page_keywords").select("page_url, keyword, role").eq("client_id", client_id);
    const secondaryByPage = new Map<string, string[]>();
    for (const pk of (pageKwData || []) as any[]) { const u = pk.page_url; if (!secondaryByPage.has(u)) secondaryByPage.set(u, []); secondaryByPage.get(u)!.push(pk.keyword); }

    const recs: any[] = [];
    const push = (rec: any) => {
      const dedupe_key = `${rec.type}|${rec.page || ""}|${rec.keyword || ""}`;
      if (done.has(dedupe_key)) return;
      const suffix = rec.keyword ? noteSuffix(rec.keyword) : "";
      if (suffix) rec = { ...rec, action: `${rec.action || ""}${suffix}` };
      recs.push({ client_id, status: "pending", dedupe_key, ...rec });
    };
    const monthly = (periodTotal: number) => periodTotal / m;

    for (const o of (opps || []) as any[]) {
      const term = o.term; const pos = o.position; const impr = o.impressions; const ctr = o.ctr;
      const target = targetByTerm.get(term);
      // Prefer the team's declared target page for every recommendation on this term.
      const page = target?.page || termBestPage.get(term)?.page || null;
      const imprM = monthly(impr);

      // Cannibalization
      const pagesForTerm = termPages.get(term);
      if (pagesForTerm && pagesForTerm.size >= 2) {
        const targetLabel = target?.page ? `העמוד שהוגדר כיעד (${target.page})` : `עמוד ראשי אחד`;
        push({
          type: "cannibalization", source: "gsc", page, keyword: term,
          title: `קניבליזציה: ${term}`,
          opportunity: `הביטוי "${term}" מדורג על ${pagesForTerm.size} עמודים (${impr} חשיפות, מיקום ${pos}).`,
          whats_missing: "פיצול כוח בין כמה עמודים על אותה כוונת חיפוש.",
          action: `למקד את "${term}" ב${targetLabel}, ולחזק אליו קישורים פנימיים מהעמודים האחרים (או להפנות אותם).`,
          potential: "medium", est_visits: Math.round(imprM * 0.02), effort: "medium", confidence: "medium",
          score: impr * 0.5,
        });
      }

      // Low CTR → title/meta
      if (impr >= 50 && pos <= 20 && ctr < expectedCtr(pos) * 0.6) {
        const est = Math.max(0, Math.round(imprM * (expectedCtr(pos) - ctr)));
        push({
          type: "title_meta", source: "gsc", page, keyword: term,
          title: `כותרת/תיאור: ${term}`,
          opportunity: `"${term}" במיקום ${pos} עם ${impr} חשיפות, אך CTR ${(ctr * 100).toFixed(1)}% נמוך מהצפוי למיקום.`,
          whats_missing: "הכותרת והתיאור לא מזמינים מספיק ביחס למיקום.",
          action: `לשכתב כותרת SEO ותיאור מטא שמדגישים "${term}" עם יתרון/מספר/מיקום/תשובה ברורה.`,
          potential: potentialOf(est), est_visits: est, effort: "low", confidence: "high",
          score: est * 1.2,
        });
      }

      // Near first page (8-20) → improve page
      if (impr >= 30 && pos >= 8 && pos <= 20) {
        const est = Math.max(0, Math.round(imprM * (expectedCtr(7) - ctr)));
        push({
          type: "improve_page", source: "gsc", page, keyword: term,
          title: `שיפור עמוד: ${term}`,
          opportunity: `"${term}" במיקום ${pos} עם ${impr} חשיפות — קרוב לעמוד הראשון, פוטנציאל צמיחה מהיר.`,
          whats_missing: "חסר עומק תוכן/כותרות/שאלות סביב הביטוי כדי לדחוף לעמוד הראשון.",
          action: `להרחיב את העמוד: כותרות משנה, שאלות ותשובות, מונחים קשורים, וקישורים פנימיים סביב "${term}".`,
          potential: potentialOf(est), est_visits: est, effort: "medium", confidence: "medium",
          score: est,
        });
      }

      // Weak position (>20) but demand. Before proposing a NEW article, check whether an
      // existing page already ranks for the term (GSC page↔query map). If one does, the
      // strategic move is to STRENGTHEN that page — not write a competing new one (which also
      // risks cannibalization). Only when no page ranks at all do we propose new content.
      if (impr >= 25 && pos > 20) {
        const best = termBestPage.get(term);
        // Decide strengthen-vs-new, honoring the declared target first:
        //  target page set        → strengthen that page
        //  target = new_page       → new content (the team decided it needs its own page)
        //  no target, page ranks   → strengthen the existing ranking page
        //  no target, nothing ranks→ new content
        const strengthenPage = target?.page || (target ? null : (best && best.page && best.impressions >= 5 ? best.page : null));
        const wantNew = target ? !target.page : !(best && best.page && best.impressions >= 5);
        if (!wantNew && strengthenPage) {
          const est = Math.max(0, Math.round(imprM * expectedCtr(10) * 0.5));
          push({
            type: "improve_page", source: "gsc", page: strengthenPage, keyword: term,
            title: `חיזוק עמוד קיים: ${term}`,
            opportunity: `"${term}" מקבל ${impr} חשיפות אך מדורג חלש (מיקום ${pos}). ${target?.page ? "זהו עמוד היעד שהגדרת — " : "כבר יש עמוד שמדרג על הביטוי — "}עדיף לחזק אותו מאשר לכתוב מאמר מתחרה.`,
            whats_missing: "העמוד לא ממוקד/מקיף מספיק סביב כוונת החיפוש כדי לעלות בדירוג.",
            action: `לחזק את העמוד: שכתוב כותרת SEO ותיאור מטא מזמינים יותר, הרחבת התוכן ומענה מלא לכוונת החיפוש של "${term}", קישורים פנימיים עם טקסט עוגן מדויק, ומניעת קניבליזציה מעמודים אחרים.`,
            potential: potentialOf(est), est_visits: est, effort: "medium", confidence: "medium",
            score: est * 1.1,
          });
        } else {
          const est = Math.max(0, Math.round(imprM * expectedCtr(7) * 0.4));
          push({
            type: "new_content", source: "gsc", page: target?.page || null, keyword: term,
            title: `תוכן חדש: ${term}`,
            opportunity: target ? `"${term}" הוגדר כיעד לעמוד חדש (${impr} חשיפות, מיקום ${pos}).` : `"${term}" מקבל ${impr} חשיפות אך אין באתר עמוד שמדרג על הביטוי — פער תוכן אמיתי.`,
            whats_missing: "אין עמוד ייעודי שעונה על כוונת החיפוש.",
            action: `ליצור עמוד/מאמר ייעודי ומקיף ל"${term}".`,
            potential: potentialOf(est), est_visits: est, effort: "high", confidence: "low",
            score: est * 0.8,
          });
        }
      }
    }

    // Part 2: each page with attached secondary keywords gets an on-page optimization rec,
    // so the decision flows into content suggestions, the work plan and impact tracking.
    for (const [pageUrl, kws] of secondaryByPage) {
      if (!kws.length) continue;
      const uniq = [...new Set(kws)];
      push({
        type: "improve_page", source: "structure", page: pageUrl, keyword: uniq[0],
        title: `אופטימיזציית ביטויי משנה: ${uniq.slice(0, 3).join(", ")}${uniq.length > 3 ? "…" : ""}`,
        opportunity: `הוגדרו ${uniq.length} ביטויי משנה לעמוד זה בלשונית "עמודי יעד וביטויי משנה" — יש לבצע אופטימיזציה לעמוד גם עבורם.`,
        whats_missing: "העמוד לא מכסה מספיק את ביטויי המשנה שנבחרו (כותרות, פסקאות, מונחים קשורים).",
        action: `חזק את העמוד עבור ביטויי המשנה: ${uniq.join(", ")} — הוסף כותרות משנה/פסקאות/שאלות סביבם, שלב אותם בטקסט ובקישורים פנימיים, ושמור על ביטוי היעד הראשי כמוקד.`,
        potential: "medium", est_visits: 0, effort: "medium", confidence: "medium", score: 40,
      });
    }

    // Performance drops: recent half vs prior half
    const recentByTerm = new Map<string, any>();
    for (const r of (oppsRecent || []) as any[]) recentByTerm.set(r.term, r);
    for (const p of (oppsPrior || []) as any[]) {
      const rec = recentByTerm.get(p.term) || { clicks: 0, impressions: 0, position: 0 };
      if (p.clicks >= 5 && rec.clicks < p.clicks * 0.6) {
        const lost = p.clicks - rec.clicks;
        const lostMonthly = Math.round(lost / half);
        const page = termBestPage.get(p.term)?.page || null;
        push({
          type: "performance_drop", source: "gsc", page, keyword: p.term,
          title: `ירידת ביצועים: ${p.term}`,
          opportunity: `"${p.term}" ירד מ-${p.clicks} ל-${rec.clicks} קליקים (מיקום ${p.position} → ${rec.position || "לא מדורג"}) בין התקופות.`,
          whats_missing: "העמוד איבד תנועה — ייתכן ירידת מיקום, תוכן שהתיישן, או תחרות חדשה.",
          action: `לבדוק ולרענן את העמוד: עדכון תוכן, חיזוק סביב "${p.term}", ובדיקת מתחרים חדשים בתוצאות.`,
          potential: potentialOf(lostMonthly), est_visits: lostMonthly, effort: "medium", confidence: "medium",
          score: lost * 1.6,
        });
      }
    }

    // Internal linking: pages with traffic but few incoming internal links (needs a crawl)
    const norm = (u: string) => (u || "").replace(/\/+$/, "").toLowerCase();
    const incoming = new Map<string, number>();
    for (const l of (pageLinks || []) as any[]) incoming.set(norm(l.to_url), (incoming.get(norm(l.to_url)) || 0) + 1);
    if (incoming.size > 0) {
      for (const ps of (pageStats || []) as any[]) {
        if ((ps.impressions || 0) < 100) continue;
        const inc = incoming.get(norm(ps.page)) || 0;
        if (inc >= 2) continue;
        const label = ps.page.replace(/^https?:\/\/[^/]+/, "") || ps.page;
        push({
          type: "internal_link", source: "crawl", page: ps.page, keyword: null,
          title: `קישורים פנימיים: ${label}`,
          opportunity: `העמוד מקבל ${ps.impressions} חשיפות אך יש לו רק ${inc} קישורים פנימיים נכנסים — חלש בהעברת סמכות פנימית.`,
          whats_missing: "מעט קישורים פנימיים מעמודים אחרים באתר אל העמוד הזה.",
          action: "לקשר לעמוד זה ממאמרים/עמודים רלוונטיים באתר, עם טקסט עוגן מדויק (למשל מאמר בנושא → עמוד השירות).",
          potential: "medium", est_visits: Math.round((ps.impressions / m) * 0.01), effort: "low", confidence: "medium",
          score: (ps.impressions || 0) * 0.12,
        });
      }
    }

    // Replace pending, keep actioned
    await sb.from("recommendations").delete().eq("client_id", client_id).eq("status", "pending").is("rec_key", null); // never the approved jobs
    // de-dup within this batch by dedupe_key (keep highest score)
    const byKey = new Map<string, any>();
    for (const r of recs) { const ex = byKey.get(r.dedupe_key); if (!ex || r.score > ex.score) byKey.set(r.dedupe_key, r); }
    const finalRows = [...byKey.values()];
    if (finalRows.length > 0) {
      const { error } = await sb.from("recommendations").insert(finalRows);
      if (error) throw new Error(error.message);
    }
    return jsonResponse({ count: finalRows.length, months: m });
  } catch (e) {
    return errorResponse(`שגיאה ביצירת ההמלצות: ${(e as Error).message}`, 500);
  }
});
