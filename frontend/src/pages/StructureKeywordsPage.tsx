import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Network, Search, ExternalLink, AlertTriangle, Check, X, Loader2, Save, Target, FileText, Sparkles, StickyNote, ChevronDown, ChevronUp, FolderCheck, Undo2, Layers3, Filter, Trash2, RotateCcw, FileSpreadsheet, RefreshCw } from "lucide-react";
import { Md } from "../components/RichText";
import { useFocusTarget } from "../components/useFocusTarget";
import * as api from "../api";
import type { KwPageRow, KeywordTarget } from "../api";
import PageHeader from "../components/PageHeader";
import DataSourceBanner from "../components/DataSourceBanner";
import Spinner from "../components/Spinner";
import { PageLinkContext, pathKey } from "../components/RichText";
import StructureAiPlan, { type Selection } from "../components/StructureAiPlan";
import KeywordClassifier, { SkippedKeywordsTable, useSkipKeywords } from "../components/KeywordClassifier";
import { decisionColor, SELECTED_COLOR } from "../lib/decisionColors";

/** The date `months` months before today, as yyyy-mm-dd. */
function monthsBack(months: number): string { const d = new Date(); d.setMonth(d.getMonth() - months); return fmt(d); }
const PERIODS: [number, string][] = [[1, "חודש"], [3, "3 חודשים"], [6, "6 חודשים"], [12, "12 חודשים"], [16, "16 חודשים"]];
/** "19.11.2025" */
const heDate = (iso: string) => { const [y, m, d] = iso.split("-"); return `${Number(d)}.${Number(m)}.${y}`; };
/** How long a range is, in words: whole months when it is (about) a whole number of months, else days. */
function rangeLength(from: string, to: string): string {
  const a = new Date(from), b = new Date(to);
  const days = Math.round((b.getTime() - a.getTime()) / 86400000) + 1;
  let months = (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
  const rest = b.getDate() - a.getDate();
  if (rest < -3) months--;
  if (months < 1) return `${days} ימים`;
  const exact = Math.abs(rest) <= 3 || Math.abs(rest) >= 27;
  return `${exact ? "" : "כ-"}${months === 1 ? "חודש אחד" : `${months} חודשים`} (${days} ימים)`;
}
function fmt(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function decodePath(u: string): string {
  try { return decodeURIComponent(u.replace(/^https?:\/\/[^/]+/, "")) || u; } catch { return u; }
}
const norm = (u: string) => (u || "").replace(/\/+$/, "").toLowerCase();
/** How many of the keyword's words appear in the page URL/slug (textual match for #3). */
function matchScore(term: string, url: string): number {
  const toks = term.split(/\s+/).map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2);
  if (!toks.length) return 0;
  const p = decodePath(url).toLowerCase();
  return toks.filter((t) => p.includes(t)).length;
}
function isFullMatch(term: string, url: string): boolean {
  const toks = term.split(/\s+/).map((t) => t.trim()).filter((t) => t.length >= 2);
  return toks.length > 0 && matchScore(term, url) === toks.length;
}

// --- Similar-keyword filter: light Hebrew stemming so "זיווד לרכבים מסחריים" also finds
// "זיווד רכב מסחרי", "זיווד לרכב" etc. (prefix letter + plural/adjective suffixes stripped).
const SIM_STOP = new Set(["של", "עם", "על", "את", "או", "גם", "the", "and", "for"]);
function stem(t: string): string {
  let s = t;
  if (s.length > 3 && "והבלמשכ".includes(s[0])) s = s.slice(1);
  for (const suf of ["יים", "ים", "ות", "ית", "י", "ה"]) {
    if (s.length - suf.length >= 2 && s.endsWith(suf)) { s = s.slice(0, -suf.length); break; }
  }
  return s;
}
function simTokens(s: string): string[] {
  return s.replace(/[֑-ׇ]/g, "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((t) => t.length >= 2 && !SIM_STOP.has(t));
}
function tokMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const sa = stem(a), sb = stem(b);
  if (sa === sb) return true;
  return sa.length >= 3 && sb.length >= 3 && (sa.startsWith(sb) || sb.startsWith(sa));
}
/** Share of the query's words that appear (stemmed) in the term: 0..1. */
function similarity(query: string, term: string): number {
  const qt = simTokens(query); if (!qt.length) return 0;
  const tt = simTokens(term);
  return qt.filter((q) => tt.some((t) => tokMatch(q, t))).length / qt.length;
}

/** #4: a team note on a keyword ("needs a new page" / "needs content improvement" / free text).
 * Stored on keyword_targets.notes and synced into the work plan & content suggestions. */
function NoteEditor({ cid, term, saved, onSaved }: { cid: number; term: string; saved?: KeywordTarget; onSaved: () => void }) {
  const [note, setNote] = useState(saved?.notes || "");
  const [open, setOpen] = useState(false);
  const save = useMutation({
    mutationFn: (p: { notes: string; intent?: string }) =>
      api.upsertKeywordTarget(cid, { keyword: term, page_url: saved?.page_url ?? null, intent: p.intent ?? (saved?.intent || "strengthen"), notes: p.notes.trim() || null }),
    onSuccess: () => { onSaved(); setOpen(false); },
  });
  if (!open) {
    return (
      <button className="mt-2 text-xs text-slate-500 hover:text-brand-600 inline-flex items-center gap-1" onClick={() => setOpen(true)}>
        <StickyNote size={13} /> {saved?.notes ? "ערוך הערה למערכת" : "הוסף הערה למערכת"}
      </button>
    );
  }
  return (
    <div className="mt-2 bg-amber-50/60 border border-amber-200 rounded-lg p-2 space-y-2">
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="text-xs text-slate-500">הערה מהירה:</span>
        <button className="badge bg-white border border-amber-300 text-amber-700 hover:bg-amber-100" onClick={() => save.mutate({ notes: note.trim() || "דורש כתיבת דף חדש", intent: "new_page" })}>דורש כתיבת דף חדש</button>
        <button className="badge bg-white border border-amber-300 text-amber-700 hover:bg-amber-100" onClick={() => save.mutate({ notes: note.trim() || "דורש שיפור תוכן לעמוד", intent: "strengthen" })}>דורש שיפור תוכן</button>
      </div>
      <textarea className="input py-1 text-sm w-full" rows={2} placeholder="הערה חופשית למערכת (תיכנס לתכנית העבודה ולהצעות שיפור התוכן)..." value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="flex items-center gap-1.5">
        <button className="btn-primary text-xs py-1 px-2" onClick={() => save.mutate({ notes: note })} disabled={save.isPending}>
          {save.isPending ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} שמור הערה
        </button>
        <button className="text-xs py-1 px-2 rounded text-slate-500 hover:bg-white" onClick={() => setOpen(false)}>סגור</button>
        {save.isError && <span className="text-xs text-rose-600">{(save.error as any)?.message}</span>}
      </div>
    </div>
  );
}

/** #3: per-keyword target editor — choose the page that should own this keyword (or a new page).
 * New (just-written) pages appear as purple "🆕" options until chosen. */
function TargetEditor({ cid, term, candidates, newUrls, saved, onSaved }: { cid: number; term: string; candidates: string[]; newUrls: Set<string>; saved?: KeywordTarget; onSaved: () => void }) {
  const NEW = "__new__";
  const initSel = saved ? (saved.intent === "new_page" ? NEW : (saved.page_url || candidates[0] || NEW)) : (candidates[0] || NEW);
  const [sel, setSel] = useState<string>(initSel);
  const [newUrl, setNewUrl] = useState<string>(saved?.intent === "new_page" ? (saved.page_url || "") : "");
  const save = useMutation({
    mutationFn: () => {
      if (sel === NEW) return api.upsertKeywordTarget(cid, { keyword: term, page_url: newUrl.trim() || null, intent: "new_page", notes: saved?.notes ?? null });
      return api.upsertKeywordTarget(cid, { keyword: term, page_url: sel, intent: "strengthen", notes: saved?.notes ?? null });
    },
    onSuccess: onSaved,
  });
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5 bg-slate-50 rounded-lg p-2">
      <Target size={14} className="text-brand-600 shrink-0" />
      <span className="text-xs text-slate-500">עמוד יעד:</span>
      <select className="input py-1 text-xs w-auto max-w-[280px]" value={sel} onChange={(e) => setSel(e.target.value)}>
        {candidates.map((p) => <option key={p} value={p}>{newUrls.has(norm(p)) ? "🆕 " : ""}{decodePath(p)}</option>)}
        <option value={NEW}>➕ עמוד חדש (לכתוב מאמר)</option>
      </select>
      {sel === NEW && (
        <input className="input py-1 text-xs w-56" placeholder="כתובת עמוד חדש (אופציונלי)" value={newUrl} onChange={(e) => setNewUrl(e.target.value)} />
      )}
      <button className="btn-primary text-xs py-1 px-2" onClick={() => save.mutate()} disabled={save.isPending}>
        {save.isPending ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} שמור יעד
      </button>
      {save.isSuccess && <span className="text-xs text-emerald-600">נשמר ✓</span>}
      {save.isError && <span className="text-xs text-rose-600">{(save.error as any)?.message}</span>}
    </div>
  );
}

