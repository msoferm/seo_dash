import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Database, RefreshCw, Upload, ScanSearch, Sparkles, ChevronDown, ChevronUp } from "lucide-react";
import * as api from "../api";
import type { UploadedDataset } from "../api";
import { periodText } from "../lib/period";

const fmtDate = (d: string) => new Date(d).toLocaleDateString("he-IL");

/** The most recent upload "batch" (files uploaded within 15 minutes of the newest one). */
export function latestBatch(datasets: UploadedDataset[]): UploadedDataset[] {
  if (!datasets.length) return [];
  const t0 = new Date(datasets[0].created_at).getTime();
  return datasets.filter((d) => t0 - new Date(d.created_at).getTime() < 15 * 60000);
}

const decodeUrl = (u: string) => { try { return decodeURIComponent(u).replace(/^https?:\/\/[^/]+/i, "") || "/"; } catch { return u; } };

/** Totals of an upload batch, split into "arrived" / "new" / "already known". */
export interface BatchTotals { files: number; kwTotal: number; pagesTotal: number; newKws: string[]; newPages: string[]; period?: string | null; date?: string | null }
export function batchTotals(batch: { kw_count?: number | null; page_count?: number | null; new_keywords?: string[] | null; new_pages?: string[] | null }[]): BatchTotals {
  return {
    files: batch.length,
    kwTotal: batch.reduce((s, d) => s + (d.kw_count || 0), 0),
    pagesTotal: batch.reduce((s, d) => s + (d.page_count || 0), 0),
    newKws: [...new Set(batch.flatMap((d) => d.new_keywords || []))],
    newPages: [...new Set(batch.flatMap((d) => d.new_pages || []))],
  };
}

/** The clear breakdown: what arrived · how much of it is new (with the list) · how much was already known. */
export function BatchBreakdown({ t, title, compact }: { t: BatchTotals; title?: React.ReactNode; compact?: boolean }) {
  const [openKw, setOpenKw] = useState(!compact);
  const [openPg, setOpenPg] = useState(false);
  const hasNew = t.newKws.length > 0 || t.newPages.length > 0;
  const knownKw = Math.max(0, t.kwTotal - t.newKws.length);
  const knownPg = Math.max(0, t.pagesTotal - t.newPages.length);
  return (
    <div className={`rounded-lg border ${hasNew ? "border-violet-200 bg-violet-50 text-violet-900" : "border-slate-200 bg-white text-slate-700"} ${compact ? "px-3 py-1.5 text-xs" : "px-3 py-2 text-sm"} space-y-0.5`}>
      {title && <div className="font-semibold flex items-center gap-1.5">{hasNew && <Sparkles size={compact ? 13 : 15} className="text-violet-600" />}{title}</div>}
      <div><b>מה הגיע:</b> {t.kwTotal.toLocaleString()} מילות מפתח · {t.pagesTotal.toLocaleString()} דפים · {t.files} {t.files === 1 ? "קובץ" : "קבצים"}{t.period ? ` · תקופה: ${t.period}` : ""}{t.date ? ` · הועלה ${t.date}` : ""}</div>
      <div>
        <b>מתוכן חדשות (עוד לא נבדקו · מסומנות בסגול בביטויי יעד):</b>{" "}
        <span className={t.newKws.length ? "font-semibold text-violet-800" : ""}>{t.newKws.length} מילות מפתח</span> ·{" "}
        <span className={t.newPages.length ? "font-semibold text-violet-800" : ""}>{t.newPages.length} דפים</span>
        {t.newKws.length > 0 && <button className="mr-2 text-violet-700 hover:underline inline-flex items-center gap-0.5" onClick={() => setOpenKw((o) => !o)}>{openKw ? <ChevronUp size={12} /> : <ChevronDown size={12} />} המילים</button>}
        {t.newPages.length > 0 && <button className="mr-2 text-violet-700 hover:underline inline-flex items-center gap-0.5" onClick={() => setOpenPg((o) => !o)}>{openPg ? <ChevronUp size={12} /> : <ChevronDown size={12} />} הדפים</button>}
      </div>
      {openKw && t.newKws.length > 0 && <div className="text-xs bg-white/70 rounded px-2 py-1"><b>מילות מפתח חדשות:</b> {t.newKws.slice(0, 300).join(", ")}{t.newKws.length > 300 ? ` ועוד ${t.newKws.length - 300}` : ""}</div>}
      {openPg && t.newPages.length > 0 && <div className="text-xs bg-white/70 rounded px-2 py-1" dir="rtl"><b>דפים חדשים:</b> {t.newPages.slice(0, 100).map(decodeUrl).join(" · ")}</div>}
      <div className="text-slate-500"><b>כבר מוכרות ונבדקו:</b> {knownKw.toLocaleString()} מילות מפתח · {knownPg.toLocaleString()} דפים</div>
    </div>
  );
}

