/**
 * POST { rec_id, modification? }
 * Applies a recommendation.
 *
 * Approved jobs (from "ביטויי יעד ועמודי יעד", rec_key set) — the careful paths:
 *  - title_meta   → writes ONLY the SEO title + meta description (Yoast/RankMath, through the site plugin).
 *                   The page's visible H1 and its content are never touched.
 *  - new_content / improve_page → a blog proposal carrying the full writing guide (a rewrite is written as a
 *                   WordPress draft). Nothing changes on the live page here; the job stays open.
 *  - internal_link / cannibalization / site_structure → manual work on the site; nothing is marked done here.
 *
 * Older, un-approved recommendations (no rec_key) keep the previous behaviour:
 *  - page-edit types → edit the live WordPress page (reversible via revisions); new_content → blog proposal;
 *    others → marked done.
 * rev: 2026-11-17a
 */
import { handleCors, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { requireTeamMember } from "../_shared/supabase.ts";
import { applyPageFix, applySeoMeta } from "../_shared/wpfix.ts";

const PAGE_EDIT = new Set(["title_meta", "improve_page", "add_keywords"]);

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  try {
    const { sb } = await requireTeamMember(req);
    const { rec_id, modification } = await req.json();
    if (!rec_id) return errorResponse("חסר rec_id", 400);
    const { data: r } = await sb.from("recommendations").select("*").eq("id", rec_id).maybeSingle();
    if (!r) return errorResponse("ההמלצה לא נמצאה", 404);
    if (r.status !== "pending") return errorResponse("ההצעה הזו כבר טופלה", 409);

    // Snapshot the page's recent clicks (impact baseline) before applying.
    let clicksBefore: number | null = null;
    if (r.page) {
      try {
        const to = new Date().toISOString().slice(0, 10);
        const fromD = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
        const { data: ps } = await sb.rpc("gsc_page_stats", { p_client_id: r.client_id, p_from: fromD, p_to: to });
        const norm = (u: string) => (u || "").replace(/\/+$/, "").toLowerCase();
        clicksBefore = ((ps || []) as any[]).find((x) => norm(x.page) === norm(r.page))?.clicks ?? 0;
      } catch { /* ignore */ }
    }

    // ---------- Approved jobs ----------
    if (r.rec_key) {
      if (r.type === "title_meta") {
        const m = r.brief?.meta;
        if (!r.page || !m || (!m.new_title && !m.new_meta)) return errorResponse("אין בהצעה כותרת או תיאור לעדכון", 400);
        const { data: cw } = await sb.from("client_wordpress").select("*").eq("client_id", r.client_id).maybeSingle();
        if (!cw) return errorResponse("חבר WordPress כדי לעדכן מהמערכת, או עדכן ידנית וסמן \"בוצע\"", 400);
        const res = await applySeoMeta(cw, r.page, m.new_title || null, m.new_meta || null);
        if (!res.applied) return errorResponse(res.note, 422);
        await sb.from("recommendations").update({ status: "applied", applied_note: res.note, applied_at: new Date().toISOString(), clicks_before: clicksBefore }).eq("id", rec_id);
        return jsonResponse({ applied: true, note: res.note });
      }
      if ((r.type === "new_content" || r.type === "improve_page") && r.brief) {
        if (r.blog_post_id) {
          const { data: ex } = await sb.from("blog_posts").select("id, status").eq("id", r.blog_post_id).maybeSingle();
          if (ex && ["proposed", "draft"].includes(ex.status)) return jsonResponse({ applied: false, note: "כבר נשלח לבלוג האוטומטי — ממשיכים משם." });
        }
        const rewrite = r.brief.kind === "rewrite" ? (r.brief.target_url || r.page) : null;
        const { data: bp, error } = await sb.from("blog_posts").insert({
          client_id: r.client_id, keyword: r.brief.main_keyword || r.keyword || (r.keywords || [])[0] || r.title, status: "proposed", rec_id: r.id, brief: r.brief,
          word_count: rewrite ? 900 : 1200, target_url: rewrite,
          title: rewrite ? `שכתוב העמוד ${r.brief.page_label || r.page}` : (r.brief.outline?.h1 || String(r.title).replace(/^ליצור עמוד חדש:\s*/, "")),
          reason: `מתוך ההמלצה שאושרה: ${r.brief.rec_title}\n${r.action || ""}${modification ? `\nהערה: ${modification}` : ""}`,
        }).select("id").single();
        if (error || !bp) return errorResponse(error?.code === "23505" ? "כבר נשלח לבלוג האוטומטי" : `לא הצלחתי ליצור הצעה בבלוג האוטומטי: ${error?.message || ""}`, error?.code === "23505" ? 409 : 500);
        await sb.from("recommendations").update({ blog_post_id: bp.id }).eq("id", rec_id);
        return jsonResponse({ applied: false, note: rewrite
          ? "נשלח לבלוג האוטומטי עם מדריך הכתיבה. השכתוב ייכתב שם כטיוטה בוורדפרס — העמוד החי לא משתנה עד שתעביר את התוכן."
          : "נשלח לבלוג האוטומטי עם מדריך הכתיבה — המשימה תסומן כבוצעה כשהמאמר יפורסם." });
      }
      // Links / merging pages / site structure: real work on the site that only a person does.
      return jsonResponse({ applied: false, note: "זו פעולה שמבצעים ידנית באתר (הפרטים בכרטיס). אחרי שביצעת — לחץ \"בוצע\"." });
    }

    // ---------- Older recommendations ----------
    if (PAGE_EDIT.has(r.type)) {
      if (!r.page) return errorResponse("אין עמוד יעד להמלצה זו", 400);
      const { data: cw } = await sb.from("client_wordpress").select("*").eq("client_id", r.client_id).maybeSingle();
      if (!cw) return errorResponse("חבר WordPress כדי לבצע את התיקון", 400);
      const instruction = [r.action, r.example ? `דוגמה מאושרת ליישום: ${r.example}` : "", modification ? `הנחיה נוספת: ${modification}` : ""].filter(Boolean).join("\n");
      const res = await applyPageFix(cw, r.page, instruction);
      if (!res.applied) {
        // Nothing actually changed on the live site — stay honest, leave it actionable.
        return errorResponse(res.note, 422);
      }
      await sb.from("recommendations").update({ status: "applied", applied_note: res.note, applied_at: new Date().toISOString(), clicks_before: clicksBefore }).eq("id", rec_id);
      return jsonResponse({ applied: res.applied, note: res.note });
    }

    if (r.type === "new_content") {
      const { error } = await sb.from("blog_posts").insert({ client_id: r.client_id, keyword: r.keyword, title: `הצעת מאמר: ${r.keyword}`, reason: `מהמלצות: ${r.opportunity}`, status: "proposed" });
      if (error) return errorResponse(`לא הצלחתי ליצור הצעת מאמר: ${error.message}`, 500);
      const note = "נוצרה הצעת מאמר בטאב 'בלוג אוטומטי' — אשר שם כדי לכתוב ולפרסם.";
      await sb.from("recommendations").update({ status: "done", applied_note: note, applied_at: new Date().toISOString(), clicks_before: clicksBefore }).eq("id", rec_id);
      return jsonResponse({ applied: true, note });
    }

    // cannibalization / internal_link / performance_drop → manual
    const note = "סומן כבוצע — פעולה זו דורשת החלטה ידנית/רב-עמודית.";
    await sb.from("recommendations").update({ status: "done", applied_note: note, applied_at: new Date().toISOString(), clicks_before: clicksBefore }).eq("id", rec_id);
    return jsonResponse({ applied: true, note });
  } catch (e) {
    return errorResponse((e as Error).message, 500);
  }
});
