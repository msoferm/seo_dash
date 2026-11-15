/**
 * POST { client_id, filename, content }   (content = raw CSV/TSV text)
 * Auto-detects the source, columns and date range with Claude (from the header + a few
 * sample rows), normalizes all rows in code, and stores them for cross-source joining.
 * Optional: date_from/date_to/period_label (the period the user says the file covers — overrides
 * detection), storage_path (the original file in the "uploads" bucket).
 * Also reports what is NEW in the file: keywords never seen before for this client (they are
 * registered in kw_seen as unacknowledged → shown in light purple in the structure tab) and pages.
 * rev: 2026-11-15a
 */
import { handleCors, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { requireTeamMember } from "../_shared/supabase.ts";
import { callClaude, DEFAULT_MODEL, textOf, extractJson } from "../_shared/anthropic.ts";

function parseDelimited(text: string): string[][] {
  const t = text.replace(/^﻿/, "");
  const delim = (t.split("\n")[0].match(/\t/g) || []).length > (t.split("\n")[0].match(/,/g) || []).length ? "\t" : ",";
  const rows: string[][] = []; let field = ""; let row: string[] = []; let q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) {
      if (ch === '"') { if (t[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(field); field = ""; }
    else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (ch === "\r") { /* skip */ }
    else field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}
function num(v: string): number | null {
  if (v == null) return null;
  let s = String(v).replace(/[,%\s₪$]/g, "").trim();
  if (s === "" || s === "-") return null;
  const n = parseFloat(s);
  return isNaN(n) ? null : n;
}

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  try {
    const { sb } = await requireTeamMember(req);
    const body = await req.json();
    const { client_id, filename, content } = body;
    const userFrom = body.date_from || null, userTo = body.date_to || null;
    if (!client_id || !content) return errorResponse("חסר קובץ", 400);

    const table = parseDelimited(content);
    if (table.length < 2) return errorResponse("הקובץ ריק או לא תקין", 400);
    const headers = table[0].map((h) => h.trim());
    const dataRows = table.slice(1);

    // Detect source + column mapping from header + samples
    const sample = dataRows.slice(0, 5).map((r) => headers.map((h, i) => `${h}: ${r[i] ?? ""}`).join(" | ")).join("\n");
    const system =
      "אתה מזהה מקור של קובץ נתוני SEO. בהינתן שמות העמודות ודוגמאות שורות, זהה את המקור ומפה עמודות. " +
      "החזר אך ורק JSON: {\"source\":\"Google Search Console|Google Analytics 4|ZEFO|Google Keyword Planner|אחר\",\"data_type\":\"תיאור קצר\",\"date_from\":\"YYYY-MM-DD או null\",\"date_to\":\"YYYY-MM-DD או null\",\"columns\":{\"page\":\"שם עמודה או null\",\"query\":\"...\",\"keyword\":\"...\",\"clicks\":\"...\",\"impressions\":\"...\",\"ctr\":\"...\",\"position\":\"...\",\"sessions\":\"...\",\"conversions\":\"...\",\"monthly_searches\":\"עמודת נפח חיפוש חודשי (Avg monthly searches) או null\",\"competition\":\"עמודת תחרות או null\"}}. " +
      "מפה כל שדה לשם העמודה בקובץ (בדיוק כפי שמופיע) או null אם אין. התחל ישירות ב-{.";
    const resp = await callClaude({ model: DEFAULT_MODEL, max_tokens: 800, system, messages: [{ role: "user", content: `עמודות: ${headers.join(" | ")}\n\nדוגמאות:\n${sample}` }] });
    let det: any;
    try { det = extractJson(textOf(resp)); } catch { return errorResponse("לא הצלחתי לזהות את מבנה הקובץ. נסה קובץ אחר.", 502); }

    const cols = det.columns || {};
    const idx = (name: string | null | undefined) => (name ? headers.findIndex((h) => h.toLowerCase() === String(name).toLowerCase()) : -1);
    const map = { page: idx(cols.page), query: idx(cols.query), keyword: idx(cols.keyword), clicks: idx(cols.clicks), impressions: idx(cols.impressions), ctr: idx(cols.ctr), position: idx(cols.position), sessions: idx(cols.sessions), conversions: idx(cols.conversions), monthly_searches: idx(cols.monthly_searches), competition: idx(cols.competition) };

    const { data: ds, error: dsErr } = await sb.from("uploaded_datasets").insert({
      client_id, filename: filename || null, source: det.source || "אחר", data_type: det.data_type || null,
      date_from: userFrom || (det.date_from && det.date_from !== "null" ? det.date_from : null),
      date_to: userTo || (det.date_to && det.date_to !== "null" ? det.date_to : null),
      period_label: body.period_label || null, storage_path: body.storage_path || null,
      row_count: dataRows.length, mapping: det.columns || {},
    }).select("id").single();
    if (dsErr) throw new Error(dsErr.message);

    const rows = dataRows.map((r) => ({
      dataset_id: ds.id, client_id,
      page: map.page >= 0 ? (r[map.page] || null) : null,
      query: map.query >= 0 ? (r[map.query] || null) : null,
      keyword: map.keyword >= 0 ? (r[map.keyword] || null) : null,
      clicks: map.clicks >= 0 ? num(r[map.clicks]) : null,
      impressions: map.impressions >= 0 ? num(r[map.impressions]) : null,
      ctr: map.ctr >= 0 ? (() => { const n = num(r[map.ctr]); return n != null && n > 1 ? n / 100 : n; })() : null,
      position: map.position >= 0 ? num(r[map.position]) : null,
      sessions: map.sessions >= 0 ? num(r[map.sessions]) : null,
      conversions: map.conversions >= 0 ? num(r[map.conversions]) : null,
    }));
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await sb.from("uploaded_rows").insert(rows.slice(i, i + 500));
      if (error) throw new Error(error.message);
    }

    // ---- What is new in this file (keywords / pages never seen before for this client) ----
    const isGscLike = /search console|analytics/i.test(String(det.source || ""));
    const kwOf = (r: any) => (r.query || (!isGscLike ? r.keyword : null) || "").trim();
    const fileKws = [...new Map(rows.map((r) => kwOf(r)).filter(Boolean).map((k) => [k.toLowerCase(), k])).values()];
    // Load ALL rows of a query page by page (no long IN-lists; errors are fatal, never "all new").
    async function loadAll<T>(q: () => any, what: string): Promise<T[]> {
      const out: T[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await q().range(from, from + 999);
        if (error) throw new Error(`בדיקת ${what} נכשלה: ${error.message}`);
        out.push(...(data || []));
        if (!data || data.length < 1000) break;
      }
      return out;
    }
    let newKeywords: string[] = [];
    if (fileKws.length) {
      // "New" = never seen before, OR seen but not yet reviewed by the team (still light purple in the
      // structure tab) — so this count always matches the purple keywords there.
      const seenRows = await loadAll<{ keyword: string; acknowledged_at: string | null }>(() => sb.from("kw_seen").select("keyword, acknowledged_at").eq("client_id", client_id).order("keyword"), "מילות מפתח מוכרות");
      const seen = new Set(seenRows.map((d) => d.keyword.toLowerCase()));
      const unreviewed = new Set(seenRows.filter((d) => !d.acknowledged_at).map((d) => d.keyword.toLowerCase()));
      const neverSeen = fileKws.filter((k) => !seen.has(k.toLowerCase()));
      newKeywords = fileKws.filter((k) => !seen.has(k.toLowerCase()) || unreviewed.has(k.toLowerCase()));
      for (let i = 0; i < neverSeen.length; i += 500) {
        const { error } = await sb.from("kw_seen").upsert(neverSeen.slice(i, i + 500).map((k) => ({ client_id, keyword: k.toLowerCase() })), { onConflict: "client_id,keyword", ignoreDuplicates: true });
        if (error) throw new Error(`רישום מילים חדשות נכשל: ${error.message}`);
      }
    }
    // Compare pages by path, decoded (Hebrew vs %D7%..), without host / trailing slash / query.
    const normU = (u: string) => {
      let s = String(u || "").trim();
      try { s = decodeURIComponent(s); } catch { /* keep as is */ }
      return s.replace(/^https?:\/\/[^/]+/i, "").replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();
    };
    const filePages = [...new Map((rows.map((r) => r.page).filter(Boolean) as string[]).map((u) => [normU(u), u])).values()];
    let newPages: string[] = [];
    if (filePages.length) {
      const known = new Set<string>();
      const pg = await loadAll<{ url: string }>(() => sb.from("pages").select("url").eq("client_id", client_id).order("id"), "דפים מוכרים");
      for (const p of pg) known.add(normU(p.url));
      const prev = await loadAll<{ page: string }>(() => sb.from("uploaded_rows").select("page").eq("client_id", client_id).neq("dataset_id", ds.id).not("page", "is", null).order("id"), "דפים מקבצים קודמים");
      for (const p of prev) known.add(normU(p.page));
      newPages = filePages.filter((u) => !known.has(normU(u)));
    }
    const { error: upErr } = await sb.from("uploaded_datasets").update({ kw_count: fileKws.length, page_count: filePages.length, new_keywords: newKeywords.slice(0, 2000), new_pages: newPages.slice(0, 500) }).eq("id", ds.id);
    if (upErr) throw new Error(upErr.message);

    // ---- Route into canonical tables (SAFE cases only) ----
    // Keyword Planner → keywords. Isolated under source='upload-data' (replaced each upload),
    // so it never collides with the live sync or the dedicated CSV importer.
    // GSC/GA4 are intentionally NOT merged: their exports are dateless aggregates and their
    // tables sum by date with no provenance column, so merging would double-count live data.
    let routed_to: string | null = null;
    const srcLow = String(det.source || "").toLowerCase();
    const isKP = srcLow.includes("keyword planner") || (map.keyword >= 0 && map.monthly_searches >= 0 && !srcLow.includes("search console"));
    if (isKP && map.keyword >= 0) {
      const kwRows = dataRows.map((r) => ({
        client_id,
        term: (r[map.keyword] || "").trim(),
        monthly_searches: map.monthly_searches >= 0 ? (num(r[map.monthly_searches]) || 0) : 0,
        competition: map.competition >= 0 ? ((r[map.competition] || "").trim() || null) : null,
        position: map.position >= 0 ? num(r[map.position]) : null,
        source: "upload-data",
      })).filter((k) => k.term);
      if (kwRows.length) {
        await sb.from("keywords").delete().eq("client_id", client_id).eq("source", "upload-data");
        for (let i = 0; i < kwRows.length; i += 500) {
          const { error } = await sb.from("keywords").insert(kwRows.slice(i, i + 500));
          if (error) throw new Error(`routing to keywords: ${error.message}`);
        }
        routed_to = "keywords";
      }
    }

    return jsonResponse({ dataset_id: ds.id, source: det.source, data_type: det.data_type, row_count: dataRows.length, columns: det.columns, date_from: userFrom || det.date_from, date_to: userTo || det.date_to, routed_to, kw_count: fileKws.length, page_count: filePages.length, new_keywords: newKeywords, new_pages: newPages });
  } catch (e) {
    return errorResponse(`שגיאה בהעלאה: ${(e as Error).message}`, 500);
  }
});