/** "What is new": the latest upload batch (arrived / new / known), the latest scan, and unreviewed new keywords. */
export function NewDataNotice({ cid, compact }: { cid: number; compact?: boolean }) {
  const { data: datasets } = useQuery({ queryKey: ["datasets", cid], queryFn: () => api.listDatasets(cid), enabled: !!cid });
  const { data: scan } = useQuery({ queryKey: ["site-scan", cid], queryFn: () => api.getLatestSiteScan(cid), enabled: !!cid });
  const { data: seen } = useQuery({ queryKey: ["kw-seen", cid], queryFn: () => api.listSeenKeywords(cid), enabled: !!cid });
  const [openScan, setOpenScan] = useState(false);
  const batch = latestBatch(datasets || []);
  const t = batchTotals(batch);
  const scanNew = scan?.status === "done" ? scan.new_pages || [] : [];
  const scanGone = scan?.status === "done" ? scan.removed_pages || [] : [];
  const unacked = (seen || []).filter((s) => !s.acknowledged_at).length;
  const batchHasNew = t.newKws.length > 0 || t.newPages.length > 0;
  // In the tab banners show the batch only when it brought something new; on the upload page always.
  const showBatch = batch.length > 0 && (!compact || batchHasNew);
  if (!showBatch && !scanNew.length && !scanGone.length && !unacked) return null;
  return (
    <div className="space-y-1.5">
      {showBatch && <BatchBreakdown compact={compact} t={{ ...t, date: fmtDate(batch[0].created_at), period: periodText(batch[0]) }} title={compact ? "ההעלאה האחרונה" : "ההעלאה האחרונה: מה הגיע ומה חדש"} />}
      {(scanNew.length > 0 || scanGone.length > 0) && (
        <div className={`rounded-lg border border-violet-200 bg-violet-50 text-violet-900 ${compact ? "px-3 py-1.5 text-xs" : "px-3 py-2 text-sm"}`}>
          <Sparkles size={compact ? 13 : 15} className="inline text-violet-600 ml-1" />
          <b>סריקת האתר האחרונה:</b> {scanNew.length} דפים חדשים · {scanGone.length} דפים שכבר לא נמצאו
          <button className="mr-2 text-violet-700 hover:underline inline-flex items-center gap-0.5" onClick={() => setOpenScan((o) => !o)}>{openScan ? <ChevronUp size={12} /> : <ChevronDown size={12} />} פירוט</button>
          {openScan && (
            <div className="mt-1 text-xs space-y-0.5">
              {scanNew.length > 0 && <div><b>חדשים:</b> {scanNew.map((p) => p.title || decodeUrl(p.url)).join(" · ")}</div>}
              {scanGone.length > 0 && <div><b>לא נמצאו:</b> {scanGone.map((p) => p.title || decodeUrl(p.url)).join(" · ")}</div>}
            </div>
          )}
        </div>
      )}
      {unacked > 0 && (
        <div className={`rounded-lg border border-violet-200 bg-violet-50 text-violet-900 ${compact ? "px-3 py-1.5 text-xs" : "px-3 py-2 text-sm"}`}>
          <Sparkles size={compact ? 13 : 15} className="inline text-violet-600 ml-1" />
          <b>{unacked}</b> מילות מפתח חדשות (מקבצים או מהסנכרון של Search Console) עוד לא נבדקו. הן מסומנות בסגול בלשונית <Link to={`/clients/${cid}/structure`} className="underline font-medium">ביטויי יעד</Link>.
        </div>
      )}
    </div>
  );
}

/**
 * Banner at the top of a tab: which uploaded files this tab relies on (with how many keywords
 * each brought and the period it covers), the latest site scan, and what's new.
 * `match` filters datasets by source (substring, case-insensitive); omit to show all.
 * `onRefresh` lets the page run its own full refresh (and report what changed).
 */