export default function StructureKeywordsPage() {
  const { clientId } = useParams();
  const cid = Number(clientId);
  const qc = useQueryClient();

  const today = new Date();
  const [from, setFrom] = useState(monthsBack(3));
  const [to, setTo] = useState(fmt(today));
  const [q, setQ] = useState("");
  const [onlyCannibal, setOnlyCannibal] = useState(false);
  const [definedOpen, setDefinedOpen] = useState(false); // #1b: the "defined pages" folder
  const [posMax, setPosMax] = useState("");   // #3a: show only rows ranked at/above this position
  const [imprMin, setImprMin] = useState("");  // #3a: show only rows with at least this many impressions
  const [simQ, setSimQ] = useState("");        // general filter: keywords similar to this text
  const [urlFilter, setUrlFilter] = useState(""); // general filter: keywords that share this ranking URL (normalized)
  const [filterMode, setFilterMode] = useState<"kw" | "url" | "both">("kw");
  const [flash, setFlash] = useState<string | null>(null);
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const { data: client } = useQuery({ queryKey: ["client", cid], queryFn: () => api.getClient(cid), enabled: !!cid });
  // Every keyword: no impressions floor (it used to hide keywords under 10 impressions).
  const { data: rows, isLoading, refetch, isFetching } = useQuery({ queryKey: ["kw-map", cid, from, to], queryFn: () => api.getKeywordPageMap(cid, from, to, 1), enabled: !!cid });
  // The full Search Console data for exactly these dates (the per-day detail the system keeps is missing many rows).
  // Fetched when the tab opens and at most once every 12 hours; the keyword table reloads when it arrives.
  const gscRange = useQuery({
    queryKey: ["gsc-range", cid, from, to], enabled: !!cid && !!from && !!to, retry: false, staleTime: 10 * 60000,
    queryFn: async () => {
      const r = await api.ensureGscRange(cid, from, to);
      if (r.fetched) await qc.invalidateQueries({ queryKey: ["kw-map", cid, from, to] });
      return r;
    },
  });
  const [forcing, setForcing] = useState(false);
  const refreshAll = async () => {
    setForcing(true);
    try { await api.ensureGscRange(cid, from, to, true); await qc.invalidateQueries({ queryKey: ["gsc-range", cid, from, to] }); } catch { /* shown through gscRange on the next load */ }
    finally { setForcing(false); }
    await refetch();
  };
  const { data: targets } = useQuery({ queryKey: ["kw-targets", cid], queryFn: () => api.listKeywordTargets(cid), enabled: !!cid });
  // Keywords from every uploaded file (also ones with no page data), removed keywords, and "new" tracking.
  const { data: fileKws } = useQuery({ queryKey: ["uploaded-kws", cid], queryFn: () => api.getUploadedKeywords(cid), enabled: !!cid });
  const { data: excluded } = useQuery({ queryKey: ["excluded-kws", cid], queryFn: () => api.listExcludedKeywords(cid), enabled: !!cid });
  const { data: seen } = useQuery({ queryKey: ["kw-seen", cid], queryFn: () => api.listSeenKeywords(cid), enabled: !!cid });
  const [excludedOpen, setExcludedOpen] = useState(false);
  const invalidateKwLists = () => { for (const k of ["excluded-kws", "kw-seen"]) qc.invalidateQueries({ queryKey: [k, cid] }); };
  const exclude = useMutation({ mutationFn: (term: string) => api.excludeKeywords(cid, [term]), onSuccess: invalidateKwLists });
  const restore = useMutation({ mutationFn: (id: number) => api.restoreExcludedKeyword(id), onSuccess: invalidateKwLists });
  // Bulk: mark many keywords and remove them at once (reversible); restore many at once.
  const [bulk, setBulk] = useState<Set<string>>(new Set());
  const setBulkOne = (t: string, v: boolean) => setBulk((b) => { const n = new Set(b); if (v) n.add(t); else n.delete(t); return n; });
  const setBulkMany = (ts: string[], v: boolean) => setBulk((b) => { const n = new Set(b); for (const t of ts) { if (v) n.add(t); else n.delete(t); } return n; });
  const excludeMany = useMutation({ mutationFn: (terms: string[]) => api.excludeKeywords(cid, terms), onSuccess: () => { setBulk(new Set()); invalidateKwLists(); } });
  const [exChecked, setExChecked] = useState<Set<number>>(new Set());
  const restoreMany = useMutation({ mutationFn: (ids: number[]) => api.restoreExcludedKeywords(ids), onSuccess: () => { setExChecked(new Set()); invalidateKwLists(); } });
  const ack = useMutation({ mutationFn: () => api.acknowledgeNewKeywords(cid), onSuccess: invalidateKwLists });
  const excludedSet = useMemo(() => new Set((excluded || []).map((e) => e.keyword.trim().toLowerCase())), [excluded]);
  const isExcluded = (t: string) => excludedSet.has(t.trim().toLowerCase());
  const unackedSet = useMemo(() => new Set((seen || []).filter((s) => !s.acknowledged_at).map((s) => s.keyword)), [seen]);
  const isNewKw = (t: string) => unackedSet.has(t.trim().toLowerCase());
  const fileByLower = useMemo(() => new Map((fileKws || []).map((f) => [f.term.toLowerCase(), f])), [fileKws]);
  const { data: skipKws } = useSkipKeywords(cid);
  const skipByLower = useMemo(() => new Map((skipKws || []).map((s) => [s.keyword, s])), [skipKws]);
  const { data: posts } = useQuery({ queryKey: ["blog-posts", cid], queryFn: () => api.listBlogPosts(cid), enabled: !!cid });
  const invalidateTargets = () => qc.invalidateQueries({ queryKey: ["kw-targets", cid] });
  const delTarget = useMutation({ mutationFn: (id: number) => api.deleteKeywordTarget(id), onSuccess: invalidateTargets });
  // Combined AI analysis: accepted decisions color their keywords; the reviewed one is highlighted.
  const { data: decisions } = useQuery({ queryKey: ["structure-decisions", cid], queryFn: () => api.listStructureDecisions(cid), enabled: !!cid });
  const [selection, setSelection] = useState<Selection>(null);
  const [decKwOpen, setDecKwOpen] = useState<Record<string, boolean>>({}); // decided keywords start collapsed
  const decisionByKw = useMemo(() => {
    const m = new Map<string, NonNullable<typeof decisions>[number]>();
    for (const d of decisions || []) for (const k of d.keywords) m.set(k, d); // oldest first → latest wins
    return m;
  }, [decisions]);
  const selectedKws = useMemo(() => new Set(selection?.keywords || []), [selection]);

  const targetByTerm = useMemo(() => {
    const m = new Map<string, KeywordTarget>();
    for (const t of targets || []) m.set(t.keyword, t);
    return m;
  }, [targets]);

  // URLs already chosen as some keyword's target page (so they're no longer "new/unassigned").
  const assignedUrls = useMemo(() => {
    const s = new Set<string>();
    for (const t of targets || []) if (t.page_url) s.add(norm(t.page_url));
    return s;
  }, [targets]);

  // #5: pages the system has written (published/draft blog articles with a URL), by their keyword.
  const writtenByTerm = useMemo(() => {
    const m = new Map<string, { url: string; title: string; created_at: string }[]>();
    for (const p of posts || []) {
      if (!p.url || !["publish", "draft", "done"].includes(p.status || "")) continue;
      const k = (p.keyword || "").trim();
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push({ url: p.url, title: p.title, created_at: p.created_at });
    }
    return m;
  }, [posts]);
  const writtenUrls = useMemo(() => {
    const s = new Set<string>();
    for (const arr of writtenByTerm.values()) for (const w of arr) s.add(norm(w.url));
    return s;
  }, [writtenByTerm]);
  // #6: written pages not yet assigned as any target — they need to be defined as a target page.
  const newPages = useMemo(() => {
    const seen = new Set<string>(); const out: { url: string; title: string; keyword: string }[] = [];
    for (const p of posts || []) {
      if (!p.url || !["publish", "draft", "done"].includes(p.status || "")) continue;
      const nu = norm(p.url);
      if (seen.has(nu) || assignedUrls.has(nu)) continue;
      seen.add(nu); out.push({ url: p.url, title: p.title, keyword: (p.keyword || "").trim() });
    }
    return out;
  }, [posts, assignedUrls]);

  // #3a: filter the GSC rows by position (≤) and impressions (≥) before grouping.
  const byTerm = useMemo(() => {
    const pMax = posMax.trim() ? Number(posMax) : null;
    const iMin = imprMin.trim() ? Number(imprMin) : null;
    const bt = new Map<string, KwPageRow[]>();
    for (const r of rows || []) {
      if (pMax != null && !(r.position <= pMax)) continue;
      if (iMin != null && !(r.impressions >= iMin)) continue;
      if (!bt.has(r.term)) bt.set(r.term, []);
      bt.get(r.term)!.push(r);
    }
    for (const arr of bt.values()) arr.sort((a, b) => b.impressions - a.impressions);
    return bt;
  }, [rows, posMax, imprMin]);

  const fullByTerm = useMemo(() => {
    const bt = new Map<string, KwPageRow[]>();
    for (const r of rows || []) { if (!bt.has(r.term)) bt.set(r.term, []); bt.get(r.term)!.push(r); }
    for (const arr of bt.values()) arr.sort((a, b) => b.impressions - a.impressions);
    return bt;
  }, [rows]);

  // Keyword rows = union of GSC terms, keywords from uploaded files (even with no page data) and
  // keywords that have a written page — minus the keywords the team removed.
  const liveLower = useMemo(() => new Set([...fullByTerm.keys()].map((t) => t.trim().toLowerCase())), [fullByTerm]);
  const fileOnly = useMemo(() => (fileKws || []).filter((f) => !liveLower.has(f.term.toLowerCase()) && !excludedSet.has(f.term.toLowerCase())), [fileKws, liveLower, excludedSet]);
  const allTermCount = useMemo(() => {
    const s = new Set<string>();
    for (const t of fullByTerm.keys()) if (!excludedSet.has(t.trim().toLowerCase())) s.add(t.trim().toLowerCase());
    for (const f of fileOnly) s.add(f.term.toLowerCase());
    return s.size;
  }, [fullByTerm, fileOnly, excludedSet]);
  const termEntries = useMemo(() => {
    const terms = new Set<string>([...byTerm.keys()]);
    for (const k of writtenByTerm.keys()) if (k) terms.add(k);
    const pMax = posMax.trim() ? Number(posMax) : null;
    const iMin = imprMin.trim() ? Number(imprMin) : null;
    for (const f of fileOnly) {
      if (pMax != null && !(f.position != null && f.position <= pMax)) continue;
      if (iMin != null && !(f.impressions >= iMin)) continue;
      terms.add(f.term);
    }
    let list = [...terms].filter((t) => !excludedSet.has(t.trim().toLowerCase()))
      .map((term) => ({ term, pgs: byTerm.get(term) || [], written: writtenByTerm.get(term) || [], file: fileByLower.get(term.toLowerCase()) }));
    if (onlyCannibal) list = list.filter((e) => e.pgs.length >= 2);
    if (q.trim()) { const s = q.trim().toLowerCase(); list = list.filter((e) => e.term.toLowerCase().includes(s)); }
    const impr = (e: { pgs: KwPageRow[]; file?: api.UploadedKeyword }) => e.pgs.length ? e.pgs.reduce((s, r) => s + r.impressions, 0) : (e.file?.impressions || 0);
    // Shared-URL filter: only keywords for which this URL also ranks in Google.
    if (filterMode !== "kw" && urlFilter) list = list.filter((e) => e.pgs.some((r) => norm(r.page) === urlFilter));
    if (filterMode !== "url" && simQ.trim()) {
      const scored = list.map((e) => ({ e, sc: similarity(simQ, e.term) })).filter((x) => x.sc >= 0.5);
      return scored.sort((a, b) => b.sc - a.sc || impr(b.e) - impr(a.e)).map((x) => x.e);
    }
    return list.sort((a, b) => impr(b) - impr(a));
  }, [byTerm, writtenByTerm, onlyCannibal, q, simQ, urlFilter, filterMode, fileOnly, excludedSet, fileByLower, posMax, imprMin]);

  // Register keywords the tab has never seen (→ "new", light purple). First time for a client = baseline.
  const registering = useRef(false);
  useEffect(() => {
    if (!rows || !fileKws || !seen || registering.current) return;
    const seenSet = new Set(seen.map((s) => s.keyword));
    const all = new Set([...liveLower, ...fileKws.map((f) => f.term.toLowerCase())]);
    const missing = [...all].filter((k) => !seenSet.has(k));
    if (!missing.length) return;
    registering.current = true;
    (async () => {
      await api.registerSeenKeywords(cid, missing);
      if (!seen.length) await api.acknowledgeNewKeywords(cid);
      registering.current = false;
      qc.invalidateQueries({ queryKey: ["kw-seen", cid] });
    })().catch(() => { registering.current = false; });
  }, [rows, fileKws, seen, liveLower, cid, qc]);
  // Keywords Google already ranks each page for (for the site map: "מדורג היום על…")
  const normPg = (u: string) => decodePath(u).replace(/\/+$/, "").toLowerCase();
  const pageKwMap = useMemo(() => {
    const m = new Map<string, { term: string; impressions: number; position: number }[]>();
    for (const [t, ps] of fullByTerm) for (const r of ps) { const k = normPg(r.page); if (!m.has(k)) m.set(k, []); m.get(k)!.push({ term: t, impressions: r.impressions, position: r.position }); }
    for (const l of m.values()) l.sort((a, b) => b.impressions - a.impressions);
    return m;
  }, [fullByTerm]);
  const classifyInput = useMemo(() => {
    const m = new Map<string, { term: string; impressions: number }>();
    for (const [t, ps] of fullByTerm) {
      const low = t.trim().toLowerCase();
      if (excludedSet.has(low)) continue;
      const live = ps.reduce((n, r) => n + r.impressions, 0);
      m.set(low, { term: t, impressions: Math.max(live, fileByLower.get(low)?.impressions || 0) });
    }
    for (const f of fileOnly) { const low = f.term.toLowerCase(); if (!m.has(low)) m.set(low, { term: f.term, impressions: f.impressions || 0 }); }
    return [...m.values()];
  }, [fullByTerm, fileOnly, excludedSet, fileByLower]);
  const newCount = useMemo(() => {
    let n = 0;
    for (const t of liveLower) if (unackedSet.has(t) && !excludedSet.has(t)) n++;
    for (const f of fileOnly) if (unackedSet.has(f.term.toLowerCase())) n++;
    return n;
  }, [liveLower, fileOnly, unackedSet, excludedSet]);

  // "עדכן" at the top: reload everything and report exactly what changed.
  const [report, setReport] = useState<{ at: string; lines: string[]; newKws: string[] } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const doRefresh = async () => {
    setRefreshing(true);
    try {
      const termSet = (r: KwPageRow[] | undefined, f: api.UploadedKeyword[] | undefined, ex: { keyword: string }[] | undefined) => {
        const exs = new Set((ex || []).map((e) => e.keyword.trim().toLowerCase()));
        const s = new Map<string, string>();
        for (const x of r || []) { const k = x.term.trim().toLowerCase(); if (!exs.has(k)) s.set(k, x.term); }
        for (const x of f || []) { const k = x.term.toLowerCase(); if (!exs.has(k)) s.set(k, x.term); }
        return s;
      };
      const before = termSet(rows, fileKws, excluded);
      const dsBefore = new Set((qc.getQueryData<api.UploadedDataset[]>(["datasets", cid]) || []).map((d) => d.id));
      const scanBefore = qc.getQueryData<api.SiteScan | null>(["site-scan", cid])?.id;
      const pagesBefore = (crawled || []).length;
      await Promise.all([
        refetch(),
        ...["uploaded-kws", "excluded-kws", "kw-seen", "kw-targets", "datasets", "site-scan", "crawled-pages", "structure-analysis", "structure-decisions", "blog-posts"].map((k) => qc.refetchQueries({ queryKey: [k, cid] })),
      ]);
      const after = termSet(qc.getQueryData(["kw-map", cid, from, to]), qc.getQueryData(["uploaded-kws", cid]), qc.getQueryData(["excluded-kws", cid]));
      const added = [...after.entries()].filter(([k]) => !before.has(k)).map(([, v]) => v);
      const gone = [...before.entries()].filter(([k]) => !after.has(k)).map(([, v]) => v);
      const ds = qc.getQueryData<api.UploadedDataset[]>(["datasets", cid]) || [];
      const newFiles = ds.filter((d) => !dsBefore.has(d.id));
      const sc = qc.getQueryData<api.SiteScan | null>(["site-scan", cid]);
      const pagesAfter = (qc.getQueryData<api.CrawledPage[]>(["crawled-pages", cid]) || []).length;
      const lines: string[] = [];
      if (added.length) lines.push(`נוספו **${added.length}** מילות מפתח חדשות לעמוד (מסומנות בסגול בהיר): ${added.slice(0, 40).join(", ")}${added.length > 40 ? ` ועוד ${added.length - 40}` : ""}`);
      if (gone.length) lines.push(`${gone.length} מילות מפתח כבר לא מופיעות בנתונים (בטווח התאריכים שנבחר): ${gone.slice(0, 20).join(", ")}`);
      if (newFiles.length) lines.push(`קבצים חדשים שנכללו: ${newFiles.map((d) => `${d.filename || "קובץ"}${d.kw_count ? ` (${d.kw_count} מילות מפתח${d.new_keywords?.length ? `, ${d.new_keywords.length} חדשות` : ""})` : ""}`).join(" · ")}`);
      if (sc && sc.id !== scanBefore && sc.status === "done") lines.push(`סריקת אתר חדשה מ-${new Date(sc.finished_at || sc.started_at).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" })}: ${sc.pages_total} דפים${sc.new_pages?.length ? `, מתוכם ${sc.new_pages.length} חדשים` : ""}`);
      else if (pagesAfter !== pagesBefore) lines.push(`מספר הדפים הידועים השתנה: ${pagesBefore} ← ${pagesAfter}`);
      const unacked = (qc.getQueryData<{ keyword: string; acknowledged_at: string | null }[]>(["kw-seen", cid]) || []).filter((s) => !s.acknowledged_at && after.has(s.keyword));
      if (unacked.length && !added.length) lines.push(`יש **${unacked.length}** מילות מפתח חדשות שהגיעו מאז הבדיקה האחרונה (מהעלאת קבצים או מהסנכרון), והן מסומנות בסגול בהיר: ${unacked.slice(0, 40).map((s) => after.get(s.keyword)).join(", ")}`);
      if (!added.length && !gone.length && !newFiles.length && !unacked.length && !(sc && sc.id !== scanBefore)) lines.unshift("אין שינויים מאז הטעינה הקודמת. כל הנתונים כבר מעודכנים.");
      lines.push(`סה"כ בעמוד עכשיו: **${after.size}** מילות מפתח, נתוני חיפוש ${from} עד ${to}.`);
      setReport({ at: new Date().toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" }), lines, newKws: added });
    } finally { setRefreshing(false); }
  };

  // Ranking URLs for the shared-URL filter, most keywords first.
  const { data: crawled } = useQuery({ queryKey: ["crawled-pages", cid], queryFn: () => api.listCrawledPages(cid), enabled: !!cid });
  const urlOptions = useMemo(() => {
    const titles = new Map<string, string>();
    for (const c of crawled || []) if (c.title) titles.set(norm(c.url), c.title);
    const m = new Map<string, { url: string; count: number }>();
    for (const arr of byTerm.values()) for (const r of arr) {
      const k = norm(r.page); const cur = m.get(k);
      if (cur) cur.count++; else m.set(k, { url: r.page, count: 1 });
    }
    return [...m.entries()].map(([k, v]) => ({ key: k, url: v.url, count: v.count, label: titles.get(k) || decodePath(v.url) }))
      .sort((a, b) => b.count - a.count);
  }, [byTerm, crawled]);
  const pageLinks = useMemo(() => {
    const t = new Map<string, string>();
    for (const c of crawled || []) if (c.title) t.set(pathKey(c.url), c.title);
    return { base: client?.domain ? (/^https?:\/\//.test(client.domain) ? client.domain : `https://${client.domain}`) : "", titleOf: (path: string) => t.get(pathKey(path)) || null };
  }, [crawled, client]);
  // Every page we know of (ranking + scanned) — target options for keywords with no ranking page.
  const allPageOptions = useMemo(() => {
    const m = new Map<string, string>();
    for (const o of urlOptions) m.set(o.key, o.url);
    for (const c of crawled || []) if (!m.has(norm(c.url))) m.set(norm(c.url), c.url);
    return [...m.values()];
  }, [urlOptions, crawled]);
  const filterUrl = (url: string) => { setUrlFilter(norm(url)); setFilterMode(simQ.trim() ? "both" : "url"); };
  const kwActive = filterMode !== "url" && !!simQ.trim();
  const urlActive = filterMode !== "kw" && !!urlFilter;

  const cannibalCount = [...byTerm.values()].filter((p) => p.length >= 2).length;

  // #1b: a keyword counts as "defined" once it has a chosen target page (or an explicit new-page).
  const isDefined = (term: string) => { const s = targetByTerm.get(term); return !!(s && (s.page_url || s.intent === "new_page")); };
  const pendingEntries = termEntries.filter((e) => !isDefined(e.term));
  const definedEntries = termEntries.filter((e) => isDefined(e.term));
  const definedCount = (targets || []).filter((t) => t.page_url || t.intent === "new_page").length;

  // 1a: return a defined keyword to the pending list. Keeps a team note if there is one
  // (= the state before a page was chosen); otherwise removes the target row entirely.
  const undefine = useMutation({
    mutationFn: (t: KeywordTarget) => t.notes
      ? api.upsertKeywordTarget(cid, { keyword: t.keyword, page_url: null, intent: "strengthen", notes: t.notes })
      : api.deleteKeywordTarget(t.id),
    onSuccess: invalidateTargets,
  });

  // Deep link from the work plan (?focus=<keyword>): clear filters + open the defined folder.
  useFocusTarget(!isLoading && targets !== undefined, () => {
    setQ(""); setSimQ(""); setUrlFilter(""); setOnlyCannibal(false); setPosMax(""); setImprMin(""); setDefinedOpen(true);
  });

  const jumpTo = (term: string) => {
    setQ(""); setOnlyCannibal(false); setDefinedOpen(true);
    setTimeout(() => {
      const el = rowRefs.current[term];
      if (el) { el.scrollIntoView({ behavior: "smooth", block: "center" }); setFlash(term); setTimeout(() => setFlash(null), 2200); }
    }, 70);
  };

  const renderCard = ({ term, pgs, written, file }: { term: string; pgs: KwPageRow[]; written: { url: string; title: string; created_at: string }[]; file?: api.UploadedKeyword }, copy = false) => {
    // Accepted AI decision on this keyword: its own color, collapsed by default, details always shown.
    const dec = decisionByKw.get(term);
    const dc = dec ? decisionColor(dec.color) : null;
    const sel = selectedKws.has(term);
    const fresh = isNewKw(term);
    const kwOpen = copy || !dec || !!decKwOpen[term];
    const boxStyle: React.CSSProperties = {
      ...(fresh && !dc ? { background: "#f5f3ff", borderColor: "#c4b5fd", borderRightWidth: 5 } : {}),
      ...(dc ? { background: dc.bg, borderColor: dc.border, borderRightWidth: 5 } : {}),
      ...(sel && !copy ? { outline: `3px solid ${SELECTED_COLOR.border}`, outlineOffset: 1, ...(dc ? {} : { background: SELECTED_COLOR.bg, borderColor: SELECTED_COLOR.border, borderRightWidth: 5 }) } : {}),
    };
    const act = dec?.actions.find((a) => a.keyword === term);
    const decHeader = dec && dc ? (
      <div className="mb-2 text-xs space-y-0.5" style={{ color: dc.text }}>
        <div className="flex items-center gap-1.5 flex-wrap">
          {!copy && (
            <button className="inline-flex items-center gap-1 font-medium text-sm" onClick={() => setDecKwOpen((o) => ({ ...o, [term]: !kwOpen }))} title={kwOpen ? "סגור" : "פתח"}>
              {kwOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />} {!kwOpen && <span className="text-slate-900">{term}</span>}
            </button>
          )}
          <span className="badge bg-white/80 border" style={{ borderColor: dc.border, color: dc.text }}>החלטה: {dec.title}</span>
          {act && <span>← {act.page_url ? decodePath(act.page_url) : "עמוד חדש"}</span>}
        </div>
        {dec.explanation && <div className={kwOpen ? "" : "line-clamp-2"}><b>למה:</b> {dec.explanation}</div>}
        {dec.note && <div><b>הערת צוות:</b> {dec.note}</div>}
      </div>
    ) : null;
    if (!kwOpen) {
      return (
        <div key={term} data-focus={term} ref={(el) => { rowRefs.current[term] = el; }} className="border rounded-lg p-3" style={boxStyle}>{decHeader}</div>
      );
    }
    const total = pgs.reduce((s, r) => s + r.impressions, 0);
    const clicks = pgs.reduce((s, r) => s + r.clicks, 0);
    const avgPos = total > 0 ? (pgs.reduce((s, r) => s + r.position * r.impressions, 0) / total) : (pgs.length ? pgs.reduce((s, r) => s + r.position, 0) / pgs.length : 0);
    const cannibal = pgs.length >= 2;
    const saved = targetByTerm.get(term);
    const gscUrls = new Set(pgs.map((r) => norm(r.page)));
    type Item = { url: string; position: number | null; impressions: number | null; written: boolean; isNew: boolean };
    const items: Item[] = [
      ...pgs.map((r) => ({ url: r.page, position: r.position, impressions: r.impressions, written: writtenUrls.has(norm(r.page)), isNew: writtenUrls.has(norm(r.page)) && !assignedUrls.has(norm(r.page)) })),
      ...written.filter((w) => !gscUrls.has(norm(w.url))).map((w) => ({ url: w.url, position: null, impressions: null, written: true, isNew: !assignedUrls.has(norm(w.url)) })),
    ];
    items.sort((a, b) => (isFullMatch(term, b.url) ? 1 : 0) - (isFullMatch(term, a.url) ? 1 : 0) || matchScore(term, b.url) - matchScore(term, a.url) || (b.impressions || 0) - (a.impressions || 0));
    // No ranking page (keyword known only from an uploaded file) → offer all the site's pages.
    const candidates = items.length ? items.map((i) => i.url) : allPageOptions;
    const newUrlSet = new Set(items.filter((i) => i.isNew).map((i) => norm(i.url)));
    const flashing = flash === term;
    return (
      <div key={term} data-focus={copy ? undefined : term} ref={copy ? undefined : (el) => { rowRefs.current[term] = el; }} style={flashing ? undefined : boxStyle} className={`border rounded-lg p-3 transition-colors ${flashing ? "border-brand-400 bg-brand-50/60 ring-2 ring-brand-200" : "border-slate-200"}`}>
        {decHeader}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="font-medium text-slate-900 flex items-center gap-2 flex-wrap">
            {!copy && <input type="checkbox" className="h-4 w-4 accent-rose-600" title="סמן להסרה מרובה" checked={bulk.has(term)} onChange={(e) => setBulkOne(term, e.target.checked)} />}
            {term}
            {fresh && <span className="badge bg-violet-200 text-violet-800 inline-flex items-center gap-1"><Sparkles size={11} /> חדשה</span>}
            {skipByLower.has(term.trim().toLowerCase()) && <span className="badge bg-slate-100 text-slate-500" title="סומנה בסיווג המילים ולא תיכנס לניתוח הכולל">לא בניתוח · {skipByLower.get(term.trim().toLowerCase())!.reason === "low_impr" ? "מעט חשיפות" : "לא רלוונטית"}</span>}
            {cannibal && <span className="badge bg-rose-50 text-rose-600 inline-flex items-center gap-1"><AlertTriangle size={11} /> {pgs.length} עמודים</span>}
            {pgs.length === 0 && written.length > 0 && <span className="badge bg-violet-50 text-violet-600">נכתב עמוד חדש</span>}
            {pgs.length === 0 && file && <span className="badge bg-sky-50 text-sky-700 inline-flex items-center gap-1"><FileSpreadsheet size={11} /> רק מקובץ שהועלה</span>}
          </div>
          <div className="text-xs text-slate-400 flex items-center gap-2">
            {pgs.length ? <>{total.toLocaleString()} חשיפות · {clicks.toLocaleString()} קליקים · מיקום ממוצע {avgPos.toFixed(1)}</>
              : file ? <>{file.impressions.toLocaleString()} חשיפות · {file.clicks.toLocaleString()} קליקים{file.position != null ? ` · מיקום ${file.position.toFixed(1)}` : ""} (מהקובץ)</> : "אין עדיין נתוני חיפוש"}
            {!copy && (
              <button className="text-slate-400 hover:text-rose-600 inline-flex items-center gap-0.5" title="המילה לא רלוונטית: הסר אותה מהרשימה ומהניתוח. אפשר להחזיר אותה מתיקיית 'מילים שהוסרו'" disabled={exclude.isPending} onClick={() => exclude.mutate(term)}>
                <Trash2 size={12} /> הסר מילה
              </button>
            )}
          </div>
        </div>
        {pgs.length === 0 && file && (
          <div className="mt-1 text-xs text-sky-800 bg-sky-50 rounded px-2 py-1">
            המילה הגיעה מקובץ Search Console שהועלה ({file.files.join(", ")}). בקובץ הזה אין פילוח לפי עמוד, ולכן לא ידוע איזה עמוד מדורג עליה. אפשר לבחור לה עמוד יעד מכל דפי האתר.
          </div>
        )}
        {items.length > 0 && (
          <ul className="mt-2 divide-y divide-slate-100">
            {items.map((it) => {
              const full = isFullMatch(term, it.url);
              return (
                <li key={it.url} className={`py-1 flex items-center justify-between gap-2 text-sm ${it.isNew ? "bg-violet-50/60 -mx-1 px-1 rounded" : ""}`}>
                  <a href={it.url} target="_blank" rel="noreferrer" className={`hover:underline truncate inline-flex items-center gap-1 min-w-0 ${it.isNew ? "text-violet-700" : "text-brand-600"}`}>
                    {it.written ? <FileText size={11} className="shrink-0" /> : <ExternalLink size={11} className="shrink-0" />}
                    <span className="truncate">{decodePath(it.url)}</span>
                    {full && <span className="badge bg-emerald-50 text-emerald-700 shrink-0">התאמה מלאה</span>}
                    {it.isNew && <span className="badge bg-violet-100 text-violet-700 shrink-0">חדש — להגדיר כיעד</span>}
                  </a>
                  <span className="text-xs text-slate-400 shrink-0 inline-flex items-center gap-2">
                    {it.position != null ? <>מיקום {it.position} · {(it.impressions || 0).toLocaleString()} חשיפות</> : "טרם מדורג"}
                    {it.position != null && (
                      <button className={`hover:text-brand-600 inline-flex items-center gap-0.5 ${urlActive && urlFilter === norm(it.url) ? "text-brand-600" : ""}`} title="הצג את כל הביטויים שהעמוד הזה מדורג עליהם" onClick={() => filterUrl(it.url)}>
                        <Filter size={11} /> ביטויים משותפים
                      </button>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {saved && (saved.page_url || saved.intent === "new_page") && (
          <div className="mt-2 text-xs inline-flex items-center gap-1 bg-emerald-50 text-emerald-700 rounded px-2 py-1">
            <Check size={12} /> יעד מוגדר: {saved.intent === "new_page" ? `עמוד חדש${saved.page_url ? ` (${decodePath(saved.page_url)})` : ""}` : decodePath(saved.page_url || "")}
            <button className="text-emerald-600 hover:text-rose-600 mr-1" title="הסר יעד" onClick={() => delTarget.mutate(saved.id)}><X size={12} /></button>
          </div>
        )}
        {saved && isDefined(term) && (
          <button className="mt-2 mr-2 text-xs inline-flex items-center gap-1 text-slate-500 hover:text-brand-600 border border-slate-200 rounded px-2 py-1"
            title="בטל את הגדרת עמוד היעד והחזר את הביטוי לרשימה למעלה" onClick={() => undefine.mutate(saved)} disabled={undefine.isPending}>
            <Undo2 size={12} /> בטל והחזר לרשימה
          </button>
        )}
        {saved?.notes && (
          <div className="mt-2 text-xs inline-flex items-start gap-1 bg-amber-50 text-amber-800 rounded px-2 py-1"><StickyNote size={12} className="mt-0.5 shrink-0" /> {saved.notes}</div>
        )}
        <TargetEditor cid={cid} term={term} candidates={candidates} newUrls={newUrlSet} saved={saved} onSaved={invalidateTargets} />
        <NoteEditor cid={cid} term={term} saved={saved} onSaved={invalidateTargets} />
      </div>
    );
  };

  return (
    <div>
      <PageHeader title="ביטויי יעד ועמודי יעד" subtitle={client ? `${client.name} · הגדרת עמוד היעד לכל ביטוי` : "ביטויי יעד ועמודי יעד"} />
      <DataSourceBanner cid={cid} match={["Search Console"]} onRefresh={doRefresh} refreshing={refreshing} />

      {/* Result of "עדכן": what changed on this page */}
      {report && (
        <div className="card mb-4 border-r-4 border-r-violet-400 bg-violet-50/40">
          <div className="flex items-start justify-between gap-2">
            <div className="font-semibold text-violet-900 flex items-center gap-2"><RefreshCw size={16} /> העמוד עודכן ({report.at})</div>
            <button className="text-slate-400 hover:text-slate-700" onClick={() => setReport(null)}><X size={16} /></button>
          </div>
          <ul className="mt-1.5 space-y-1 text-sm text-slate-700">{report.lines.map((l, i) => <li key={i} className="flex gap-1.5"><span className="text-violet-400">•</span><Md text={l} /></li>)}</ul>
        </div>
      )}

      {/* One AI tool: combined analysis (site map + recommendations) and chat, in sync. Page paths in AI text link to the page by title. */}
      {/* The period every number on this tab is taken from — at the top, because the analysis below depends on it */}
      <div className="card mb-4">
        <div className="font-semibold text-sm text-slate-800 mb-2">תקופת הנתונים מסרצ׳ קונסול</div>
        <p className="text-xs text-slate-500 mb-2">כל המספרים בלשונית (חשיפות, מיקומים, איזה עמוד מדורג על כל מילה) והניתוח הכולל מתבססים על התאריכים האלה. סרצ׳ קונסול שומר עד 16 חודשים אחורה.</p>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-xs text-slate-500 mb-1">מתאריך</label>
            <input type="date" className="input" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">עד תאריך</label>
            <input type="date" className="input" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div className="flex items-center gap-1 flex-wrap pb-1">
            <span className="text-xs text-slate-500">או תקופה מוכנה עד היום:</span>
            {PERIODS.map(([m, label]) => {
              const on = to === fmt(new Date()) && from === monthsBack(m);
              return (
                <button key={m} type="button" aria-pressed={on}
                  className={`text-xs px-2.5 py-1.5 rounded-lg border ${on ? "bg-brand-600 border-brand-600 text-white font-medium" : "border-slate-300 text-slate-600 hover:bg-slate-50"}`}
                  onClick={() => { setFrom(monthsBack(m)); setTo(fmt(new Date())); }}>{label}</button>
              );
            })}
          </div>
          <button type="button" className="btn-primary" onClick={() => refreshAll()} disabled={isFetching || forcing || gscRange.isLoading} title="מושך עכשיו מסרצ׳ קונסול את הנתונים המלאים של התקופה שנבחרה">
            {isFetching || forcing || gscRange.isLoading ? <Loader2 size={16} className="animate-spin" /> : <Search size={16} />} סרוק את התקופה
          </button>
        </div>
        <div className="text-sm mt-3">
          {gscRange.isLoading || forcing ? <span className="text-slate-500">סורק את סרצ׳ קונסול: {heDate(from)} עד {heDate(to)} · {rangeLength(from, to)}…</span>
            : gscRange.isError ? <span className="text-amber-700">הסריקה של {heDate(from)} עד {heDate(to)} נכשלה ({(gscRange.error as Error).message.slice(0, 140)}). מוצגים הנתונים היומיים שנשמרו במערכת, והם חלקיים: חשיפות ומיקומים לפי עמוד עשויים להיות שונים ממה שמופיע בסרצ׳ קונסול.</span>
            : gscRange.data?.fetched_at ? (
              <div className="bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-lg px-3 py-2">
                <b>הסריקה הושלמה.</b> טווח התאריכים: <b>{heDate(from)} עד {heDate(to)}</b> · אורך התקופה: <b>{rangeLength(from, to)}</b> · {gscRange.data.rows.toLocaleString("he-IL")} צירופי מילה ועמוד · נסרק ב-{new Date(gscRange.data.fetched_at).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" })}.
                {(fileKws || []).length > 0 && (
                  <div className="text-xs text-emerald-800 mt-1">
                    קבצים שהעלית: {(fileKws || []).length.toLocaleString("he-IL")} מילים. {((fileKws || []).length - fileOnly.length).toLocaleString("he-IL")} מהן מופיעות גם בסריקה ונספרות פעם אחת בלבד (בלי כפילות), ו-{fileOnly.length.toLocaleString("he-IL")} מופיעות רק בקבצים ונוספו לרשימה.
                  </div>
                )}
              </div>
            )
            : <span className="text-amber-700">סרצ׳ קונסול לא החזיר נתונים ל-{heDate(from)} עד {heDate(to)}. מוצגים הנתונים היומיים שנשמרו במערכת, והם חלקיים.</span>}
        </div>
      </div>

      {/* Step before the full analysis: keep low-impression / irrelevant keywords out of it */}
      <KeywordClassifier cid={cid} keywords={classifyInput} />

      <PageLinkContext.Provider value={pageLinks}>
      <StructureAiPlan cid={cid} from={from} to={to} decisions={decisions || []} selection={selection} onSelect={setSelection}
        pageOptions={urlOptions.map((o) => ({ url: o.url, label: o.label }))}
        kwLines={(kws) => kws.map((k) => { const ps = fullByTerm.get(k) || []; const f = fileByLower.get(k.toLowerCase()); return ps.length ? `${k} | ${ps.reduce((n, r) => n + r.impressions, 0)} חשיפות | ${ps.slice(0, 5).map((r) => `${decodePath(r.page)} (מ' ${r.position}, ${r.impressions})`).join("; ")}` : `${k} | ${f ? `${f.impressions} חשיפות, מיקום ${f.position ?? "?"} (מקובץ שהועלה, בלי נתון עמוד)` : "אין דירוג"}`; })}
        pageKws={(u) => pageKwMap.get(normPg(u)) || []}
        kwStats={(k) => { const ps = [...(fullByTerm.get(k) || [])].sort((x, y) => y.impressions - x.impressions); const f = fileByLower.get(k.toLowerCase()); const live = ps.reduce((n, r) => n + r.impressions, 0); return ps.length ? { impressions: Math.max(live, f?.impressions || 0), position: ps[0].position ?? null, page: ps[0].page, fromFile: false } : { impressions: f?.impressions || 0, position: f?.position ?? null, page: null, fromFile: !!f }; }}
        renderCards={(kws) => kws.map((k) => renderCard({ term: k, pgs: fullByTerm.get(k) || [], written: writtenByTerm.get(k) || [], file: fileByLower.get(k.toLowerCase()) }, true))} />
      </PageLinkContext.Provider>

      {/* #6: new written pages that still need a target-page decision */}
      {newPages.length > 0 && (
        <div className="card mb-4 border-r-4 border-r-violet-400 bg-violet-50/40">
          <h3 className="font-semibold flex items-center gap-2 text-violet-800 mb-2"><Sparkles size={17} /> עמודים חדשים שנכתבו — להגדיר כעמוד יעד ({newPages.length})</h3>
          <ul className="space-y-1.5">
            {newPages.map((np) => (
              <li key={np.url} className="flex items-center justify-between gap-2 text-sm bg-white border border-violet-200 rounded-lg px-3 py-2">
                <div className="min-w-0">
                  <div className="font-medium text-slate-800 truncate">{np.title}</div>
                  <a href={np.url} target="_blank" rel="noreferrer" className="text-xs text-violet-600 hover:underline inline-flex items-center gap-1 min-w-0"><ExternalLink size={11} className="shrink-0" /><span className="truncate">{decodePath(np.url)}</span></a>
                </div>
                {np.keyword
                  ? <button className="btn-secondary text-xs py-1 px-2 shrink-0 border-violet-300 text-violet-700" onClick={() => jumpTo(np.keyword)}><Target size={12} /> הגדר ל"{np.keyword}"</button>
                  : <span className="text-xs text-slate-400 shrink-0">ללא ביטוי משויך</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="card mb-4">
        <p className="text-sm text-slate-600 mb-3">
          הגדר לכל ביטוי את <b>עמוד היעד</b>, והוסף <b>הערה למערכת</b> — והלשוניות האחרות (תכנית עבודה, הצעות שיפור תוכן) יסתנכרנו אליו.
          ברגע שהגדרת עמוד יעד לביטוי, הוא עובר לתיקיית <b>"הוגדר עמוד"</b> למטה, וכאן נשארים רק הביטויים שעוד ממתינים להגדרה.
        </p>
      </div>

      {isLoading ? (
        <Spinner />
      ) : (rows || []).length === 0 && newPages.length === 0 && fileOnly.length === 0 ? (
        <div className="card text-center py-10 text-slate-500 text-sm">
          <Network size={36} className="mx-auto mb-2 text-slate-300" />
          אין נתוני Search Console בטווח שנבחר. ודא שהלקוח מחובר ל-GSC וסונכרן, או הרחב את טווח התאריכים.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
            <Tile label="סה״כ ביטויים (חיבור חי + קבצים)" value={allTermCount} />
            <Tile label="הוגדר עמוד יעד" value={definedCount} />
            <Tile label="ממתינים להגדרה" value={Math.max(0, allTermCount - definedCount)} />
            <Tile label="ביטויים בקניבליזציה" value={cannibalCount} alert={cannibalCount > 0} />
          </div>
          <p className="text-xs text-slate-500 -mt-2 mb-4">
            {liveLower.size} מילות מפתח מהחיבור החי ל-Search Console בטווח שנבחר, ועוד {fileOnly.length} שמופיעות רק בקבצים שהועלו
            {(excluded?.length || 0) > 0 ? ` · ${excluded!.length} הוסרו ידנית` : ""}.
          </p>

          {/* New keywords (from uploads / sync) — light purple until acknowledged */}
          {newCount > 0 && (
            <div className="mb-4 rounded-lg border border-violet-300 bg-violet-50 px-3 py-2 text-sm text-violet-900 flex items-center justify-between gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5"><Sparkles size={15} className="text-violet-600" /> <b>{newCount}</b> מילות מפתח חדשות מסומנות בסגול בהיר ברשימה למטה.</span>
              <button className="btn-secondary text-xs py-1 px-2 border-violet-300 text-violet-700" disabled={ack.isPending} onClick={() => ack.mutate()}><Check size={12} /> בדקתי, הסר את הסימון</button>
            </div>
          )}

          {/* General filter: similar keywords / shared ranking URL / both (applies to both lists) */}
          <div className="card mb-4 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Layers3 size={16} className="text-brand-600 shrink-0" />
              <span className="text-sm font-medium text-slate-700">סינון כללי:</span>
              {([["kw", "לפי מילת מפתח"], ["url", "לפי עמוד משותף"], ["both", "מילת מפתח + עמוד משותף"]] as const).map(([k, label]) => (
                <button key={k} className={`text-xs py-1 px-2.5 rounded-full border ${filterMode === k ? "bg-brand-600 text-white border-brand-600" : "border-slate-200 text-slate-600 hover:bg-slate-50"}`} onClick={() => setFilterMode(k)}>{label}</button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {filterMode !== "url" && (
                <input className="input py-1 text-sm flex-1 min-w-[220px]" placeholder='ביטויים דומים ל… (למשל: זיווד לרכבים מסחריים)' value={simQ} onChange={(e) => setSimQ(e.target.value)} />
              )}
              {filterMode !== "kw" && (
                <select className="input py-1 text-sm flex-1 min-w-[220px] max-w-full" value={urlFilter} onChange={(e) => setUrlFilter(e.target.value)} title="הצג רק ביטויים שהעמוד הזה מדורג גם עליהם">
                  <option value="">בחר עמוד מדורג משותף…</option>
                  {urlOptions.map((o) => <option key={o.key} value={o.key}>{o.label} ({o.count} ביטויים)</option>)}
                </select>
              )}
            </div>
            {(kwActive || urlActive) && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                <span>{termEntries.length} ביטויים ({pendingEntries.length} ממתינים · {definedEntries.length} הוגדרו)</span>
                {urlActive && <a href={urlOptions.find((o) => o.key === urlFilter)?.url} target="_blank" rel="noreferrer" className="text-brand-600 hover:underline inline-flex items-center gap-0.5"><ExternalLink size={11} /> פתח את העמוד</a>}
                <button className="text-slate-400 hover:text-rose-600" onClick={() => { setSimQ(""); setUrlFilter(""); }}>נקה</button>
              </div>
            )}
          </div>

          <div className="card">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-3 flex-wrap">
                <h3 className="font-semibold text-slate-800 text-sm">ביטויים שממתינים להגדרת עמוד יעד</h3>
                {pendingEntries.length > 0 && (
                  <label className="text-xs text-slate-500 inline-flex items-center gap-1 cursor-pointer" title="מסמן את כל הביטויים שמוצגים כרגע (אחרי חיפוש וסינון)">
                    <input type="checkbox" className="h-4 w-4 accent-rose-600" checked={pendingEntries.every((e) => bulk.has(e.term))} onChange={(ev) => setBulkMany(pendingEntries.map((e) => e.term), ev.target.checked)} /> סמן את כל המוצגים ({pendingEntries.length})
                  </label>
                )}
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <label className="text-xs text-slate-500 inline-flex items-center gap-1 cursor-pointer">
                  <input type="checkbox" className="h-4 w-4 accent-brand-600" checked={onlyCannibal} onChange={(e) => setOnlyCannibal(e.target.checked)} /> רק קניבליזציה
                </label>
                <label className="text-xs text-slate-500 inline-flex items-center gap-1" title="הצג רק תוצאות במיקום הזה או טוב ממנו">
                  מיקום עד
                  <input type="number" min={1} className="input py-1 text-sm w-16" placeholder="∞" value={posMax} onChange={(e) => setPosMax(e.target.value)} />
                </label>
                <label className="text-xs text-slate-500 inline-flex items-center gap-1" title="הצג רק תוצאות עם לפחות כך וכך חשיפות">
                  חשיפות מ-
                  <input type="number" min={0} className="input py-1 text-sm w-20" placeholder="0" value={imprMin} onChange={(e) => setImprMin(e.target.value)} />
                </label>
                {(posMax || imprMin) && <button className="text-xs text-slate-400 hover:text-rose-600" onClick={() => { setPosMax(""); setImprMin(""); }}>נקה</button>}
                <div className="relative">
                  <Search size={14} className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input className="input py-1 text-sm pr-7 w-52" placeholder="חפש ביטוי" value={q} onChange={(e) => setQ(e.target.value)} />
                </div>
              </div>
            </div>

            <div className="space-y-3">
              {pendingEntries.map((e) => renderCard(e))}
              {pendingEntries.length === 0 && <p className="text-slate-400 text-sm">אין ביטויים שממתינים להגדרה. {definedEntries.length > 0 ? 'כל הביטויים הוגדרו — ראה תיקיית "הוגדר עמוד".' : ""}</p>}
            </div>
          </div>

          {/* #1b: "defined" folder — keywords that already have a target page move here */}
          {definedEntries.length > 0 && (
            <div className="card mt-4">
              <button className="w-full flex items-center justify-between gap-2 text-right" onClick={() => setDefinedOpen((o) => !o)}>
                <h3 className="font-semibold flex items-center gap-2 text-slate-800"><FolderCheck size={18} className="text-emerald-600" /> הוגדר עמוד <span className="text-xs font-normal text-slate-400">({definedEntries.length})</span></h3>
                {definedOpen ? <ChevronUp size={18} className="text-slate-400" /> : <ChevronDown size={18} className="text-slate-400" />}
              </button>
              {(definedOpen || kwActive || urlActive || !!selection) && (
                <>
                  <label className="mt-2 text-xs text-slate-500 inline-flex items-center gap-1 cursor-pointer">
                    <input type="checkbox" className="h-4 w-4 accent-rose-600" checked={definedEntries.every((e) => bulk.has(e.term))} onChange={(ev) => setBulkMany(definedEntries.map((e) => e.term), ev.target.checked)} /> סמן את כל המוצגים בתיקייה ({definedEntries.length})
                  </label>
                  <div className="space-y-3 mt-3">{definedEntries.map((e) => renderCard(e))}</div>
                </>
              )}
            </div>
          )}

          {/* Bulk action bar: shown while keywords are marked */}
          {bulk.size > 0 && (
            <div className="sticky bottom-3 z-30 mt-4 mx-auto max-w-xl rounded-xl border border-rose-200 bg-white shadow-lg px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap text-sm">
              <span><b>{bulk.size}</b> מילים מסומנות</span>
              <div className="flex items-center gap-2">
                <button className="text-xs text-slate-500 hover:underline" onClick={() => setBulk(new Set())}>נקה סימון</button>
                <button className="btn-secondary text-xs py-1 px-2.5 text-rose-700 border-rose-200 hover:bg-rose-50" disabled={excludeMany.isPending}
                  onClick={() => { if (confirm(`להסיר ${bulk.size} מילים מהרשימה ומהניתוח?\nהן יעברו לתיקייה "מילים שהוסרו" ואפשר להחזיר אותן משם.`)) excludeMany.mutate([...bulk]); }}>
                  {excludeMany.isPending ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />} הסר {bulk.size} מסומנות
                </button>
              </div>
              {excludeMany.isError && <div className="w-full text-xs text-rose-600">{(excludeMany.error as Error).message}</div>}
            </div>
          )}

          <SkippedKeywordsTable cid={cid} />

          {/* Keywords removed as irrelevant — hidden from the list and the AI analysis, restorable */}
          {(excluded?.length || 0) > 0 && (
            <div className="card mt-4">
              <button className="w-full flex items-center justify-between gap-2 text-right" onClick={() => setExcludedOpen((o) => !o)}>
                <h3 className="font-semibold flex items-center gap-2 text-slate-600"><Trash2 size={16} /> מילים שהוסרו <span className="text-xs font-normal text-slate-400">({excluded!.length}) · לא מוצגות ולא נכנסות לניתוח</span></h3>
                {excludedOpen ? <ChevronUp size={18} className="text-slate-400" /> : <ChevronDown size={18} className="text-slate-400" />}
              </button>
              {excludedOpen && (
                <div className="mt-2 flex items-center gap-3 text-xs flex-wrap">
                  <label className="inline-flex items-center gap-1 cursor-pointer text-slate-600">
                    <input type="checkbox" className="h-3.5 w-3.5 accent-brand-600" checked={excluded!.every((e) => exChecked.has(e.id))} onChange={(ev) => setExChecked(ev.target.checked ? new Set(excluded!.map((e) => e.id)) : new Set())} /> סמן הכל
                  </label>
                  {exChecked.size > 0 && (
                    <button className="btn-secondary text-xs py-0.5 px-2" disabled={restoreMany.isPending} onClick={() => restoreMany.mutate([...exChecked])}>
                      {restoreMany.isPending ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />} החזר {exChecked.size} מסומנות
                    </button>
                  )}
                  {restoreMany.isError && <span className="text-rose-600">{(restoreMany.error as Error).message}</span>}
                </div>
              )}
              {excludedOpen && (
                <ul className="mt-2 flex flex-wrap gap-1.5">
                  {excluded!.map((e) => (
                    <li key={e.id} className={`text-xs rounded-full pr-1.5 pl-1 py-0.5 inline-flex items-center gap-1 ${exChecked.has(e.id) ? "bg-brand-100" : "bg-slate-100"}`}>
                      <input type="checkbox" className="h-3.5 w-3.5 accent-brand-600" checked={exChecked.has(e.id)} onChange={(ev) => setExChecked((c) => { const n = new Set(c); if (ev.target.checked) n.add(e.id); else n.delete(e.id); return n; })} />
                      {e.keyword}
                      <button className="text-brand-600 hover:text-brand-800 inline-flex items-center gap-0.5 rounded-full px-1" title="החזר לרשימה" disabled={restore.isPending} onClick={() => restore.mutate(e.id)}><RotateCcw size={11} /> החזר</button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Tile({ label, value, alert }: { label: string; value: number; alert?: boolean }) {
  return (
    <div className={`card py-3 text-center ${alert ? "border-rose-200 bg-rose-50/40" : ""}`}>
      <div className={`text-2xl font-bold ${alert ? "text-rose-600" : "text-slate-900"}`}>{value}</div>
      <div className="text-xs text-slate-500">{label}</div>
    </div>
  );
}
