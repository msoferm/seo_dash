import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles, Loader2, Check, PencilLine, StickyNote, Eye, EyeOff, ExternalLink, CheckCircle2, Bot, Network, ListChecks, MessageCircle, FilePlus, ChevronDown, ChevronUp, PlayCircle, Link2, Star, X, Plus, ScanSearch, ArrowLeft, Lightbulb, PartyPopper } from "lucide-react";
import * as api from "../api";
import type { StructureAction, StructureDecision, StructureRec, StructureAnalysis, RecLink, ServiceKws, ServiceKwPage, ServiceKwItem, ServiceKwMode, Client } from "../api";
import { LinksTable, MetaTable } from "./WritingGuideView";
import { SELECTED_COLOR, REC_TYPE_LABEL } from "../lib/decisionColors";
import { Md } from "./RichText";
import Considerations from "./Considerations";
import StructureChat from "./StructureChat";
import { SiteScanNote } from "./SiteScanPanel";
import { humanize, analysisNames } from "../lib/humanize";
import { addSkipKeywords } from "../api";
export type PageKw = { term: string; impressions: number; position: number };

/** Per-keyword numbers shown in each recommendation (impressions, average position, ranking page today). */
export type KwStat = { impressions: number; position: number | null; page: string | null; fromFile: boolean };

/** What the recommendation asks you to do, in plain words. */
const DO_LABEL: Record<string, string> = {
  new_page: "צריך ליצור עמוד חדש",
  same_intent: "לרכז כמה מילים בעמוד אחד",
  cannibalization: "כמה עמודים מתחרים על אותן מילים: לבחור עמוד אחד",
  relocate: "להעביר מילים לעמוד שמתאים להן יותר",
  unassigned: "לשייך מילים שאין להן עמוד לעמוד קיים",
  site_strategy: "שינוי במבנה האתר / בקישורים הפנימיים",
};
const normU = (u: string | null | undefined) => (u ? decodePath(u).replace(/\/+$/, "").toLowerCase() : "");

function decodePath(u: string): string {
  try { return decodeURIComponent(u.replace(/^https?:\/\/[^/]+/, "")) || u; } catch { return u; }
}
const PRI: Record<string, string> = { high: "עדיפות גבוהה", medium: "עדיפות בינונית", low: "עדיפות נמוכה" };

export type Selection = { key: string; keywords: string[] } | null;

/** Units of stage 3: one per hub, big hubs split into parts of CHILDREN_PER_PART children
 *  ("H1.0", "H1.1" …; must match structure-chat), plus "SITE" for site-wide recommendations. */
const CHILDREN_PER_PART = 4;
function unitIds(a: StructureAnalysis | null | undefined): string[] {
  const out: string[] = [];
  for (const h of a?.hierarchy?.hubs || []) {
    if (h.children.length <= CHILDREN_PER_PART) out.push(h.id);
    else for (let p = 0; p * CHILDREN_PER_PART < h.children.length; p++) out.push(`${h.id}.${p}`);
  }
  return [...out, "SITE"];
}
function unitLabel(a: StructureAnalysis | null | undefined, u: string): string {
  if (u === "SITE") return "המלצות ברמת האתר";
  const [id, p] = u.split(".");
  const h = a?.hierarchy?.hubs.find((x) => x.id === id);
  return `${h?.name || id}${p != null ? ` (חלק ${Number(p) + 1})` : ""}`;
}
type Tab = "service" | "map" | "recs" | "chat";

/** The business's main service pages: found by URL + the team's corrections (same rule as the analysis). */
function serviceList(client: Client | null | undefined, pageOptions: { url: string; label: string }[]): { url: string; kind: "auto" | "manual" }[] {
  if (!client) return [];
  const urls = [...new Map([...pageOptions.map((p) => p.url), ...(client.key_pages?.include || [])].map((u) => [normU(u), u])).values()];
  return urls.map((u) => ({ url: u, kind: api.servicePageKind(u, client.key_pages) })).filter((p): p is { url: string; kind: "auto" | "manual" } => !!p.kind);
}
/** Every recommendation / site-map block sits in one soft frame that also wraps whatever is opened inside it. */
const FRAME = "rounded-2xl border-2 border-violet-200 bg-violet-50 p-5";
/** An approved recommendation: same frame, green. */
const FRAME_OK = "rounded-2xl border-2 border-emerald-300 bg-emerald-50 p-5";

/** Add a unit's recommendations to the list without repeating work: a keyword belongs to one recommendation
 *  only (the first that claimed it), and a keyword-less structure recommendation about the same pages isn't repeated. */
/** The system's recommendation as a choice: a keyword recommended for two service pages goes to the one that ranks
 *  better on it, and "assign" on any page wins over "mention" on another (one page competes on a keyword). */
function recommended(pages: ServiceKwPage[]): { assigned: Record<string, string>; mentions: Record<string, string> } {
  const pick = (mode: "assign" | "mention") => {
    const best = new Map<string, { url: string; pos: number }>();
    for (const p of pages) for (const it of p.items) {
      if (api.serviceKwMode(it) !== mode) continue;
      const pos = it.position ?? 999; const cur = best.get(it.keyword);
      if (!cur || pos < cur.pos) best.set(it.keyword, { url: p.url, pos });
    }
    return best;
  };
  const assigned = Object.fromEntries([...pick("assign")].map(([k, b]) => [k, b.url]));
  const mentions = Object.fromEntries([...pick("mention")].filter(([k]) => !(k in assigned)).map(([k, b]) => [k, b.url]));
  return { assigned, mentions };
}

function mergeRecs(prev: StructureRec[], add: StructureRec[]): StructureRec[] {
  const out = [...prev];
  const owned = new Set(prev.flatMap((r) => r.keywords));
  const sig = (r: StructureRec) => [...new Set(r.pages.map(normU))].sort().join("|");
  for (const r of add) {
    const kws = r.keywords.filter((k) => !owned.has(k));
    if (r.keywords.length && !kws.length) continue;
    if (!r.keywords.length && out.some((x) => !x.keywords.length && x.type === r.type && sig(x) && sig(x) === sig(r) && (x.bridge ? x.title : "") === (r.bridge ? r.title : ""))) continue;
    kws.forEach((k) => owned.add(k));
    out.push(kws.length === r.keywords.length ? r : { ...r, keywords: kws, actions: r.actions.filter((a) => kws.includes(a.keyword)) });
  }
  return out;
}

/** "יועץ מבנה האתר": one tool for the combined analysis (site map + recommendations) and the chat.
 *  The analysis runs in stages: 1) every keyword → intent cluster, 2) hierarchical site map,
 *  3) recommendations per parent page with structured considerations, 4) detailed user intent. */