export default function DataSourceBanner({ cid, match, onRefresh, refreshing, hideUploadLink, hideNotice }: { cid: number; match?: string[]; onRefresh?: () => void; refreshing?: boolean; hideUploadLink?: boolean; hideNotice?: boolean }) {
  const qc = useQueryClient();
  const [showFiles, setShowFiles] = useState(false);
  const { data: datasets, isFetching } = useQuery({ queryKey: ["datasets", cid], queryFn: () => api.listDatasets(cid), enabled: !!cid });
  const { data: scan } = useQuery({ queryKey: ["site-scan", cid], queryFn: () => api.getLatestSiteScan(cid), enabled: !!cid });
  const { data: fileKws } = useQuery({ queryKey: ["uploaded-kws", cid], queryFn: () => api.getUploadedKeywords(cid), enabled: !!cid });

  const rel = (datasets || []).filter((d) => !match || match.some((m) => (d.source || "").toLowerCase().includes(m.toLowerCase())));
  const latest: UploadedDataset | undefined = rel[0]; // listDatasets is newest-first
  const scanDone = scan && scan.status === "done";
  const refresh = () => {
    if (onRefresh) return onRefresh();
    for (const k of ["datasets", "site-scan", "uploaded-kws", "kw-seen"]) qc.invalidateQueries({ queryKey: [k, cid] });
  };

  return (
    <div className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs space-y-1.5">
      <div className="flex items-start gap-2">
        <Database size={14} className={`mt-0.5 shrink-0 ${latest ? "text-brand-600" : "text-slate-400"}`} />
        <div className="flex-1 min-w-0 text-slate-600">
          {latest ? (
            <>
              מבוסס גם על נתונים שהועלו: <span className="font-medium text-slate-800">{latest.source}</span>
              {latest.filename ? ` · ${latest.filename}` : ""}
              {latest.kw_count ? <> · <b className="text-slate-800">{latest.kw_count.toLocaleString()} מילות מפתח</b></> : ""}
              {latest.page_count ? <> · <b className="text-slate-800">{latest.page_count.toLocaleString()} דפים</b></> : ""}
              {periodText(latest) ? ` · תקופה: ${periodText(latest)}` : ""}
              {` · הועלה ${fmtDate(latest.created_at)}`}
              {rel.length > 1 && (
                <button className="mr-1 text-brand-600 hover:underline inline-flex items-center gap-0.5" onClick={() => setShowFiles((s) => !s)}>
                  · ועוד {rel.length - 1} קבצים {showFiles ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                </button>
              )}
              {(fileKws?.length || 0) > 0 && <span> · סה"כ <b className="text-slate-800">{fileKws!.length.toLocaleString()}</b> מילות מפתח שונות מכל הקבצים</span>}
            </>
          ) : (
            <span className="text-slate-500">לא הועלו קבצים רלוונטיים ללשונית זו.</span>
          )}
        </div>
        <button className="text-slate-500 hover:text-brand-600 inline-flex items-center gap-1 shrink-0" title="עדכן את הלשונית עם הנתונים האחרונים" onClick={refresh}>
          <RefreshCw size={13} className={isFetching || refreshing ? "animate-spin" : ""} /> עדכן
        </button>
        {!hideUploadLink && <Link to={`/clients/${cid}/upload`} className="text-brand-600 hover:underline inline-flex items-center gap-1 shrink-0"><Upload size={13} /> העלאת נתונים</Link>}
      </div>
      {showFiles && (
        <ul className="mr-6 text-slate-600 space-y-0.5">
          {rel.map((d) => (
            <li key={d.id}>
              <span className="font-medium text-slate-800">{d.filename || "קובץ"}</span> · {d.data_type || d.source} · {d.row_count.toLocaleString()} שורות
              {d.kw_count ? <> · <b>{d.kw_count.toLocaleString()} מילות מפתח</b></> : ""}
              {d.page_count ? <> · <b>{d.page_count.toLocaleString()} דפים</b></> : ""}
              {periodText(d) ? ` · ${periodText(d)}` : ""} · הועלה {fmtDate(d.created_at)}
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-2 text-slate-600">
        <ScanSearch size={14} className={`shrink-0 ${scanDone ? "text-brand-600" : "text-amber-600"}`} />
        {scanDone ? (
          <span>סריקת דפי האתר: <b className="text-slate-800">{new Date(scan!.finished_at || scan!.started_at).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" })}</b> · <b className="text-slate-800">{scan!.pages_total}</b> דפים נסרקו ({scan!.pages_ok} עם טקסט תקין){scan!.new_pages?.length ? ` · ${scan!.new_pages.length} דפים חדשים מאז הסריקה הקודמת` : ""}</span>
        ) : scan?.status === "running" ? (
          <span>סריקת דפי האתר רצה עכשיו…</span>
        ) : (
          <span className="text-amber-700">דפי האתר עוד לא נסרקו. אפשר לסרוק בלשונית <Link to={`/clients/${cid}/upload`} className="underline">העלאת נתונים</Link>.</span>
        )}
      </div>
      {!hideNotice && <NewDataNotice cid={cid} compact />}
    </div>
  );
}
