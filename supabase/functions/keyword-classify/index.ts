/**
 * POST { client_id, keywords: [{ term, impressions }] }   (up to 400 keywords per call — the UI sends chunks)
 * Marks keywords that are NOT relevant to the client's business (so the team can keep them out of the
 * full structure analysis). Returns { irrelevant: [{ term, reason }] }. Nothing is saved here.
 * rev: 2026-11-15a
 */
import { handleCors, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { requireTeamMember } from "../_shared/supabase.ts";
import { callClaude, DEFAULT_MODEL, textOf, extractJson } from "../_shared/anthropic.ts";

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  try {
    const { sb } = await requireTeamMember(req);
    const { client_id, keywords } = await req.json();
    if (!client_id || !Array.isArray(keywords) || !keywords.length) return errorResponse("חסרות מילות מפתח", 400);
    if (keywords.length > 400) return errorResponse("עד 400 מילים בכל בקשה", 400);

    const { data: client } = await sb.from("clients").select("name, domain, notes").eq("id", client_id).maybeSingle();
    const { data: pages } = await sb.from("pages").select("title, url").eq("client_id", client_id).not("title", "is", null).limit(80);
    const siteContext = [
      `לקוח: ${client?.name || ""} (${client?.domain || ""})`,
      client?.notes ? `הערות על העסק: ${String(client.notes).slice(0, 800)}` : "",
      (pages || []).length ? `כותרות דפים באתר: ${(pages || []).map((p: any) => p.title).filter(Boolean).slice(0, 80).join(" | ")}` : "",
    ].filter(Boolean).join("\n");

    const list = keywords.map((k: any, i: number) => `${i + 1}. ${String(k.term).slice(0, 120)}`).join("\n");
    const system =
      "אתה מומחה SEO. בהינתן תיאור של אתר ורשימת מילות מפתח שהאתר קיבל עליהן חשיפות בגוגל, סמן רק מילים שאינן רלוונטיות לעסק: " +
      "נושא אחר לגמרי, מוצר/שירות שהעסק לא מציע, חיפוש של מתחרה או מותג אחר שאין לו קשר, חיפושי ניווט לאתרים אחרים, משרות, או מילים חסרות משמעות. " +
      "מילה שקשורה לתחום העסק, גם אם היא כללית, נחשבת רלוונטית. אם יש ספק — רלוונטית. " +
      "החזר אך ורק JSON: {\"irrelevant\":[{\"n\":מספר המילה,\"reason\":\"סיבה קצרה בעברית (עד 8 מילים)\"}]}. אם כולן רלוונטיות החזר {\"irrelevant\":[]}. התחל ישירות ב-{.";
    const resp = await callClaude({ model: DEFAULT_MODEL, max_tokens: 4000, system, messages: [{ role: "user", content: `${siteContext}\n\nמילות המפתח:\n${list}` }] });
    let out: any;
    try { out = extractJson(textOf(resp)); } catch { return errorResponse("הסיווג לא הצליח (תשובה לא תקינה). נסה שוב.", 502); }
    const irrelevant = (out?.irrelevant || [])
      .map((x: any) => ({ k: keywords[Number(x.n) - 1], reason: String(x.reason || "").slice(0, 120) }))
      .filter((x: any) => x.k)
      .map((x: any) => ({ term: x.k.term, reason: x.reason }));
    return jsonResponse({ irrelevant });
  } catch (e) {
    return errorResponse(`שגיאה בסיווג: ${(e as Error).message}`, 500);
  }
});