export default function StructureAdvisor({ cid, from, to, decisions, selection, onSelect, renderCards, pageOptions, kwLines, kwStats, pageKws }: {
  cid: number; from: string; to: string;
  decisions: StructureDecision[];
  selection: Selection;
  onSelect: (s: Selection) => void;
  renderCards: (keywords: string[]) => ReactNode;
  pageOptions: { url: string; label: string }[];
  kwLines: (keywords: string[]) => string[];
  kwStats: (keyword: string) => KwStat;
  pageKws: (url: string) => PageKw[];
}) {
  const qc = useQueryClient();
  const { data: analysis } = useQuery({ queryKey: ["structure-analysis", cid], queryFn: () => api.getStructureAnalysis(cid), enabled: !!cid });
  const [tab, setTab] = useState<Tab | null>(null);
  const [open, setOpen] = useState(true);
  const [prog, setProg] = useState<{ label: string; done?: number; total?: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ask, setAsk] = useState<{ text: string; id: number } | null>(null);
  const [typeFilter, setTypeFilter] = useState<string | null>(null);
  // "הניתוח הסתיים בהצלחה" (stays until closed) and short on-screen messages (approval etc.).
  const [okMsg, setOkMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 6000); return () => clearTimeout(t); }, [toast]);
  const refresh = () => qc.invalidateQueries({ queryKey: ["structure-analysis", cid] });
  const { data: client } = useQuery({ queryKey: ["client", cid], queryFn: () => api.getClient(cid), enabled: !!cid });
  const svc = analysis?.service_kws ?? null;
  // Stage 2 is done by the system, and now the team has to choose the keywords of the service pages.
  const awaitingService = !!analysis?.map && !analysis.hierarchy && !!svc && !svc.confirmed_at;

  const acceptedKeys = new Set(decisions.map((d) => d.rec_key));
  const { data: engineRecs } = useQuery({ queryKey: ["recs", cid], queryFn: () => api.listRecommendations(cid), enabled: !!cid });
  const approvedLinks = new Set((engineRecs || []).filter((r) => r.type === "internal_link" && r.brief?.link).map((r) => `${r.rec_key}#${api.linkKey(r.brief!.link!)}`));
  const genDetails = async (r: StructureRec) => { const d = await api.structureRecDetails(cid, from, to, r); await refresh(); return d; };
  /** All at once: three recommendations in parallel; each result is saved by itself on the server as it ends. */
  const detailsAll = async (list: StructureRec[]) => {
    setErr(null); setOkMsg(null);
    const label = "מכין קישורים פנימיים, כותרות ומבנה כותרות לכל ההמלצות";
    let done = 0; const failed: string[] = [];
    setProg({ label, done: 0, total: list.length });
    try {
      await pool(list, async (r) => {
        try { await api.structureRecDetails(cid, from, to, r); await refresh(); }
        catch (e) { failed.push(`${r.title} (${((e as Error).message || "").slice(0, 100)})`); }
        setProg({ label, done: ++done, total: list.length });
      });
    } finally { setProg(null); refresh(); }
    if (failed.length) setErr(`${failed.length} המלצות לא הוכנו: ${failed.join(" · ")}. אפשר ללחוץ שוב על הכפתור כדי להשלים רק אותן.`);
    else { const m = `הסריקה הסתיימה בהצלחה: קישורים פנימיים, כותרות ומבנה כותרות מוכנים ל-${list.length} המלצות.`; setOkMsg(m); setToast(m); }
  };
  const detailProps = {
    onDetails: async (r: StructureRec) => { await genDetails(r); },
    linkApproved: (r: StructureRec, l: RecLink) => approvedLinks.has(`${r.key}#${api.linkKey(l)}`),
    onApproveLink: async (r: StructureRec, l: RecLink) => { await api.approveInternalLink(cid, r, l); await qc.invalidateQueries({ queryKey: ["recs", cid] }); },
  };
  const names = analysisNames(analysis);
  const fix = (t: string | null | undefined) => humanize(t, names);
  // Plain words instead of the AI's shorthand; cards that came back empty are hidden.
  const allRecs: StructureRec[] = (analysis?.recs || []).filter((r) => (r.title || "").trim() || r.keywords.length).map((r) => ({
    ...r, title: fix(r.title), explanation: fix(r.explanation), extra_steps: fix(r.extra_steps), new_page_title: r.new_page_title,
    intent_analysis: r.intent_analysis ? fix(r.intent_analysis) : r.intent_analysis,
    considerations: r.considerations ? {
      facts: (r.considerations.facts || []).map(fix), intent: fix(r.considerations.intent),
      options: (r.considerations.options || []).map((o) => ({ ...o, option: fix(o.option), pros: fix(o.pros), cons: fix(o.cons) })),
      risks: fix(r.considerations.risks), why: fix(r.considerations.why),
    } : r.considerations,
  }));
  const recs = allRecs.filter((r) => !acceptedKeys.has(r.key));
  const nextColor = decisions.length ? Math.max(...decisions.map((d) => d.color)) + 1 : 0;
  const activeTab: Tab = tab ?? (awaitingService ? "service" : recs.length ? "recs" : analysis?.hierarchy ? "map" : "chat");

  // Run `fn` over items, 3 at a time.
  const pool = async <T,>(items: T[], fn: (t: T) => Promise<void>) => {
    let i = 0;
    await Promise.all([0, 1, 2].map(async () => { while (i < items.length) await fn(items[i++]); }));
  };

  const fillIntents = async (list: StructureRec[]) => {
    const todo = list.filter((r) => !r.intent_analysis && r.keywords.length > 0);
    if (!todo.length) return list;
    const out = new Map<string, string>(); let done = 0;
    const label = "שלב 5 מתוך 5: כותב כוונת משתמש מפורטת לכל המלצה";
    setProg({ label, done: 0, total: todo.length });
    await pool(todo, async (r) => {
      try { out.set(r.key, (await api.structureRecIntent(cid, r, kwLines(r.keywords))).intent_analysis); } catch { /* can be completed later */ }
      setProg({ label, done: ++done, total: todo.length });
    });
    const merged = list.map((r) => (out.has(r.key) ? { ...r, intent_analysis: out.get(r.key) } : r));
    await api.saveStructureRecs(cid, merged);
    return merged;
  };

  /** Stage 2: for every main service page, which keywords should compete on it (a recommendation; the team
   *  decides). Pages that already have an answer are kept, so a retry only repeats what failed. */
  const runServiceStage = async (prev: ServiceKws | null): Promise<ServiceKws> => {
    const urls = serviceList(client, pageOptions).map((p) => p.url);
    const at = (u: string) => urls.findIndex((x) => normU(x) === normU(u));
    const pages: ServiceKwPage[] = (prev?.pages || []).filter((p) => !p.error && at(p.url) >= 0);
    const todo = urls.filter((u) => !pages.some((p) => normU(p.url) === normU(u)));
    const label = "שלב 2 מתוך 5: ממליץ אילו מילים כדאי לשייך לכל עמוד שירות ראשי";
    let done = 0;
    setProg({ label, done: 0, total: todo.length });
    const fresh: ServiceKwPage[] = [];
    await pool(todo, async (u) => {
      try { fresh.push((await api.runStructureStage(cid, from, to, "service_kws", undefined, undefined, u)).page); }
      catch (e) { fresh.push({ url: u, title: decodePath(u), items: [], error: (e as Error).message || "שגיאה לא ידועה" }); }
      setProg({ label, done: ++done, total: todo.length });
    });
    const all = [...pages, ...fresh].sort((a, b) => at(a.url) - at(b.url));
    // Starting point = the system's recommendation. A keyword recommended for two service pages goes to the one
    // that ranks better on it. Choices the team already made are kept.
    const assigned: Record<string, string> = {};
    for (const [k, u] of Object.entries(prev?.assigned || {})) if (all.some((p) => normU(p.url) === normU(u))) assigned[k] = u;
    const mentions: Record<string, string> = {};
    for (const [k, u] of Object.entries(prev?.mentions || {})) if (!(k in assigned) && all.some((p) => normU(p.url) === normU(u))) mentions[k] = u;
    const rec = recommended(fresh);
    for (const [k, u] of Object.entries(rec.assigned)) if (!(k in assigned) && !(k in mentions)) assigned[k] = u;
    for (const [k, u] of Object.entries(rec.mentions)) if (!(k in assigned) && !(k in mentions)) mentions[k] = u;
    const value: ServiceKws = { pages: all, assigned, mentions, confirmed_at: null };
    await api.saveServiceKws(cid, value);
    return value;
  };

  /** The staged pipeline. `resume` continues from what is already saved. It stops after stage 2 and waits for the
   *  team to choose the keywords of the service pages ("המשך להשלמת הסריקה" continues from there). */
  const runAll = async (resume: boolean) => {
    setErr(null); setOkMsg(null); setTab("map");
    try {
      if (!client) throw new Error("נתוני הלקוח עוד נטענים, נסה שוב בעוד רגע");
      let a: StructureAnalysis | null = resume ? await api.getStructureAnalysis(cid) : null;
      // A new analysis starts from the full Search Console data of these dates (see api.ensureGscRange).
      if (!resume) {
        setProg({ label: "מושך את הנתונים המלאים מסרצ׳ קונסול לתאריכים שנבחרו" });
        try { const g = await api.ensureGscRange(cid, from, to); if (g.fetched) await qc.invalidateQueries({ queryKey: ["kw-map", cid, from, to] }); }
        catch (e) { if (!confirm(`לא הצלחתי למשוך את הנתונים המלאים מסרצ׳ קונסול (${(e as Error).message.slice(0, 160)}).

להמשיך בניתוח עם הנתונים היומיים שנשמרו במערכת? הם חלקיים, ומיקומים וחשיפות לפי עמוד עשויים להיות לא מדויקים.`)) { setProg(null); return; } }
      }
      if (!a?.map) {
        setProg({ label: "שלב 1 מתוך 5: ממפה את כל מילות המפתח לקבוצות כוונה (כדקה)" });
        await api.runStructureStage(cid, from, to, "map"); await refresh();
        a = await api.getStructureAnalysis(cid);
      }
      // An analysis made before this stage existed (it has a site map but no service keywords) continues as it was.
      if (!a?.hierarchy && !a?.service_kws?.confirmed_at) {
        if (!serviceList(client, pageOptions).length) {
          await api.saveServiceKws(cid, { pages: [], assigned: {}, mentions: {}, confirmed_at: new Date().toISOString() });
        } else {
          await runServiceStage(a?.service_kws ?? null);
          await refresh();
          setTab("service");
          setToast("המיפוי הסתיים. עכשיו בחר את מילות עמודי השירות ולחץ \"המשך להשלמת הסריקה\".");
          return;
        }
      }
      if (!a?.hierarchy) { setProg({ label: "שלב 3 מתוך 5: בונה מפת אתר היררכית: עמודי אב ועמודי בן (כדקה)" }); await api.runStructureStage(cid, from, to, "hierarchy"); await refresh(); }
      const fresh = await api.getStructureAnalysis(cid);
      const units = unitIds(fresh);
      let recs: StructureRec[] = resume ? [...(fresh?.recs || [])] : [];
      // A unit is done when it was recorded as done (even with 0 recs), or it already has recs.
      const doneUnits = new Set<string>([...(resume ? fresh?.debug?.done_units || [] : []), ...recs.map((r) => r.key.split("-")[0])]);
      // Recs of a hub analysed before it was split into parts ("H1") count for all its parts.
      for (const u of units) if (u.includes(".") && doneUnits.has(u.split(".")[0])) doneUnits.add(u);
      const allTodo = units.filter((u) => !doneUnits.has(u));
      const todo = allTodo.filter((u) => u !== "SITE");
      const siteTodo = allTodo.includes("SITE");
      let done = 0; const failed: Record<string, string> = {};
      const label = "שלב 4 מתוך 5: המלצות לכל עמוד אב (עמוד אב גדול מנותח בכמה חלקים)";
      const total = todo.length + (siteTodo ? 1 : 0);
      setProg({ label, done: 0, total });
      await pool(todo, async (u) => {
        try {
          const r = await api.runStructureStage(cid, from, to, "recs", u);
          recs = mergeRecs(recs, r.recs || []); doneUnits.add(u); delete failed[u];
        } catch (e) { failed[u] = (e as Error).message || "שגיאה לא ידועה"; }
        await api.saveStructureRecs(cid, recs, { done_units: [...doneUnits], failed });
        setProg({ label, done: ++done, total });
      });
      if (siteTodo) {
        try {
          const r = await api.runStructureStage(cid, from, to, "recs", "SITE", recs.map((x) => x.title).filter(Boolean));
          recs = mergeRecs(recs, r.recs || []); doneUnits.add("SITE");
        } catch (e) { failed.SITE = (e as Error).message || "שגיאה לא ידועה"; }
        setProg({ label, done: ++done, total });
      }
      await api.saveStructureRecs(cid, recs, { done_units: [...doneUnits], failed });
      await refresh();
      const nFailed = Object.keys(failed).length;
      if (nFailed) setErr(`${nFailed} חלקים לא הושלמו: ${Object.entries(failed).map(([u, m]) => `${unitLabel(fresh, u)} (${m.slice(0, 120)})`).join(" · ")}. אפשר ללחוץ "המשך את הניתוח" כדי להשלים רק אותם.`);
      const final = await fillIntents(recs);
      setTab("recs");
      if (!nFailed) {
        const m = `הניתוח הסתיים בהצלחה. נמצאו ${final.length} המלצות, ממוינות לפי עדיפות.`;
        setOkMsg(m); setToast(m);
      }
    } catch (e) {
      setErr(`${(e as Error).message}. אפשר ללחוץ "המשך את הניתוח" כדי להמשיך מאיפה שעצר.`);
    } finally { setProg(null); refresh(); }
  };

  /** "המשך להשלמת הסריקה": the team's choice becomes binding, then site map → recommendations → user intent.
   *  If a site map already exists it was built on the previous choice, so it and the open recommendations are rebuilt. */
  const continueFromService = async (value: ServiceKws) => {
    const restart = !!analysis?.hierarchy;
    if (restart && !confirm("לבנות מחדש את מפת האתר ואת ההמלצות הפתוחות לפי הבחירה החדשה? החלטות שכבר אושרו נשמרות.")) return;
    setErr(null);
    try {
      await api.saveServiceKws(cid, { ...value, confirmed_at: new Date().toISOString() }, restart);
      await refresh();
    } catch (e) { setErr(`לא הצלחתי לשמור את הבחירה: ${(e as Error).message}`); return; }
    await runAll(true);
  };

  // Service pages added after stage 2 ran (e.g. the home page): analysed alone, without a new full analysis.
  const missingSvc = analysis?.map && svc ? serviceList(client, pageOptions).filter((p) => !svc.pages.some((x) => normU(x.url) === normU(p.url))) : [];
  const svcLabel = (u: string) => (decodePath(u).replace(/^https?:\/\/[^/]+/, "") || "/") === "/" ? "עמוד הבית" : decodePath(u);
  const analyseMissingSvc = async () => {
    setErr(null); setOkMsg(null);
    try {
      const v = await runServiceStage(svc);
      await refresh(); setTab("service");
      const bad = v.pages.filter((p) => p.error && missingSvc.some((m) => normU(m.url) === normU(p.url)));
      if (bad.length) setErr(`הניתוח של ${bad.map((p) => svcLabel(p.url)).join(", ")} נכשל: ${bad[0].error}. אפשר לנסות שוב.`);
      else setToast(`${missingSvc.map((p) => svcLabel(p.url)).join(", ")} נותח ונוסף לבחירת המילים. בדוק את הבחירות שלו ולחץ "המשך להשלמת הסריקה".`);
    } catch (e) { setErr((e as Error).message); }
    finally { setProg(null); }
  };
  const hubsCount = analysis?.hierarchy?.hubs?.length || 0;
  const recsUnits = new Set([...allRecs.map((r) => r.key.split("-")[0]), ...(analysis?.debug?.done_units || [])]);
  const isDone = (u: string) => recsUnits.has(u) || (u.includes(".") && recsUnits.has(u.split(".")[0]));
  const incomplete = !!analysis?.map && (!analysis.hierarchy || !unitIds(analysis).every(isDone));
  const missingIntent = allRecs.filter((r) => !r.intent_analysis && r.keywords.length > 0).length;
  const askAbout = (r: StructureRec) => { setTab("chat"); setAsk({ text: `לגבי ההמלצה "${r.title}" (key: ${r.key}): פרט את השיקולים ואת החלופות, ומה היית עושה אחרת אם בכלל?`, id: Date.now() }); };

  const TabBtn = ({ k, icon, label }: { k: Tab; icon: ReactNode; label: string }) => (
    <button className={`text-sm px-3 py-1.5 rounded-lg inline-flex items-center gap-1.5 ${activeTab === k ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-100"}`} onClick={() => setTab(k)}>{icon} {label}</button>
  );

  return (
    <div className="card mb-4 border-r-4 border-r-brand-400">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <button className="font-semibold flex items-center gap-2 text-slate-800" onClick={() => setOpen((o) => !o)}>
          <Bot size={18} className="text-brand-600" /> יועץ מבנה האתר (AI): ניתוח כולל ושיחה
          {open ? <ChevronUp size={16} className="text-slate-400" /> : <ChevronDown size={16} className="text-slate-400" />}
        </button>
        <div className="flex items-center gap-2 flex-wrap">
          {analysis?.created_at && <span className="text-xs text-slate-400">ניתוח אחרון: {new Date(analysis.created_at).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" })}</span>}
          {incomplete && !prog && <button className="btn-secondary text-sm" onClick={() => (awaitingService ? setTab("service") : runAll(true))}><PlayCircle size={15} /> המשך את הניתוח</button>}
          <button className="btn-primary text-sm" disabled={!!prog} onClick={() => { if (!analysis || confirm("להריץ ניתוח כולל חדש? ההמלצות הפתוחות הנוכחיות יוחלפו (החלטות שאושרו נשמרות).")) runAll(false); }}>
            {prog ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />} {analysis?.map ? "נתח מחדש" : "ניתוח AI כולל"}
          </button>
        </div>
      </div>
      {open && (
        <>
          <div className="mt-1"><SiteScanNote cid={cid} /></div>
          <ServicePagesBox cid={cid} pageOptions={pageOptions} analysed={!!analysis?.map} busy={!!prog} />
          {prog && (
            <div className="mt-3 text-sm text-slate-600 bg-brand-50 border border-brand-100 rounded-lg px-3 py-2 flex items-center gap-2 flex-wrap">
              <Loader2 size={14} className="animate-spin shrink-0" /> {prog.label}{prog.total ? ` · ${prog.done}/${prog.total}` : ""}
              <span className="text-xs text-slate-400 mr-auto">יש להשאיר את הדף פתוח עד הסיום</span>
            </div>
          )}
          {err && <div className="mt-3 text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{err}</div>}
          {okMsg && !prog && (
            <div className="mt-3 text-sm font-medium text-emerald-900 bg-emerald-50 border border-emerald-300 rounded-lg px-3 py-2 flex items-center gap-2">
              <PartyPopper size={16} className="shrink-0 text-emerald-600" /> <span className="flex-1">{okMsg}</span>
              <button className="text-emerald-700 hover:text-emerald-900 p-0.5" title="סגור" onClick={() => setOkMsg(null)}><X size={15} /></button>
            </div>
          )}
          {!err && !prog && awaitingService && (
            <div className="mt-3 text-sm text-violet-900 bg-violet-50 border border-violet-200 rounded-lg px-3 py-2 flex items-center gap-2 flex-wrap">
              <Lightbulb size={15} className="shrink-0" />
              <span>הניתוח מחכה לך: קבע אילו מילות מפתח יתחרו על עמודי השירות הראשיים, ואז לחץ "המשך להשלמת הסריקה".</span>
              {activeTab !== "service" && <button className="btn-secondary text-xs py-1 px-2 mr-auto" onClick={() => setTab("service")}>לבחירת המילים</button>}
            </div>
          )}
          {!prog && missingSvc.length > 0 && (
            <div className="mt-3 text-sm text-violet-900 bg-violet-50 border border-violet-300 rounded-lg px-3 py-2 flex items-center gap-2 flex-wrap">
              <Star size={15} className="shrink-0" />
              <span className="flex-1 min-w-[240px]">
                {missingSvc.length === 1 ? "עמוד שירות ראשי שנוסף אחרי הניתוח ועוד לא נותח" : `${missingSvc.length} עמודי שירות ראשיים שנוספו אחרי הניתוח ועוד לא נותחו`}: <b>{missingSvc.map((p) => svcLabel(p.url)).join(", ")}</b>.
                {" "}הניתוח יבדוק רק אותו (בלי סריקה מלאה) ויוסיף אותו לבחירת מילות עמודי השירות. הבחירות שכבר עשית נשמרות{analysis?.hierarchy ? '. אחרי שתאשר את המילים שלו, "המשך להשלמת הסריקה" יבנה מחדש את מפת האתר ואת ההמלצות הפתוחות כדי שהעמוד ייכנס לניתוח הגדול (החלטות שאושרו נשמרות)' : ""}.
              </span>
              <button className="btn-primary text-xs py-1 px-2.5" onClick={analyseMissingSvc}><ScanSearch size={14} /> נתח רק {missingSvc.length === 1 ? "אותו" : "אותם"}</button>
            </div>
          )}
          {!err && !prog && incomplete && analysis?.hierarchy && (
            <div className="mt-3 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              הניתוח לא הושלם. חסרים: {unitIds(analysis).filter((u) => !isDone(u)).map((u) => unitLabel(analysis, u)).join(" · ")}
              {Object.keys(analysis.debug?.failed || {}).length > 0 && <> · סיבה אחרונה: {Object.values(analysis.debug!.failed!)[0].slice(0, 140)}</>}. לחץ "המשך את הניתוח".
            </div>
          )}
          {!prog && missingIntent > 0 && !incomplete && (
            <button className="mt-3 btn-secondary text-xs" onClick={async () => { await fillIntents(allRecs); setProg(null); refresh(); }}><Sparkles size={13} /> השלם כוונת משתמש ל-{missingIntent} המלצות</button>
          )}
          {decisions.length > 0 && (
            <div className="mt-3 text-sm bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
              <span className="text-emerald-800 inline-flex items-center gap-1.5"><CheckCircle2 size={15} /> {decisions.length} החלטות אושרו. הן צבועות בטבלה למטה, והרשימה המלאה עם השיקולים וכפתור הביטול נמצאת בלשונית כוונת המשתמש.</span>
              <Link to={`/clients/${cid}/user-intent`} className="text-xs text-emerald-700 font-medium hover:underline">לרשימת ההחלטות ←</Link>
            </div>
          )}

          <div className="flex gap-1 mt-3 border-b border-slate-100 pb-2 flex-wrap">
            {svc && svc.pages.length > 0 && <TabBtn k="service" icon={<Star size={15} />} label={`מילות עמודי השירות (${Object.keys(svc.assigned || {}).length})`} />}
            <TabBtn k="map" icon={<Network size={15} />} label={`מפת האתר${hubsCount ? ` (${hubsCount} עמודי אב)` : ""}`} />
            <TabBtn k="recs" icon={<ListChecks size={15} />} label={`המלצות (${recs.length})`} />
            <TabBtn k="chat" icon={<MessageCircle size={15} />} label="שיחה" />
          </div>

          <div className="mt-3">
            {/* Kept mounted so choices made after the confirmation aren't lost when switching tabs */}
            {svc && svc.pages.length > 0 && (
              <div className={activeTab === "service" ? "" : "hidden"}>
              <ServiceKwPanel onSaved={refresh} key={`${analysis?.created_at}-${svc.pages.length}-${svc.confirmed_at}`} cid={cid} value={svc} busy={!!prog} rebuilt={!!analysis?.hierarchy}
                allKeywords={(analysis?.map?.clusters || []).filter((c) => c.id !== "C_IRR").flatMap((c) => c.keywords)} kwStats={kwStats}
                onRetry={async () => { setErr(null); try { await runServiceStage(svc); await refresh(); } catch (e) { setErr((e as Error).message); } finally { setProg(null); } }}
                onContinue={continueFromService} />
              </div>
            )}
            {activeTab === "map" && <SiteMapView cid={cid} analysis={analysis ?? null} onSelect={onSelect} selection={selection} fix={fix} pageKws={pageKws} kwStats={kwStats} />}
            {activeTab === "recs" && (
              allRecs.length === 0 ? (
                <p className="text-sm text-slate-400">{analysis?.map ? "אין המלצות פתוחות." : 'עדיין לא בוצע ניתוח. לחץ "ניתוח AI כולל".'}</p>
              ) : (
                <>
                <RecsSummary recs={recs} accepted={decisions.length} kwStats={kwStats} filter={typeFilter} setFilter={setTypeFilter} cid={cid} />
                <DetailsAllBar recs={recs} busy={!!prog} onRun={detailsAll} />
                <RecsByHub decisionOf={(k) => decisions.find((d) => d.rec_key === k)} recs={typeFilter ? allRecs.filter((r) => r.type === typeFilter || (typeFilter === "new_page" && r.actions.some((a) => !a.page_url))) : recs} hubOrder={(analysis?.hierarchy?.hubs || []).map((h) => h.name)} selection={selection}
                  onToggle={(r) => onSelect(selection?.key === r.key ? null : { key: r.key, keywords: r.keywords })}
                  renderCards={renderCards} pageOptions={pageOptions} onAsk={askAbout} kwStats={kwStats} {...detailProps}
                  onAccept={async (r, p) => {
                    // The approval keeps everything: links, titles/meta and heading outlines are prepared first if missing.
                    let full = r;
                    if (!r.details) { try { full = { ...r, details: await genDetails(r) }; } catch (e) { throw new Error(`לא הצלחתי להכין קישורים פנימיים וכותרות להמלצה (${(e as Error).message}). נסה שוב.`); } }
                    await api.acceptStructureDecision(cid, full, { ...p, color: nextColor, kwStat: (k) => { const s = kwStats(k); return { impressions: s.impressions, position: s.position ?? null }; } });
                    await Promise.all(["structure-decisions", "kw-targets", "recs", "tasks"].map((k) => qc.invalidateQueries({ queryKey: [k, cid] })));
                    onSelect(null);
                    setToast(`ההמלצה "${r.title}" אושרה ועברה להצעות שיפור תוכן.`);
                  }} />
                </>
              )
            )}
            {/* Kept mounted so the conversation isn't lost when switching tabs */}
            <div className={activeTab === "chat" ? "" : "hidden"}>
              <StructureChat cid={cid} from={from} to={to} ask={ask} onAnswered={(proposed) => { if (proposed.length) refresh(); }} />
            </div>
          </div>
        </>
      )}
      {toast && (
        <div role="status" className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 max-w-lg w-[calc(100%-2rem)] bg-emerald-600 text-white rounded-xl shadow-lg px-4 py-3 flex items-center gap-2 text-sm">
          <CheckCircle2 size={18} className="shrink-0" /> <span className="flex-1">{toast}</span>
          <button className="p-0.5 opacity-80 hover:opacity-100" title="סגור" onClick={() => setToast(null)}><X size={15} /></button>
        </div>
      )}
    </div>
  );
}

/** "סרוק קישורים פנימיים לכל ההמלצות": prepares links + titles + outlines for every open recommendation that has none. */
function DetailsAllBar({ recs, busy, onRun }: { recs: StructureRec[]; busy: boolean; onRun: (list: StructureRec[]) => Promise<void> }) {
  const missing = recs.filter((r) => !r.details);
  const ready = recs.length - missing.length;
  return (
    <div className="mb-3 flex items-center gap-2 flex-wrap text-sm bg-indigo-50 border border-indigo-200 rounded-lg px-3 py-2">
      <Link2 size={15} className="text-indigo-700 shrink-0" />
      <span className="text-indigo-900">קישורים פנימיים, כותרות ומבנה כותרות: מוכנים ל-{ready} מתוך {recs.length} המלצות פתוחות.</span>
      {missing.length > 0 && (
        <button className="btn-primary text-xs py-1 px-2.5 mr-auto" disabled={busy} onClick={() => onRun(missing)}
          title="מכין לכל ההמלצות הפתוחות שעוד אין להן את הקישורים הפנימיים, הכותרות ותיאורי המטא ומבנה הכותרות. אפשר להמשיך לעבוד בזמן הזה.">
          <ScanSearch size={14} /> סרוק קישורים פנימיים לכל ההמלצות ({missing.length})
        </button>
      )}
    </div>
  );
}

/** Stage 1+2 output: the hierarchical site map (parent → children) and every intent cluster. */
/** The business's main service pages: found by their URL, corrected by the team. The analysis makes each one a
 *  parent page and aims the recommendations at strengthening it. */
/** Step 1, before the analysis: the business's main service pages. Found by their URL, corrected by the team
 *  (pick from the list or paste URLs), and read from the live site with "סרוק עמודי שירות ראשיים". */
function ServicePagesBox({ cid, pageOptions, analysed, busy }: { cid: number; pageOptions: { url: string; label: string }[]; analysed: boolean; busy: boolean }) {
  const qc = useQueryClient();
  const { data: client } = useQuery({ queryKey: ["client", cid], queryFn: () => api.getClient(cid), enabled: !!cid });
  const [adding, setAdding] = useState(false);
  const [paste, setPaste] = useState("");
  const [pasteErr, setPasteErr] = useState("");
  const [changed, setChanged] = useState(false);
  const inv = () => qc.invalidateQueries({ queryKey: ["client", cid] });
  const set = useMutation({
    mutationFn: (v: { url: string; on: boolean }) => api.setServicePage(client!, v.url, v.on),
    onSuccess: () => { setChanged(true); return inv(); },
  });
  const addMany = useMutation({
    mutationFn: (urls: string[]) => api.addServicePages(client!, urls),
    onSuccess: () => { setChanged(true); setPaste(""); setAdding(false); return inv(); },
  });
  const scan = useMutation({
    mutationFn: (urls: string[]) => api.scanServicePages(cid, urls),
    onSuccess: () => Promise.all(["site-scan", "crawl-status", "pages"].map((k) => qc.invalidateQueries({ queryKey: [k, cid] }))),
  });
  if (!client) return null;
  const list = serviceList(client, pageOptions);
  const rest = pageOptions.filter((p) => !api.servicePageKind(p.url, client.key_pages));
  const host = (client.domain || "").replace(/^sc-domain:/, "").replace(/^https?:\/\//i, "").replace(/^www\./, "").split("/")[0].toLowerCase();
  const addPasted = () => {
    const urls = [...new Set(paste.split(/[\s,]+/).map((u) => u.trim()).filter(Boolean))];
    const bad = urls.filter((u) => { try { const h = new URL(u).host.replace(/^www\./, "").toLowerCase(); return !!host && h !== host; } catch { return true; } });
    if (!urls.length) return;
    if (bad.length) { setPasteErr(`כתובות לא תקינות או שאינן באתר של הלקוח (${host}): ${bad.slice(0, 3).join(" , ")}`); return; }
    setPasteErr("");
    addMany.mutate(urls);
  };
  const failed = (scan.data?.pages || []).filter((p) => !p.ok);
  return (
    <div className="mt-2 border border-amber-200 bg-amber-50/60 rounded-lg px-3 py-2.5 text-sm">
      <div className="flex items-center gap-2 flex-wrap">
        <b className="text-amber-900 inline-flex items-center gap-1"><Star size={14} /> שלב מקדים: עמודי השירות הראשיים של העסק ({list.length})</b>
        <span className="text-xs text-slate-600">קבע את הרשימה לפני הניתוח. אחרי מיפוי המילים תבחר אילו מילים יתחרו על כל עמוד שירות, ורק אז ייבנו מפת האתר וההמלצות.</span>
      </div>
      <div className="flex flex-wrap gap-1.5 mt-2 items-center">
        {list.length === 0 && <span className="text-xs text-rose-700">לא זוהו עמודי שירות. הוסף אותם כדי שהניתוח יתייחס אליהם כעמודים הראשיים של העסק.</span>}
        {list.map((p) => (
          <span key={p.url} className="bg-white border border-amber-200 rounded-full pr-2.5 pl-1 py-0.5 text-xs inline-flex items-center gap-1">
            <a href={p.url} target="_blank" rel="noreferrer" className="text-sky-700 hover:underline">{decodePath(p.url)}</a>
            {p.kind === "manual" && <span className="text-slate-400">(נוסף ידנית)</span>}
            <button className="text-slate-400 hover:text-rose-600" title="לא עמוד שירות" disabled={set.isPending} onClick={() => set.mutate({ url: p.url, on: false })}><X size={12} /></button>
          </span>
        ))}
      </div>
      <div className="flex flex-wrap gap-2 mt-2 items-center">
        {!adding ? (
          <button className="btn-secondary text-xs py-1 px-2" onClick={() => setAdding(true)}><Plus size={13} /> הוסף עמודי שירות</button>
        ) : (
          <div className="w-full bg-white border border-amber-200 rounded-lg p-2 space-y-2">
            <div className="flex flex-wrap gap-2 items-center">
              <span className="text-xs text-slate-600">בחר מהעמודים שבמערכת:</span>
              <select className="input text-xs py-1 max-w-sm" value="" onChange={(e) => e.target.value && set.mutate({ url: e.target.value, on: true })}>
                <option value="">בחר עמוד…</option>
                {rest.map((p) => <option key={p.url} value={p.url}>{p.label}</option>)}
              </select>
            </div>
            <div>
              <span className="text-xs text-slate-600">או הדבק כתובות URL של עמודי שירות (כתובת בכל שורה):</span>
              <textarea className="input w-full text-xs mt-1" dir="ltr" rows={3} placeholder={`https://${host || "example.co.il"}/שירותים/שם-השירות/`} value={paste} onChange={(e) => setPaste(e.target.value)} />
            </div>
            <div className="flex gap-2 items-center flex-wrap">
              <button className="btn-primary text-xs py-1 px-2" disabled={!paste.trim() || addMany.isPending} onClick={addPasted}>{addMany.isPending ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />} הוסף את הכתובות</button>
              <button className="btn-secondary text-xs py-1 px-2" onClick={() => { setAdding(false); setPasteErr(""); }}>סגור</button>
              {pasteErr && <span className="text-xs text-rose-700">{pasteErr}</span>}
            </div>
          </div>
        )}
        <button className="btn-secondary text-xs py-1 px-2" disabled={scan.isPending || busy || list.length === 0} onClick={() => scan.mutate(list.map((p) => p.url))}
          title="קורא עכשיו מהאתר את התוכן של עמודי השירות בלבד, כדי שהניתוח יתבסס על הטקסט העדכני שלהם. לא משנה דבר באתר.">
          {scan.isPending ? <Loader2 size={13} className="animate-spin" /> : <ScanSearch size={13} />} {scan.isPending ? "סורק את עמודי השירות…" : "סרוק עמודי שירות ראשיים"}
        </button>
        {scan.isSuccess && (
          <span className={`text-xs ${failed.length ? "text-amber-800" : "text-emerald-700"}`}>
            נסרקו {scan.data.pages.length - failed.length} מתוך {scan.data.pages.length} עמודים{failed.length ? "" : " ✓"}
          </span>
        )}
      </div>
      {(set.isError || addMany.isError || scan.isError) && <div className="text-xs text-rose-700 mt-1">{((set.error || addMany.error || scan.error) as Error).message}</div>}
      {failed.length > 0 && (
        <ul className="text-xs text-amber-800 mt-1.5 space-y-0.5">
          {failed.map((p) => <li key={p.url}>{decodePath(p.url)}: {p.issue}</li>)}
        </ul>
      )}
      {changed && analysed && <div className="text-xs text-amber-800 mt-1.5">הרשימה השתנתה. לחץ "נתח מחדש" כדי שהניתוח יתעדכן בהתאם.</div>}
    </div>
  );
}

/** Stage 2 screen: per main service page, the keywords it ranks for — the system's recommendation with its
 *  reasoning, the numbers, and the team's choice out of three: the page competes on the keyword ("שייך לעמוד שירות"),
 *  it only mentions it and links to the page that owns it ("אזכור וקישור"), or neither ("לא לשייך").
 *  Nothing is decided for the team: the later stages follow only what is chosen here. */
const MODE_UI: Record<ServiceKwMode, { rec: string; badge: string }> = {
  assign: { rec: "מומלץ: לשייך לעמוד השירות", badge: "bg-emerald-100 text-emerald-800" },
  mention: { rec: "מומלץ: אזכור וקישור", badge: "bg-sky-100 text-sky-800" },
  none: { rec: "מומלץ: לא לשייך", badge: "bg-slate-100 text-slate-600" },
};
/** A page position measured on fewer impressions than this is noise, not a ranking. */
const LOW_SAMPLE = 10;
/** More different topics than this linked out of one service page is too many outgoing links. */
const MAX_MENTION_TOPICS = 4;

function ServiceKwPanel({ cid, value, allKeywords, kwStats, busy, rebuilt, onContinue, onRetry, onSaved }: {
  cid: number; value: ServiceKws; allKeywords: string[]; kwStats: (k: string) => KwStat; busy: boolean;
  /** A site map already exists, so continuing rebuilds it and the open recommendations. */
  rebuilt: boolean;
  onContinue: (v: ServiceKws) => Promise<void>; onRetry: () => Promise<void>; onSaved: () => void;
}) {
  const [pages, setPages] = useState<ServiceKwPage[]>(value.pages);
  const [assigned, setAssigned] = useState<Record<string, string>>(value.assigned || {});
  const [mentions, setMentions] = useState<Record<string, string>>(value.mentions || {});
  const [dirty, setDirty] = useState(false);
  const [saveErr, setSaveErr] = useState("");
  const [newKw, setNewKw] = useState<Record<string, string>>({});
  const [going, setGoing] = useState(false);
  const confirmed = !!value.confirmed_at;
  // Before the choice was confirmed every change is saved at once; afterwards it is kept here until
  // "המשך להשלמת הסריקה", because the saved choice is what the existing map and recommendations were built on.
  const persist = (p: ServiceKwPage[], a: Record<string, string>, m: Record<string, string>) => {
    setPages(p); setAssigned(a); setMentions(m);
    if (confirmed) { setDirty(true); return; }
    api.saveServiceKws(cid, { pages: p, assigned: a, mentions: m, confirmed_at: null }).then(() => { setSaveErr(""); onSaved(); }, (e) => setSaveErr((e as Error).message || "השמירה נכשלה"));
  };
  const sameUrl = (a: string, b: string) => normU(a) === normU(b);
  const stateOf = (kw: string, url: string): ServiceKwMode =>
    assigned[kw] && sameUrl(assigned[kw], url) ? "assign" : mentions[kw] && sameUrl(mentions[kw], url) ? "mention" : "none";
  /** One page competes on a keyword, so a choice here replaces a choice made for it on another service page. */
  const setChoice = (kw: string, url: string, mode: ServiceKwMode) => {
    const a = { ...assigned }; const m = { ...mentions };
    if (mode === "assign") { a[kw] = url; delete m[kw]; }
    else if (mode === "mention") { m[kw] = url; delete a[kw]; }
    else { if (a[kw] && sameUrl(a[kw], url)) delete a[kw]; if (m[kw] && sameUrl(m[kw], url)) delete m[kw]; }
    persist(pages, a, m);
  };
  const addKeyword = (p: ServiceKwPage) => {
    const typed = (newKw[p.url] || "").trim();
    const kw = allKeywords.find((k) => k === typed) || allKeywords.find((k) => k.toLowerCase() === typed.toLowerCase());
    if (!kw) { setSaveErr(`המילה "${typed}" לא נמצאת בנתוני מילות המפתח של הלקוח. בחר מילה מהרשימה שנפתחת בזמן ההקלדה.`); return; }
    setSaveErr("");
    const st = kwStats(kw);
    const onThis = !!st.page && sameUrl(st.page, p.url);
    const item: ServiceKwItem = {
      keyword: kw, impressions: st.impressions, position: onThis ? st.position : null, page_impressions: 0,
      best_page: st.page, best_position: st.position, keep: true, mode: "assign", reason: "נוספה על ידך.", source: "manual",
    };
    const next = pages.map((x) => (x.url === p.url && !x.items.some((i) => i.keyword === kw) ? { ...x, items: [...x.items, item] } : x));
    setNewKw((m) => ({ ...m, [p.url]: "" }));
    const m = { ...mentions }; delete m[kw];
    persist(next, { ...assigned, [kw]: p.url }, m);
  };
  const acceptAll = () => { const r = recommended(pages); persist(pages, r.assigned, r.mentions); };
  const total = Object.keys(assigned).length;
  const totalMentions = Object.keys(mentions).length;
  const failedPages = pages.filter((p) => p.error);
  const pageTitle = (u: string) => pages.find((p) => sameUrl(p.url, u))?.title || decodePath(u);

  return (
    <div className="space-y-5">
      <div className="text-sm text-slate-700 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 leading-relaxed space-y-1.5">
        <div><b>מה מחליטים כאן:</b> מה התפקיד של כל מילה בעמוד השירות. לכל מילה יש באתר עמוד אחד שמתחרה עליה. עמוד שירות חזק הוא עמוד ממוקד, ולכן לא כל מילה שהוא מדורג עליה צריכה להישאר בו.</div>
        <ul className="list-disc pr-5 space-y-0.5">
          <li><b className="text-emerald-800">שייך לעמוד שירות:</b> עמוד השירות מתחרה על המילה. היא תיכנס לכותרת, ל-H1 ולתוכן, וההמלצות יחזקו אותו עליה.</li>
          <li><b className="text-sky-800">אזכור וקישור:</b> עמוד אחר מתחרה על המילה (מאמר, מדריך או עמוד חדש). בעמוד השירות תהיה רק פסקה קצרה שמזכירה את הנושא ומקשרת אליו, בלי המילה בכותרת או ב-H1.</li>
          <li><b className="text-slate-700">לא לשייך:</b> המילה לא מופיעה בעמוד השירות, ותשובץ בהמשך לעמוד אחר לפי כוונת המשתמש.</li>
        </ul>
        <div>המערכת המליצה לכל מילה לפי כוונת המשתמש, גודל קבוצת המילים שלה והמיקום של עמוד השירות, וכתבה למה. <b>ההחלטה שלך.</b> לאיזה עמוד בדיוק תלך מילה שלא נשארת בעמוד השירות נקבע בהמשך, במפת האתר ובהמלצות.
          {" "}<b>מיקום</b> = המיקום הממוצע של עמוד השירות עצמו בגוגל על המילה (1-10 = עמוד ראשון).</div>
      </div>
      <div className="flex items-center gap-2 flex-wrap text-sm">
        <span className="font-semibold text-slate-800">{total} מילים משויכות לעמודי שירות · {totalMentions} מילים באזכור וקישור</span>
        <button className="btn-secondary text-xs py-1 px-2" onClick={acceptAll} disabled={busy}>חזור להמלצות המערכת בכל העמודים</button>
        {saveErr && <span className="text-xs text-rose-700">{saveErr}</span>}
      </div>
      {failedPages.length > 0 && (
        <div className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 flex items-center gap-2 flex-wrap">
          <span>{failedPages.length} עמודי שירות לא נותחו: {failedPages.map((p) => `${decodePath(p.url)} (${(p.error || "").slice(0, 80)})`).join(" · ")}</span>
          <button className="btn-secondary text-xs py-1 px-2 mr-auto" disabled={busy} onClick={() => onRetry()}>נסה שוב</button>
        </div>
      )}

      {pages.filter((p) => !p.error).map((p) => {
        const rows = [...p.items].sort((a, b) => b.impressions - a.impressions);
        const mine = rows.filter((i) => stateOf(i.keyword, p.url) === "assign");
        const linked = rows.filter((i) => stateOf(i.keyword, p.url) === "mention");
        const topics = new Set(linked.map((i) => i.group || i.keyword)).size;
        const listId = `svc-kw-${p.url.length}-${rows.length}-${p.title.length}`;
        return (
          <div key={p.url} className={FRAME}>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="badge bg-amber-100 text-amber-800 inline-flex items-center gap-0.5"><Star size={11} /> עמוד שירות ראשי</span>
              <span className="font-semibold text-slate-900">{p.title}</span>
              <a href={p.url} target="_blank" rel="noreferrer" className="text-sky-700 hover:underline inline-flex items-center gap-0.5 text-sm"><ExternalLink size={11} />{decodePath(p.url)}</a>
              <span className="text-sm text-violet-900 mr-auto"><b>{mine.length}</b> מילים משויכות · {mine.reduce((n, i) => n + i.impressions, 0).toLocaleString("he-IL")} חשיפות{linked.length > 0 && <> · <b>{linked.length}</b> באזכור וקישור</>}</span>
            </div>
            {topics > MAX_MENTION_TOPICS && (
              <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 mt-2">
                בחרת "אזכור וקישור" ל-{topics} נושאים שונים בעמוד הזה. מעמוד שירות כדאי להוציא מעט קישורים (עד {MAX_MENTION_TOPICS} נושאים), רק כאלה שעוזרים לגולש להבין ולסמוך. שקול להעביר חלק ל"לא לשייך".
              </div>
            )}
            {rows.length === 0 ? (
              <p className="text-sm text-slate-500 mt-3">העמוד לא מדורג היום על אף מילה, והמערכת לא מצאה מילים מתאימות. אפשר להוסיף מילים ידנית למטה.</p>
            ) : (
              <div className="overflow-x-auto mt-3">
                <table className="w-full text-xs border border-slate-200 bg-white">
                  <thead><tr className="bg-slate-50 text-right">
                    <th className="px-2 py-1.5 font-medium">מילת מפתח</th>
                    <th className="px-2 py-1.5 font-medium">חשיפות</th>
                    <th className="px-2 py-1.5 font-medium" title="המיקום הממוצע של עמוד השירות עצמו על המילה">מיקום בעמוד השירות</th>
                    <th className="px-2 py-1.5 font-medium">העמוד שמדורג עליה הכי טוב היום</th>
                    <th className="px-2 py-1.5 font-medium">המלצת המערכת ולמה</th>
                    <th className="px-2 py-1.5 font-medium">ההחלטה שלך</th>
                  </tr></thead>
                  <tbody>
                    {rows.map((it) => {
                      const st = stateOf(it.keyword, p.url);
                      const recMode = api.serviceKwMode(it);
                      const elsewhere = st !== "none" ? null
                        : assigned[it.keyword] ? `משויכת כרגע ל: ${pageTitle(assigned[it.keyword])}`
                        : mentions[it.keyword] ? `אזכור וקישור בעמוד: ${pageTitle(mentions[it.keyword])}` : null;
                      const otherBest = it.best_page && !sameUrl(it.best_page, p.url);
                      const btn = (mode: ServiceKwMode, label: string, on: string, off: string, title: string, first = false) => (
                        <button className={`px-2 py-1 ${first ? "" : "border-r border-slate-300"} ${st === mode ? `${on} text-white font-medium` : `bg-white text-slate-600 ${off}`}`} disabled={busy} title={title} onClick={() => setChoice(it.keyword, p.url, mode)}>{label}</button>
                      );
                      return (
                        <tr key={it.keyword} className={`border-t border-slate-100 align-top ${st === "assign" ? "bg-emerald-50/60" : st === "mention" ? "bg-sky-50/70" : ""}`}>
                          <td className="px-2 py-1.5 font-medium">{it.keyword}{it.source === "suggested" && <span className="badge bg-violet-100 text-violet-800 mr-1" title="העמוד עוד לא מדורג עליה. המערכת הציעה אותה כמילת שירות של העמוד">הצעה חדשה</span>}{it.source === "manual" && <span className="badge bg-slate-100 text-slate-600 mr-1">נוספה ידנית</span>}</td>
                          <td className="px-2 py-1.5 tabular-nums">{it.impressions.toLocaleString("he-IL")}</td>
                          <td className={`px-2 py-1.5 tabular-nums ${it.position == null ? "text-slate-400" : it.page_impressions > 0 && it.page_impressions < LOW_SAMPLE ? "text-slate-500" : it.position <= 10 ? "text-emerald-700 font-medium" : it.position <= 20 ? "text-amber-700" : "text-slate-600"}`}>
                            {it.position != null ? it.position.toFixed(1) : "לא מדורג"}
                            {it.position != null && it.page_impressions > 0 && (
                              <div className="text-[11px] font-normal text-slate-500" title="כמה פעמים עמוד השירות עצמו הופיע בגוגל על המילה בתקופה. מיקום שמבוסס על מעט הופעות אינו אמין.">
                                {it.page_impressions.toLocaleString("he-IL")} חשיפות לעמוד{it.page_impressions < LOW_SAMPLE ? " · מדגם קטן, לא אמין" : ""}
                              </div>
                            )}
                          </td>
                          <td className="px-2 py-1.5">
                            {!it.best_page ? <span className="text-slate-400">אף עמוד</span>
                              : otherBest ? <span><PageA url={it.best_page} />{it.best_position != null && <span className="text-slate-500"> · מיקום {it.best_position.toFixed(1)}</span>}</span>
                              : <span className="text-emerald-700">עמוד השירות הזה</span>}
                          </td>
                          <td className="px-2 py-1.5 max-w-md">
                            <span className={`badge ${MODE_UI[recMode].badge}`}>{MODE_UI[recMode].rec}</span>
                            {it.unsure && (
                              <a className="badge bg-amber-100 text-amber-800 mr-1 hover:underline" target="_blank" rel="noreferrer" href={`https://www.google.com/search?hl=he&gl=il&q=${encodeURIComponent(it.keyword)}`}
                                title="המערכת לא רואה את תוצאות גוגל. לחיצה פותחת את החיפוש בגוגל: אם בעמוד הראשון מופיעים בעיקר עמודי שירות של חברות, הכוונה היא שירות; אם בעיקר מדריכים ומאמרים, הכוונה היא מידע.">
                                לא חד-משמעי · בדוק בגוגל
                              </a>
                            )}
                            {it.reason && <div className="text-slate-700 mt-1 leading-relaxed">{it.reason}</div>}
                            {it.group && (
                              <div className="text-[11px] text-slate-500 mt-0.5">
                                קבוצת כוונה: "{it.group}"{it.group_size ? ` · ${it.group_size} מילים` : ""}{it.group_impressions ? ` · ${it.group_impressions.toLocaleString("he-IL")} חשיפות` : ""}
                              </div>
                            )}
                          </td>
                          <td className="px-2 py-1.5 whitespace-nowrap">
                            <div className="inline-flex rounded-lg border border-slate-300 overflow-hidden">
                              {btn("assign", "שייך לעמוד שירות", "bg-emerald-600", "hover:bg-emerald-50", "עמוד השירות יתחרה על המילה: כותרת, H1 ותוכן", true)}
                              {btn("mention", "אזכור וקישור", "bg-sky-600", "hover:bg-sky-50", "עמוד אחר יתחרה על המילה. בעמוד השירות: פסקה קצרה וקישור אליו")}
                              {btn("none", "לא לשייך", "bg-slate-600", "hover:bg-slate-100", "המילה לא תופיע בעמוד השירות ותשובץ לעמוד אחר לפי כוונה")}
                            </div>
                            {st !== recMode && !elsewhere && it.source !== "manual" && <div className="text-[11px] text-amber-700 mt-0.5 whitespace-normal">בחרת אחרת מהמלצת המערכת</div>}
                            {elsewhere && <div className="text-[11px] text-amber-700 mt-0.5 whitespace-normal">{elsewhere}</div>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <div className="flex items-center gap-2 flex-wrap mt-3">
              <span className="text-xs text-slate-600">מילה שחסרה ברשימה ואתה רוצה שהעמוד יתחרה עליה:</span>
              <input className="input text-xs py-1 w-64" list={listId} placeholder="התחל להקליד מילת מפתח…" value={newKw[p.url] || ""}
                onChange={(e) => setNewKw((m) => ({ ...m, [p.url]: e.target.value }))} onKeyDown={(e) => { if (e.key === "Enter" && (newKw[p.url] || "").trim()) addKeyword(p); }} />
              <datalist id={listId}>{allKeywords.filter((k) => !p.items.some((i) => i.keyword === k)).slice(0, 800).map((k) => <option key={k} value={k} />)}</datalist>
              <button className="btn-secondary text-xs py-1 px-2" disabled={busy || !(newKw[p.url] || "").trim()} onClick={() => addKeyword(p)}><Plus size={12} /> שייך לעמוד השירות</button>
            </div>
          </div>
        );
      })}

      <div className="sticky bottom-3 bg-white border-2 border-brand-300 rounded-xl shadow-lg px-4 py-3 flex items-center gap-3 flex-wrap">
        <div className="text-sm text-slate-700">
          {confirmed && !dirty ? "הבחירה הזו כבר אושרה, והמפה וההמלצות נבנו לפיה. שינוי כאן ידרוש בנייה מחדש."
            : `סיימת? המערכת תבנה את מפת האתר ואת כל ההמלצות: ${total} מילים שיתחרו על עמודי השירות, ${totalMentions} מילים שיקבלו בהם אזכור וקישור, וכל ההצעות לשאר העמודים.`}
          {rebuilt && (dirty || !confirmed) && <span className="text-amber-700"> מפת האתר וההמלצות הפתוחות ייבנו מחדש (החלטות שכבר אושרו נשמרות).</span>}
        </div>
        <button className="btn-primary mr-auto" disabled={busy || going || (confirmed && !dirty) || failedPages.length === pages.length}
          onClick={async () => { setGoing(true); try { await onContinue({ pages, assigned, mentions, confirmed_at: value.confirmed_at }); } finally { setGoing(false); } }}>
          {busy || going ? <Loader2 size={16} className="animate-spin" /> : <ArrowLeft size={16} />} המשך להשלמת הסריקה
        </button>
      </div>
    </div>
  );
}

function SiteMapView({ cid, analysis, onSelect, selection, fix, pageKws, kwStats }: { cid: number; analysis: StructureAnalysis | null; onSelect: (s: Selection) => void; selection: Selection; fix: (t: string) => string; pageKws: (url: string) => PageKw[]; kwStats: (k: string) => KwStat }) {
  const [showClusters, setShowClusters] = useState(false);
  const qc = useQueryClient();
  const irr = analysis?.map?.clusters?.find((c) => c.id === "C_IRR");
  const skip = useMutation({
    mutationFn: (kws: string[]) => addSkipKeywords(cid, kws.map((k) => ({ keyword: k, reason: "irrelevant" as const, impressions: kwStats(k).impressions, note: "סומנה בניתוח הכולל כלא רלוונטית לעסק" }))),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["analysis-skip", cid] }),
  });
  if (!analysis?.map) return <p className="text-sm text-slate-400">עדיין לא בוצע ניתוח. לחץ "ניתוח AI כולל" כדי לבנות את מפת האתר.</p>;
  const clusters = analysis.map.clusters || [];
  const byId = new Map(clusters.map((c) => [c.id, c]));
  const kwsOf = (ids: string[]) => ids.flatMap((id) => byId.get(id)?.keywords || []);
  const PageRef = ({ url, title }: { url: string | null; title: string }) => url
    ? <a href={url} target="_blank" rel="noreferrer" className="text-sky-700 hover:underline inline-flex items-center gap-0.5 text-sm"><ExternalLink size={11} />{decodePath(url)}</a>
    : <span className="text-violet-700 inline-flex items-center gap-0.5 text-sm"><FilePlus size={12} /> עמוד חדש: {title || "—"}</span>;
  const ShowBtn = ({ k, kws }: { k: string; kws: string[] }) => kws.length ? (
    <button className="text-xs text-amber-700 hover:underline inline-flex items-center gap-0.5" onClick={() => onSelect(selection?.key === k ? null : { key: k, keywords: kws })}>
      {selection?.key === k ? <EyeOff size={12} /> : <Eye size={12} />} {kws.length} מילים {selection?.key === k ? "(מסומנות בטבלה)" : "· סמן בטבלה"}
    </button>
  ) : null;

  return (
    <div className="space-y-5">
      <div className="text-xs text-slate-500">
        מיפוי מלא: <b>{analysis.map.mapped}</b> מתוך <b>{analysis.map.total}</b> מילות מפתח סווגו ל-{clusters.length} קבוצות כוונה
        {analysis.map.missing > 0 && <span className="text-amber-700"> · {analysis.map.missing} לא סווגו (בקבוצה "לא סווגו")</span>}
        {analysis.map.scan_date ? ` · תוכן הדפים מסריקה מ-${new Date(analysis.map.scan_date).toLocaleDateString("he-IL")}` : " · ללא טקסט דפים (לא בוצעה סריקה)"}
      </div>
      <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 leading-relaxed">
        <b>איך לקרוא את המפה:</b> <b>עמוד אב</b> = העמוד הראשי של נושא (למשל עמוד השירות הכללי). <b>עמוד בן</b> = עמוד משנה שמתחתיו, ממוקד בתת-נושא, שמקשר לעמוד האב.
        {" "}<span className="text-sky-700">נתיב כחול</span> = עמוד שכבר קיים באתר. <span className="text-violet-700">"עמוד חדש"</span> = צריך ליצור את העמוד.
        {" "}<b>קבוצת כוונה</b> = מילים שמי שמחפש אותן מצפה לאותה תשובה, ולכן הן שייכות לאותו עמוד.
        {" "}<b>חשיפות מצטברות</b> = סכום החשיפות של כל המילים בקבוצה/בעמוד בטווח התאריכים (כמה פעמים בסך הכל האתר הופיע בגוגל עליהן).
        {" "}<b>מיקום</b> = המיקום הממוצע בגוגל (1-10 = עמוד ראשון, 11-20 = עמוד שני).
      </div>
      {irr && irr.keywords.length > 0 && (
        <div className="border border-rose-200 bg-rose-50 rounded-lg p-3 text-sm">
          <div className="flex items-center gap-2 flex-wrap">
            <b className="text-rose-800">{irr.keywords.length} מילים לא רלוונטיות לעסק</b>
            <span className="text-xs text-rose-700">ה-AI לא שייך אותן לאף עמוד. כדאי להוציא אותן מהניתוח כדי שלא יבלבלו ולא יעלו קרדיטים.</span>
            <button className="btn-secondary text-xs mr-auto" disabled={skip.isPending || skip.isSuccess} onClick={() => skip.mutate(irr.keywords)}>
              {skip.isPending ? <Loader2 size={12} className="animate-spin" /> : null}{skip.isSuccess ? "הוצאו לטבלת המילים שלא בניתוח ✓" : "הוצא את כולן מהניתוח"}
            </button>
          </div>
          <div className="flex flex-wrap gap-1 mt-2">{irr.keywords.map((k) => <span key={k} className="bg-white border border-rose-100 rounded px-1.5 py-0.5 text-xs">{k} <span className="text-slate-400">{kwStats(k).impressions}</span></span>)}</div>
        </div>
      )}
      {!analysis.hierarchy ? <p className="text-sm text-slate-400">מפת האתר עוד לא נבנתה. לחץ "המשך את הניתוח".</p> : (
        <>
          {analysis.hierarchy.hubs.map((h) => (
            <div key={h.id} className={FRAME}>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="badge bg-brand-100 text-brand-800">עמוד אב</span>
                {h.service && <span className="badge bg-amber-100 text-amber-800 inline-flex items-center gap-0.5"><Star size={11} /> עמוד שירות ראשי</span>}
                <span className="font-semibold text-slate-900">{h.name}</span>
                <PageRef url={h.page_url} title={h.new_title} />
                <Ranking url={h.page_url} pageKws={pageKws} />
                <ShowBtn k={`hub-${h.id}`} kws={[...kwsOf(h.clusters), ...h.children.flatMap((c) => kwsOf(c.clusters))]} />
              </div>
              {h.why && <Md text={fix(h.why)} className="mt-1 text-slate-700" />}
              {h.children.length > 0 && (
                <ul className="mt-3 bg-white border border-violet-100 border-r-4 border-r-brand-300 rounded-lg p-3 space-y-2">
                  {h.children.map((c, i) => (
                    <li key={i}>
                      <div className="flex items-center gap-2 flex-wrap text-sm">
                        <span className="text-slate-400">└</span><span className="font-medium">{c.name}</span>
                        <PageRef url={c.page_url} title={c.new_title} />
                        <Ranking url={c.page_url} pageKws={pageKws} />
                        <ShowBtn k={`child-${h.id}-${i}`} kws={kwsOf(c.clusters)} />
                      </div>
                      {c.why && <div className="pr-4"><Md text={fix(c.why)} className="text-xs text-slate-600" /></div>}
                    </li>
                  ))}
                </ul>
              )}
              {h.alternatives.length > 0 && (
                <div className="mt-3 overflow-x-auto bg-white border border-violet-100 border-r-4 border-r-amber-300 rounded-lg p-3">
                  <div className="text-xs font-semibold text-slate-600 mb-1">חלופות שנשקלו</div>
                  <table className="w-full text-xs border border-slate-200">
                    <thead><tr className="bg-slate-50 text-right"><th className="px-2 py-1 font-medium">חלופה</th><th className="px-2 py-1 font-medium">יתרונות</th><th className="px-2 py-1 font-medium">חסרונות</th></tr></thead>
                    <tbody>{h.alternatives.map((a, i) => (
                      <tr key={i} className={`border-t border-slate-100 align-top ${a.recommended ? "bg-emerald-50" : ""}`}>
                        <td className="px-2 py-1 font-medium">{fix(a.option)}{a.recommended && <span className="badge bg-emerald-100 text-emerald-700 mr-1">מומלץ</span>}</td>
                        <td className="px-2 py-1 text-emerald-800">{fix(a.pros)}</td><td className="px-2 py-1 text-rose-800">{fix(a.cons)}</td>
                      </tr>))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ))}
          {analysis.hierarchy.notes && <div className={FRAME}><div className="text-xs font-semibold text-slate-600 mb-1">הערות על המבנה</div><Md text={fix(analysis.hierarchy.notes)} /></div>}
        </>
      )}
      <button className="text-xs text-slate-500 hover:text-brand-600 inline-flex items-center gap-1" onClick={() => setShowClusters((s) => !s)}>
        {showClusters ? <ChevronUp size={12} /> : <ChevronDown size={12} />} כל קבוצות הכוונה ({clusters.length})
      </button>
      {showClusters && (
        <div className="grid md:grid-cols-2 gap-2">
          {clusters.filter((c) => c.id !== "C_IRR").map((c) => (
            <div key={c.id} className={`border rounded-lg p-2 text-xs ${c.id === "C_OTHER" ? "border-amber-300 bg-amber-50" : "border-slate-200"}`}>
              <div className="flex items-center gap-1.5 flex-wrap"><b className="text-slate-800 text-sm">{c.name}</b>{c.stage && <span className="badge bg-slate-100 text-slate-600">{c.stage}</span>}<ShowBtn k={`cl-${c.id}`} kws={c.keywords} /></div>
              <div className="text-slate-600 mt-0.5">{fix(c.intent)}</div>
              <div className="text-slate-500 mt-0.5">{c.keywords.length} מילים · {c.keywords.reduce((n, k) => n + kwStats(k).impressions, 0).toLocaleString("he-IL")} חשיפות מצטברות</div>
              <div className="flex flex-wrap gap-1 mt-1">{c.keywords.map((k) => { const st = kwStats(k); return <span key={k} className="bg-slate-100 rounded px-1.5 py-0.5" title={st.page ? `מדורג היום: ${decodePath(st.page)}` : "אין עמוד מדורג"}>{k} <span className="text-slate-400">{st.impressions}{st.position != null ? ` · מ' ${st.position.toFixed(0)}` : ""}</span></span>; })}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

type CardProps = {
  /** The decision of an approved recommendation (approved ones stay in the list, coloured green). */
  decisionOf: (key: string) => StructureDecision | undefined;
  onToggle: (r: StructureRec) => void; renderCards: (k: string[]) => ReactNode;
  pageOptions: { url: string; label: string }[];
  onAccept: (r: StructureRec, p: { actions: StructureAction[]; mode: "full" | "partial" | "note"; note: string | null }) => Promise<void>;
  onAsk: (r: StructureRec) => void;
  kwStats: (keyword: string) => KwStat;
  onDetails: (r: StructureRec) => Promise<void>;
  linkApproved: (r: StructureRec, l: RecLink) => boolean;
  onApproveLink: (r: StructureRec, l: RecLink) => Promise<void>;
};

/** Internal links to add (table, approve each one) + better titles/meta + heading outlines, for one recommendation. */
function RecDetailsBlock({ rec, onDetails, linkApproved, onApproveLink }: { rec: StructureRec } & Pick<CardProps, "onDetails" | "linkApproved" | "onApproveLink">) {
  const [open, setOpen] = useState(true);
  const gen = useMutation({ mutationFn: () => onDetails(rec) });
  const appr = useMutation({ mutationFn: (l: RecLink) => onApproveLink(rec, l) });
  const d = rec.details;
  if (!d) return (
    <div className="mt-3 border border-dashed border-sky-400 bg-sky-50 rounded-lg p-3 text-sm flex items-center gap-2 flex-wrap">
      <Link2 size={15} className="text-sky-700" />
      <span className="text-sky-900">קישורים פנימיים, כותרות ותיאורי META ומבנה כותרות לעמודים — עוד לא הוכנו להמלצה הזו.</span>
      <button className="btn-secondary text-xs py-1 px-2" onClick={() => gen.mutate()} disabled={gen.isPending}>
        {gen.isPending ? <><Loader2 size={13} className="animate-spin" /> מכין (כחצי דקה)…</> : "הכן עכשיו"}
      </button>
      {gen.isError && <span className="text-rose-600 text-xs">{(gen.error as Error).message}</span>}
    </div>
  );
  const approvedN = d.links.filter((l) => linkApproved(rec, l)).length;
  return (
    <div className="mt-3 border border-sky-300 rounded-lg overflow-hidden">
      <button className="w-full flex items-center justify-between gap-2 px-3 py-2 bg-sky-100 text-right" onClick={() => setOpen((o) => !o)}>
        <span className="text-sm font-semibold text-sky-900 inline-flex items-center gap-1.5"><Link2 size={15} /> קישורים פנימיים ({d.links.length}{approvedN ? ", " + approvedN + " אושרו" : ""}) · כותרות ותיאורי META ({d.meta.length})</span>
        {open ? <ChevronUp size={16} className="text-sky-500" /> : <ChevronDown size={16} className="text-sky-500" />}
      </button>
      {open && (
        <div className="p-3 space-y-4 bg-white">
          <div className="border border-sky-200 border-r-4 border-r-sky-400 bg-sky-50/60 rounded-lg p-3">
            <div className="text-sm font-semibold text-sky-900">קישורים פנימיים שכדאי להוסיף באתר</div>
            <p className="text-xs text-slate-500 mb-1.5">כל קישור מחזק את עמוד היעד במילה שבעוגן. "אשר קישור פנימי" מעביר אותו מיד להצעות שיפור תוכן; אישור ההמלצה כולה מאשר גם את שאר הקישורים.</p>
            {d.links.length ? (
              <LinksTable links={d.links} action={(l) => linkApproved(rec, l)
                ? <span className="text-xs text-emerald-700 inline-flex items-center gap-1"><CheckCircle2 size={13} /> אושר</span>
                : <button className="btn-secondary text-xs py-1 px-2" onClick={() => appr.mutate(l)} disabled={appr.isPending}>
                    {appr.isPending && appr.variables === l ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />} אשר קישור פנימי
                  </button>} />
            ) : <p className="text-xs text-slate-400">לא נמצאו קישורים שכדאי להוסיף.</p>}
            {appr.isError && <div className="text-xs text-rose-600 mt-1">{(appr.error as Error).message}</div>}
          </div>
          {d.meta.length > 0 && (
            <div className="border border-teal-200 border-r-4 border-r-teal-400 bg-teal-50/60 rounded-lg p-3">
              <div className="text-sm font-semibold text-teal-900 mb-1">כותרת (title) ותיאור META מומלצים — לפי כוונת הגולש, כדי להגדיל הקלקות</div>
              <MetaTable metas={d.meta} />
            </div>
          )}
          {d.outlines.length > 0 && (
            <details className="text-sm border border-amber-200 border-r-4 border-r-amber-400 bg-amber-50/60 rounded-lg p-3">
              <summary className="cursor-pointer font-semibold text-amber-900">מבנה כותרות (H1 / H2 / H3) לעמודי התוכן ({d.outlines.length})</summary>
              {d.outlines.map((o, i) => (
                <div key={i} className="mt-2 border border-amber-100 bg-white rounded p-2">
                  <div className="text-xs text-slate-500">{o.page_label}</div>
                  <div><b>H1:</b> {o.h1}</div>
                  {o.sections.map((s, j) => <div key={j} className="mr-3">H2: {s.h2}{s.h3.length ? <span className="text-slate-500"> — H3: {s.h3.join(" · ")}</span> : null}</div>)}
                  {o.must_include.length > 0 && <div className="text-xs text-slate-600 mt-1">חייב לכלול: {o.must_include.join(" · ")}</div>}
                </div>
              ))}
            </details>
          )}
          <button className="text-xs text-slate-500 hover:underline" onClick={() => gen.mutate()} disabled={gen.isPending}>{gen.isPending ? "מכין מחדש…" : "הכן מחדש"}</button>
        </div>
      )}
    </div>
  );
}

/** Recommendations grouped by the parent page they belong to (in site-map order). */
function RecsByHub({ recs, hubOrder, selection, ...cardProps }: { recs: StructureRec[]; hubOrder: string[]; selection: Selection } & CardProps) {
  const groups = new Map<string, StructureRec[]>();
  const P = { high: 0, medium: 1, low: 2 } as const;
  const impr = (r: StructureRec) => r.keywords.reduce((n, k) => n + cardProps.kwStats(k).impressions, 0);
  const ok = (r: StructureRec) => (cardProps.decisionOf(r.key) ? 1 : 0);
  recs = [...recs].sort((a, b) => ok(a) - ok(b) || (P[a.priority] ?? 1) - (P[b.priority] ?? 1) || impr(b) - impr(a));
  for (const r of recs) { const h = r.hub || REC_TYPE_LABEL[r.type] || "אחר"; if (!groups.has(h)) groups.set(h, []); groups.get(h)!.push(r); }
  const order = [...hubOrder.filter((h) => groups.has(h)), ...[...groups.keys()].filter((h) => !hubOrder.includes(h))];
  return (
    <div className="space-y-8">
      {order.map((h) => (
        <div key={h}>
          <h4 className="text-sm font-semibold text-slate-700 mb-3 flex items-center gap-1.5"><Network size={14} className="text-brand-600" /> {h} ({groups.get(h)!.length})</h4>
          <div className="space-y-5">{groups.get(h)!.map((r) => <RecCard impr={impr(r)} key={r.key} rec={r} selected={selection?.key === r.key} {...cardProps} />)}</div>
        </div>
      ))}
    </div>
  );
}

const PageA = ({ url }: { url: string }) => (
  <a href={url} target="_blank" rel="noreferrer" className="text-sky-700 hover:underline inline-flex items-center gap-0.5 break-all"><ExternalLink size={10} className="shrink-0" />{decodePath(url)}</a>
);
/** Every keyword of the recommendation: its numbers today and exactly what to do with it. */
function ActionList({ actions, keywords, kwStats }: { actions: StructureAction[]; keywords: string[]; kwStats: (k: string) => KwStat }) {
  const byKw = new Map(actions.map((a) => [a.keyword, a]));
  const rows = [...new Set([...actions.map((a) => a.keyword), ...keywords])];
  if (!rows.length) return null;
  const totImpr = rows.reduce((n, k) => n + (kwStats(k).impressions || 0), 0);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs border border-slate-200 bg-white">
        <thead><tr className="bg-slate-50 text-right">
          <th className="px-2 py-1 font-medium">מילת מפתח</th>
          <th className="px-2 py-1 font-medium">חשיפות</th>
          <th className="px-2 py-1 font-medium" title="מיקום ממוצע בגוגל (1 = ראשון)">מיקום</th>
          <th className="px-2 py-1 font-medium">איזה עמוד מדורג עליה היום</th>
          <th className="px-2 py-1 font-medium">מה צריך לעשות</th>
        </tr></thead>
        <tbody>
          {rows.map((k) => {
            const st = kwStats(k); const a = byKw.get(k);
            const same = a?.page_url && st.page && normU(a.page_url) === normU(st.page);
            return (
              <tr key={k} className="border-t border-slate-100 align-top">
                <td className="px-2 py-1 font-medium">{k}</td>
                <td className="px-2 py-1 tabular-nums">{st.impressions.toLocaleString("he-IL")}</td>
                <td className="px-2 py-1 tabular-nums">{st.position != null ? st.position.toFixed(1) : "—"}</td>
                <td className="px-2 py-1">{st.page ? <PageA url={st.page} /> : <span className="text-slate-400">{st.fromFile ? "לא ידוע (מקובץ שהועלה)" : "אף עמוד"}</span>}</td>
                <td className="px-2 py-1">
                  {!a ? <span className="text-slate-400">בלי שינוי</span>
                    : !a.page_url ? <span className="text-violet-700 font-medium inline-flex items-center gap-0.5"><FilePlus size={11} /> ליצור עמוד חדש</span>
                    : same ? <span className="text-emerald-700">לחזק את העמוד הקיים <PageA url={a.page_url} /></span>
                    : <span className="text-amber-800">{st.page ? "להעביר לעמוד " : "לשייך לעמוד "}<PageA url={a.page_url} /></span>}
                </td>
              </tr>
            );
          })}
        </tbody>
        {rows.length > 1 && <tfoot><tr className="border-t border-slate-200 bg-slate-50"><td className="px-2 py-1 font-medium">סה"כ {rows.length} מילים</td><td className="px-2 py-1 tabular-nums font-medium">{totImpr.toLocaleString("he-IL")}</td><td colSpan={3} /></tr></tfoot>}
      </table>
    </div>
  );
}

function RecCard({ rec, selected, onToggle, renderCards, pageOptions, onAccept, onAsk, kwStats, impr, onDetails, linkApproved, onApproveLink, decisionOf }: { rec: StructureRec; selected: boolean; impr: number } & CardProps) {
  const [mode, setMode] = useState<null | "partial" | "note">(null);
  // Closed by default (only the title line); opened by the button, or when the recommendation is picked elsewhere.
  const [open, setOpen] = useState(false);
  useEffect(() => { if (selected) setOpen(true); }, [selected]);
  const decision = decisionOf(rec.key);
  const [note, setNote] = useState("");
  const SKIP = "__skip__", NEW = "__new__";
  const [choice, setChoice] = useState<Record<string, string>>(() => {
    const m: Record<string, string> = {};
    for (const k of rec.keywords) { const a = rec.actions.find((x) => x.keyword === k); m[k] = a ? (a.page_url || NEW) : SKIP; }
    return m;
  });
  const save = useMutation({ mutationFn: (p: { actions: StructureAction[]; mode: "full" | "partial" | "note"; note: string | null }) => onAccept(rec, p) });
  const partialActions = (): StructureAction[] => Object.entries(choice).filter(([, v]) => v !== SKIP)
    .map(([keyword, v]) => ({ keyword, page_url: v === NEW ? null : v, intent: v === NEW ? "new_page" : "strengthen" }));
  const opts = [...new Map([...rec.pages.map((u) => [u, decodePath(u)] as const), ...pageOptions.map((p) => [p.url, p.label] as const)]).entries()];
  const c = SELECTED_COLOR;

  return (
    <div className={decision ? FRAME_OK : FRAME} style={selected ? { borderColor: c.border, borderRightWidth: 7 } : undefined}>
      <div className="flex items-center gap-2 flex-wrap">
        <button className="font-semibold text-slate-900 text-right inline-flex items-center gap-1.5 hover:text-brand-700" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {open ? <ChevronUp size={16} className="shrink-0 text-slate-500" /> : <ChevronDown size={16} className="shrink-0 text-slate-500" />} {rec.title}
        </button>
        {decision && <span className="badge bg-emerald-600 text-white inline-flex items-center gap-1"><CheckCircle2 size={12} /> אושרה ב-{new Date(decision.created_at).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" })}</span>}
        <span className="badge bg-slate-100 text-slate-600">{REC_TYPE_LABEL[rec.type] || rec.type}</span>
        {impr > 0 && <span className="badge bg-sky-50 text-sky-700" title="סכום החשיפות של כל המילים בהמלצה">{impr.toLocaleString("he-IL")} חשיפות בסך הכל</span>}
        <span className={`badge ${rec.priority === "high" ? "bg-rose-50 text-rose-600" : rec.priority === "low" ? "bg-slate-100 text-slate-500" : "bg-amber-50 text-amber-700"}`}>{PRI[rec.priority]}</span>
        <button className="mr-auto text-xs font-medium inline-flex items-center gap-1 text-violet-800 bg-white border border-violet-200 rounded-lg px-2 py-1 hover:bg-violet-100" onClick={() => setOpen((o) => !o)}>
          {open ? <><ChevronUp size={13} /> סגור</> : <><ChevronDown size={13} /> פתח</>}
        </button>
      </div>
      {open && (<>
      <div className={`mt-1.5 text-sm font-semibold inline-flex items-center gap-1 ${rec.type === "new_page" || rec.actions.some((a) => !a.page_url) ? "text-violet-700" : "text-slate-800"}`}>
        מה עושים: {rec.actions.some((a) => !a.page_url) && rec.type !== "new_page" ? `${DO_LABEL[rec.type] || ""} + צריך ליצור עמוד חדש` : (DO_LABEL[rec.type] || rec.type)}
      </div>
      {rec.explanation && <Md text={rec.explanation} className="mt-1" />}
      {rec.new_page_title && <div className="text-sm text-violet-700 mt-1"><b>שם מוצע לעמוד החדש:</b> {rec.new_page_title}</div>}
      <div className="mt-2"><ActionList actions={rec.actions} keywords={rec.keywords} kwStats={kwStats} /></div>
      {rec.considerations?.intent?.trim() && (
        <div className="mt-2 bg-white border border-fuchsia-200 border-r-4 border-r-fuchsia-400 rounded-lg px-3 py-2">
          <div className="text-xs font-semibold text-fuchsia-900 mb-0.5">סיכום כוונת המשתמש</div>
          <p className="text-sm text-slate-700 leading-relaxed">{rec.considerations.intent.trim()}</p>
        </div>
      )}
      <RecDetailsBlock rec={rec} onDetails={onDetails} linkApproved={linkApproved} onApproveLink={onApproveLink} />

      <div className="flex flex-wrap gap-3 mt-3 items-center">
        <button className="text-sm font-medium inline-flex items-center gap-1 text-orange-800 bg-orange-100 border border-orange-200 rounded-lg px-2.5 py-1 hover:bg-orange-200" onClick={() => onToggle(rec)}>
          {selected ? <EyeOff size={14} /> : <Eye size={14} />} {selected ? "סגור" : `שיקולים, מילים ועמודים (${rec.keywords.length})`}
        </button>
        <button className="text-sm inline-flex items-center gap-1 text-brand-700 hover:underline" onClick={() => onAsk(rec)}><MessageCircle size={14} /> שאל על ההמלצה בשיחה</button>
        {decision ? (
          <span className="text-sm text-emerald-800 inline-flex items-center gap-1"><CheckCircle2 size={14} /> ההמלצה אושרה ועברה להצעות שיפור תוכן. ביטול: בלשונית כוונת המשתמש.</span>
        ) : (
        <button className="btn-primary text-sm py-1 px-3" disabled={save.isPending} onClick={() => save.mutate({ actions: rec.actions, mode: "full", note: null })}
          title="שומר את כל ההמלצה (מה עושים, מילים, עמודים, כוונת משתמש, קישורים, כותרות) ומעביר אותה מפורטת להצעות שיפור תוכן">
          {save.isPending ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} {save.isPending ? (rec.details ? "מאשר…" : "מכין פירוט מלא ומאשר…") : "אשר המלצה"}
        </button>
        )}
      </div>
      {save.isError && !selected && <div className="text-sm text-rose-600 mt-1">שגיאה: {(save.error as Error).message}</div>}

      {selected && !decision && (
        <div className="mt-3 space-y-3 border border-orange-200 bg-orange-50 rounded-xl p-3">
          <div className="text-sm font-semibold text-orange-900">שיקולים, מילים ועמודים</div>
          <Considerations c={rec.considerations} />
          {rec.extra_steps && <div className="bg-white border border-slate-200 border-r-4 border-r-slate-400 rounded-lg p-3"><div className="text-sm font-semibold text-slate-800 mb-1">צעדים נוספים</div><Md text={rec.extra_steps} /></div>}
          {rec.intent_analysis && (
            <details className="bg-fuchsia-50 border border-fuchsia-200 border-r-4 border-r-fuchsia-400 rounded-lg p-3">
              <summary className="cursor-pointer text-sm font-semibold text-fuchsia-900">כוונת המשתמש של הקבוצה (מפורט)</summary>
              <div className="mt-2"><Md text={rec.intent_analysis} /></div>
            </details>
          )}
          {rec.keywords.length > 0 && (
            <>
              <p className="text-xs text-amber-800">המילים של ההמלצה מסומנות בצבע הזה גם בטבלה למטה.</p>
              <div className="space-y-3 bg-white border border-yellow-200 border-r-4 border-r-yellow-400 rounded-lg p-3">{renderCards(rec.keywords)}</div>
            </>
          )}

          <div className="flex flex-wrap gap-2">
            <button className="btn-primary text-sm" disabled={save.isPending} onClick={() => save.mutate({ actions: rec.actions, mode: "full", note: null })}>
              {save.isPending && !mode ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} אשר המלצה
            </button>
            <button className={`btn-secondary text-sm ${mode === "partial" ? "ring-2 ring-amber-300" : ""}`} onClick={() => setMode(mode === "partial" ? null : "partial")}><PencilLine size={14} /> קבל חלקית עם שינויים</button>
            <button className={`btn-secondary text-sm ${mode === "note" ? "ring-2 ring-amber-300" : ""}`} onClick={() => setMode(mode === "note" ? null : "note")}><StickyNote size={14} /> קבל עם הערה</button>
          </div>

          {mode === "partial" && (
            <div className="bg-white border border-amber-200 rounded-lg p-3 space-y-2">
              <p className="text-xs text-slate-500">שנה את עמוד היעד של כל מילה, או בחר "בלי שינוי" כדי לא לכלול אותה בהחלטה.</p>
              {rec.keywords.map((k) => (
                <div key={k} className="flex items-center gap-2 flex-wrap text-sm">
                  <span className="font-medium min-w-[140px]">{k}</span>
                  <select className="input py-1 text-xs w-auto max-w-[320px]" value={choice[k]} onChange={(e) => setChoice((m) => ({ ...m, [k]: e.target.value }))}>
                    <option value={SKIP}>בלי שינוי (לא לכלול)</option>
                    <option value={NEW}>➕ עמוד חדש</option>
                    {opts.map(([u, label]) => <option key={u} value={u}>{label}</option>)}
                  </select>
                </div>
              ))}
              <textarea className="input w-full text-sm" rows={2} placeholder="הערה (אופציונלי): מה שינית ולמה" value={note} onChange={(e) => setNote(e.target.value)} />
              <button className="btn-primary text-sm" disabled={save.isPending} onClick={() => save.mutate({ actions: partialActions(), mode: "partial", note: note.trim() || null })}>
                {save.isPending ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} אשר עם השינויים
              </button>
            </div>
          )}
          {mode === "note" && (
            <div className="bg-white border border-amber-200 rounded-lg p-3 space-y-2">
              <textarea className="input w-full text-sm" rows={3} placeholder="ההערה תישמר עם ההחלטה ותיכנס למשימה בתכנית העבודה" value={note} onChange={(e) => setNote(e.target.value)} />
              <button className="btn-primary text-sm" disabled={save.isPending || !note.trim()} onClick={() => save.mutate({ actions: rec.actions, mode: "note", note: note.trim() })}>
                {save.isPending ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} אשר עם ההערה
              </button>
            </div>
          )}
          {save.isError && <div className="text-sm text-rose-600">שגיאה: {(save.error as Error).message}</div>}
        </div>
      )}
      </>)}
    </div>
  );
}

/** Top of the recommendations: what the analysis asks for, at a glance, and how to move it to tasks. */
function RecsSummary({ recs, accepted, kwStats, filter, setFilter, cid }: { recs: StructureRec[]; accepted: number; kwStats: (k: string) => KwStat; filter: string | null; setFilter: (t: string | null) => void; cid: number }) {
  const count = (t: string) => recs.filter((r) => r.type === t || (t === "new_page" && r.type !== "new_page" && r.actions.some((a) => !a.page_url))).length;
  const kws = new Set(recs.flatMap((r) => r.keywords));
  const impr = [...kws].reduce((n, k) => n + kwStats(k).impressions, 0);
  const high = recs.filter((r) => r.priority === "high").length;
  const chips: [string, string, string][] = [
    ["new_page", "עמודים חדשים ליצור", "bg-violet-50 text-violet-800 border-violet-200"],
    ["cannibalization", "עמודים שמתחרים זה בזה", "bg-rose-50 text-rose-800 border-rose-200"],
    ["same_intent", "לרכז מילים בעמוד אחד", "bg-amber-50 text-amber-800 border-amber-200"],
    ["relocate", "להעביר מילים לעמוד אחר", "bg-sky-50 text-sky-800 border-sky-200"],
    ["unassigned", "לשייך מילים לעמוד", "bg-emerald-50 text-emerald-800 border-emerald-200"],
    ["site_strategy", "מבנה וקישורים פנימיים", "bg-slate-50 text-slate-700 border-slate-200"],
  ];
  return (
    <div className="mb-3 space-y-2">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <div className="border border-slate-200 rounded-lg p-2"><div className="text-xs text-slate-500">המלצות פתוחות</div><div className="text-xl font-bold">{recs.length}</div><div className="text-xs text-rose-600">{high} בעדיפות גבוהה</div></div>
        <div className="border border-slate-200 rounded-lg p-2"><div className="text-xs text-slate-500">מילות מפתח בהמלצות</div><div className="text-xl font-bold">{kws.size}</div></div>
        <div className="border border-slate-200 rounded-lg p-2"><div className="text-xs text-slate-500" title="סכום החשיפות של כל המילים שבהמלצות">חשיפות מצטברות בהמלצות</div><div className="text-xl font-bold">{impr.toLocaleString("he-IL")}</div></div>
        <div className="border border-emerald-200 bg-emerald-50 rounded-lg p-2"><div className="text-xs text-emerald-700">אושרו (עברו להצעות שיפור תוכן)</div><div className="text-xl font-bold text-emerald-800">{accepted}</div><Link to={`/clients/${cid}/engine`} className="text-xs text-emerald-700 hover:underline">להצעות שיפור תוכן ←</Link></div>
      </div>
      <div className="flex flex-wrap gap-1.5 items-center">
        <span className="text-xs text-slate-500">סנן לפי מה צריך לעשות:</span>
        <button className={`text-xs px-2 py-1 rounded-full border ${!filter ? "bg-brand-600 text-white border-brand-600" : "border-slate-200"}`} onClick={() => setFilter(null)}>הכל ({recs.length})</button>
        {chips.filter(([t]) => count(t)).map(([t, label, cls]) => (
          <button key={t} className={`text-xs px-2 py-1 rounded-full border ${filter === t ? "ring-2 ring-brand-400 " : ""}${cls}`} onClick={() => setFilter(filter === t ? null : t)}>{label} ({count(t)})</button>
        ))}
      </div>
      <div className="text-xs text-slate-500 bg-slate-50 rounded-lg px-3 py-1.5">
        <b>איך מתקדמים:</b> 1. קוראים את ההמלצה, הקישורים הפנימיים והכותרות · 2. "אשר המלצה" (או חלקית / עם הערה, בתוך "שיקולים, מילים ועמודים") · 3. ההמלצה נשמרת מפורטת בהצעות שיפור תוכן, מחולקת למחלקות · 4. "בנה תכנית מחדש" בתכנית העבודה מכניס אותה למשימות. ההמלצות מסודרות לפי עדיפות ואז לפי כמות החשיפות.
      </div>
    </div>
  );
}

/** "Ranking here today": the keywords Google already shows this page for (impressions, position). */
function Ranking({ url, pageKws }: { url: string | null; pageKws: (u: string) => PageKw[] }) {
  const [open, setOpen] = useState(false);
  if (!url) return null;
  const list = pageKws(url);
  if (!list.length) return <span className="text-xs text-slate-400">אין מילים מדורגות</span>;
  const tot = list.reduce((n, k) => n + k.impressions, 0);
  const top10 = list.filter((k) => k.position <= 10).length;
  return (
    <span className="relative">
      <button className="text-xs text-emerald-700 hover:underline inline-flex items-center gap-0.5" onClick={() => setOpen((o) => !o)}>
        {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />} מדורג היום על {list.length} מילים · {tot.toLocaleString("he-IL")} חשיפות · {top10} בעמוד הראשון
      </button>
      {open && (
        <div className="mt-1 border border-emerald-200 rounded-lg bg-white max-h-64 overflow-auto">
          <table className="text-xs w-full">
            <thead><tr className="bg-emerald-50 text-right"><th className="px-2 py-1 font-medium">מילה</th><th className="px-2 py-1 font-medium">חשיפות</th><th className="px-2 py-1 font-medium">מיקום</th></tr></thead>
            <tbody>{list.map((k) => (
              <tr key={k.term} className="border-t border-slate-100"><td className="px-2 py-0.5">{k.term}</td><td className="px-2 py-0.5 tabular-nums">{k.impressions}</td>
                <td className={`px-2 py-0.5 tabular-nums ${k.position <= 10 ? "text-emerald-700 font-medium" : k.position <= 20 ? "text-amber-700" : "text-slate-400"}`}>{k.position.toFixed(1)}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </span>
  );
}
