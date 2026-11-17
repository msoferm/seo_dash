import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles, Loader2, Check, PencilLine, StickyNote, Eye, EyeOff, ExternalLink, CheckCircle2, Bot, Network, ListChecks, MessageCircle, FilePlus, ChevronDown, ChevronUp, PlayCircle, Link2, Star, X, Plus } from "lucide-react";
import * as api from "../api";
import type { StructureAction, StructureDecision, StructureRec, StructureAnalysis, RecLink } from "../api";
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
type Tab = "map" | "recs" | "chat";

/** Add a unit's recommendations to the list without repeating work: a keyword belongs to one recommendation
 *  only (the first that claimed it), and a keyword-less structure recommendation about the same pages isn't repeated. */
function mergeRecs(prev: StructureRec[], add: StructureRec[]): StructureRec[] {
  const out = [...prev];
  const owned = new Set(prev.flatMap((r) => r.keywords));
  const sig = (r: StructureRec) => [...new Set(r.pages.map(normU))].sort().join("|");
  for (const r of add) {
    const kws = r.keywords.filter((k) => !owned.has(k));
    if (r.keywords.length && !kws.length) continue;
    if (!r.keywords.length && out.some((x) => !x.keywords.length && x.type === r.type && sig(x) && sig(x) === sig(r))) continue;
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
  const refresh = () => qc.invalidateQueries({ queryKey: ["structure-analysis", cid] });

  const acceptedKeys = new Set(decisions.map((d) => d.rec_key));
  const { data: engineRecs } = useQuery({ queryKey: ["recs", cid], queryFn: () => api.listRecommendations(cid), enabled: !!cid });
  const approvedLinks = new Set((engineRecs || []).filter((r) => r.type === "internal_link" && r.brief?.link).map((r) => `${r.rec_key}#${api.linkKey(r.brief!.link!)}`));
  const genDetails = async (r: StructureRec) => { const d = await api.structureRecDetails(cid, from, to, r); await refresh(); return d; };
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
  const activeTab: Tab = tab ?? (recs.length ? "recs" : analysis?.hierarchy ? "map" : "chat");

  // Run `fn` over items, 3 at a time.
  const pool = async <T,>(items: T[], fn: (t: T) => Promise<void>) => {
    let i = 0;
    await Promise.all([0, 1, 2].map(async () => { while (i < items.length) await fn(items[i++]); }));
  };

  const fillIntents = async (list: StructureRec[]) => {
    const todo = list.filter((r) => !r.intent_analysis && r.keywords.length > 0);
    if (!todo.length) return list;
    const out = new Map<string, string>(); let done = 0;
    const label = "שלב 4 מתוך 4: כותב כוונת משתמש מפורטת לכל המלצה";
    setProg({ label, done: 0, total: todo.length });
    await pool(todo, async (r) => {
      try { out.set(r.key, (await api.structureRecIntent(cid, r, kwLines(r.keywords))).intent_analysis); } catch { /* can be completed later */ }
      setProg({ label, done: ++done, total: todo.length });
    });
    const merged = list.map((r) => (out.has(r.key) ? { ...r, intent_analysis: out.get(r.key) } : r));
    await api.saveStructureRecs(cid, merged);
    return merged;
  };

  /** The staged pipeline. `resume` continues from what is already saved. */
  const runAll = async (resume: boolean) => {
    setErr(null); setTab("map");
    try {
      const a: StructureAnalysis | null = resume ? analysis ?? null : null;
      if (!a?.map) { setProg({ label: "שלב 1 מתוך 4: ממפה את כל מילות המפתח לקבוצות כוונה (כדקה)" }); await api.runStructureStage(cid, from, to, "map"); await refresh(); }
      if (!a?.map || !a?.hierarchy) { setProg({ label: "שלב 2 מתוך 4: בונה מפת אתר היררכית: עמודי אב ועמודי בן (כדקה)" }); await api.runStructureStage(cid, from, to, "hierarchy"); await refresh(); }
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
      const label = "שלב 3 מתוך 4: המלצות לכל עמוד אב (עמוד אב גדול מנותח בכמה חלקים)";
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
      await fillIntents(recs);
      setTab("recs");
    } catch (e) {
      setErr(`${(e as Error).message}. אפשר ללחוץ "המשך את הניתוח" כדי להמשיך מאיפה שעצר.`);
    } finally { setProg(null); refresh(); }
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
          {incomplete && !prog && <button className="btn-secondary text-sm" onClick={() => runAll(true)}><PlayCircle size={15} /> המשך את הניתוח</button>}
          <button className="btn-primary text-sm" disabled={!!prog} onClick={() => { if (!analysis || confirm("להריץ ניתוח כולל חדש? ההמלצות הפתוחות הנוכחיות יוחלפו (החלטות שאושרו נשמרות).")) runAll(false); }}>
            {prog ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />} {analysis?.map ? "נתח מחדש" : "ניתוח AI כולל"}
          </button>
        </div>
      </div>
      {open && (
        <>
          <div className="mt-1"><SiteScanNote cid={cid} /></div>
          <ServicePagesBox cid={cid} pageOptions={pageOptions} analysed={!!analysis?.hierarchy} />
          {prog && (
            <div className="mt-3 text-sm text-slate-600 bg-brand-50 border border-brand-100 rounded-lg px-3 py-2 flex items-center gap-2 flex-wrap">
              <Loader2 size={14} className="animate-spin shrink-0" /> {prog.label}{prog.total ? ` · ${prog.done}/${prog.total}` : ""}
              <span className="text-xs text-slate-400 mr-auto">יש להשאיר את הדף פתוח עד הסיום</span>
            </div>
          )}
          {err && <div className="mt-3 text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{err}</div>}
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
            <TabBtn k="map" icon={<Network size={15} />} label={`מפת האתר${hubsCount ? ` (${hubsCount} עמודי אב)` : ""}`} />
            <TabBtn k="recs" icon={<ListChecks size={15} />} label={`המלצות (${recs.length})`} />
            <TabBtn k="chat" icon={<MessageCircle size={15} />} label="שיחה" />
          </div>

          <div className="mt-3">
            {activeTab === "map" && <SiteMapView cid={cid} analysis={analysis ?? null} onSelect={onSelect} selection={selection} fix={fix} pageKws={pageKws} kwStats={kwStats} />}
            {activeTab === "recs" && (
              recs.length === 0 ? (
                <p className="text-sm text-slate-400">{analysis?.map ? "אין המלצות פתוחות." : 'עדיין לא בוצע ניתוח. לחץ "ניתוח AI כולל".'}</p>
              ) : (
                <>
                <RecsSummary recs={recs} accepted={decisions.length} kwStats={kwStats} filter={typeFilter} setFilter={setTypeFilter} cid={cid} />
                <RecsByHub recs={typeFilter ? recs.filter((r) => r.type === typeFilter || (typeFilter === "new_page" && r.actions.some((a) => !a.page_url))) : recs} hubOrder={(analysis?.hierarchy?.hubs || []).map((h) => h.name)} selection={selection}
                  onToggle={(r) => onSelect(selection?.key === r.key ? null : { key: r.key, keywords: r.keywords })}
                  renderCards={renderCards} pageOptions={pageOptions} onAsk={askAbout} kwStats={kwStats} {...detailProps}
                  onAccept={async (r, p) => {
                    // The approval keeps everything: links, titles/meta and heading outlines are prepared first if missing.
                    let full = r;
                    if (!r.details) { try { full = { ...r, details: await genDetails(r) }; } catch (e) { throw new Error(`לא הצלחתי להכין קישורים פנימיים וכותרות להמלצה (${(e as Error).message}). נסה שוב.`); } }
                    await api.acceptStructureDecision(cid, full, { ...p, color: nextColor, kwStat: (k) => { const s = kwStats(k); return { impressions: s.impressions, position: s.position ?? null }; } });
                    ["structure-decisions", "kw-targets", "recs", "tasks"].forEach((k) => qc.invalidateQueries({ queryKey: [k, cid] }));
                    onSelect(null);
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
    </div>
  );
}

/** Stage 1+2 output: the hierarchical site map (parent → children) and every intent cluster. */
/** The business's main service pages: found by their URL, corrected by the team. The analysis makes each one a
 *  parent page and aims the recommendations at strengthening it. */
function ServicePagesBox({ cid, pageOptions, analysed }: { cid: number; pageOptions: { url: string; label: string }[]; analysed: boolean }) {
  const qc = useQueryClient();
  const { data: client } = useQuery({ queryKey: ["client", cid], queryFn: () => api.getClient(cid), enabled: !!cid });
  const [adding, setAdding] = useState(false);
  const [changed, setChanged] = useState(false);
  const set = useMutation({
    mutationFn: (v: { url: string; on: boolean }) => api.setServicePage(client!, v.url, v.on),
    onSuccess: () => { setChanged(true); setAdding(false); return qc.invalidateQueries({ queryKey: ["client", cid] }); },
  });
  if (!client) return null;
  const urls = [...new Map([...pageOptions.map((p) => p.url), ...(client.key_pages?.include || [])].map((u) => [normU(u), u])).values()];
  const list = urls.map((u) => ({ url: u, kind: api.servicePageKind(u, client.key_pages) })).filter((p) => p.kind);
  const rest = pageOptions.filter((p) => !api.servicePageKind(p.url, client.key_pages));
  return (
    <div className="mt-2 border border-amber-200 bg-amber-50/60 rounded-lg px-3 py-2 text-sm">
      <div className="flex items-center gap-2 flex-wrap">
        <b className="text-amber-900 inline-flex items-center gap-1"><Star size={14} /> עמודי השירות הראשיים של העסק ({list.length})</b>
        <span className="text-xs text-slate-600">הניתוח הופך כל אחד מהם לעמוד אב ומכוון את ההמלצות לחזק אותו. זוהו אוטומטית לפי הכתובת, ואפשר לתקן.</span>
      </div>
      <div className="flex flex-wrap gap-1.5 mt-2 items-center">
        {list.length === 0 && <span className="text-xs text-rose-700">לא זוהו עמודי שירות. הוסף אותם ידנית כדי שהניתוח ייתן להם עדיפות.</span>}
        {list.map((p) => (
          <span key={p.url} className="bg-white border border-amber-200 rounded-full pr-2.5 pl-1 py-0.5 text-xs inline-flex items-center gap-1">
            <a href={p.url} target="_blank" rel="noreferrer" className="text-sky-700 hover:underline">{decodePath(p.url)}</a>
            {p.kind === "manual" && <span className="text-slate-400">(נוסף ידנית)</span>}
            <button className="text-slate-400 hover:text-rose-600" title="לא עמוד שירות" disabled={set.isPending} onClick={() => set.mutate({ url: p.url, on: false })}><X size={12} /></button>
          </span>
        ))}
        {adding ? (
          <select className="input text-xs py-1 max-w-xs" defaultValue="" onChange={(e) => e.target.value && set.mutate({ url: e.target.value, on: true })}>
            <option value="">בחר עמוד…</option>
            {rest.map((p) => <option key={p.url} value={p.url}>{p.label}</option>)}
          </select>
        ) : (
          <button className="text-xs text-amber-800 hover:underline inline-flex items-center gap-0.5" onClick={() => setAdding(true)}><Plus size={12} /> הוסף עמוד שירות</button>
        )}
      </div>
      {set.isError && <div className="text-xs text-rose-700 mt-1">{(set.error as Error).message}</div>}
      {changed && analysed && <div className="text-xs text-amber-800 mt-1.5">הרשימה השתנתה. לחץ "נתח מחדש" כדי שמפת האתר וההמלצות יתעדכנו בהתאם.</div>}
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
    <div className="space-y-3">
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
            <div key={h.id} className="border border-slate-200 rounded-lg p-3">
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
                <ul className="mt-2 border-r-2 border-brand-100 pr-3 space-y-1.5">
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
                <div className="mt-2 overflow-x-auto">
                  <div className="text-xs font-semibold text-slate-600 mb-0.5">חלופות שנשקלו</div>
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
          {analysis.hierarchy.notes && <div className="bg-slate-50 rounded-lg p-3"><div className="text-xs font-semibold text-slate-600 mb-1">הערות על המבנה</div><Md text={fix(analysis.hierarchy.notes)} /></div>}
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
    <div className="mt-2 border border-dashed border-indigo-300 bg-indigo-50/40 rounded-lg p-2 text-sm flex items-center gap-2 flex-wrap">
      <Link2 size={15} className="text-indigo-600" />
      <span className="text-indigo-900">קישורים פנימיים, כותרות ותיאורי META ומבנה כותרות לעמודים — עוד לא הוכנו להמלצה הזו.</span>
      <button className="btn-secondary text-xs py-1 px-2" onClick={() => gen.mutate()} disabled={gen.isPending}>
        {gen.isPending ? <><Loader2 size={13} className="animate-spin" /> מכין (כחצי דקה)…</> : "הכן עכשיו"}
      </button>
      {gen.isError && <span className="text-rose-600 text-xs">{(gen.error as Error).message}</span>}
    </div>
  );
  const approvedN = d.links.filter((l) => linkApproved(rec, l)).length;
  return (
    <div className="mt-2 border border-indigo-200 rounded-lg overflow-hidden">
      <button className="w-full flex items-center justify-between gap-2 px-3 py-2 bg-indigo-50 text-right" onClick={() => setOpen((o) => !o)}>
        <span className="text-sm font-semibold text-indigo-900 inline-flex items-center gap-1.5"><Link2 size={15} /> קישורים פנימיים ({d.links.length}{approvedN ? ", " + approvedN + " אושרו" : ""}) · כותרות ותיאורי META ({d.meta.length})</span>
        {open ? <ChevronUp size={16} className="text-indigo-400" /> : <ChevronDown size={16} className="text-indigo-400" />}
      </button>
      {open && (
        <div className="p-3 space-y-4 bg-white">
          <div>
            <div className="text-sm font-semibold text-slate-800">קישורים פנימיים שכדאי להוסיף באתר</div>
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
            <div>
              <div className="text-sm font-semibold text-slate-800 mb-1">כותרת (title) ותיאור META מומלצים — לפי כוונת הגולש, כדי להגדיל הקלקות</div>
              <MetaTable metas={d.meta} />
            </div>
          )}
          {d.outlines.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer font-semibold text-slate-800">מבנה כותרות (H1 / H2 / H3) לעמודי התוכן ({d.outlines.length})</summary>
              {d.outlines.map((o, i) => (
                <div key={i} className="mt-2 border border-slate-100 rounded p-2">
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
  recs = [...recs].sort((a, b) => (P[a.priority] ?? 1) - (P[b.priority] ?? 1) || impr(b) - impr(a));
  for (const r of recs) { const h = r.hub || REC_TYPE_LABEL[r.type] || "אחר"; if (!groups.has(h)) groups.set(h, []); groups.get(h)!.push(r); }
  const order = [...hubOrder.filter((h) => groups.has(h)), ...[...groups.keys()].filter((h) => !hubOrder.includes(h))];
  return (
    <div className="space-y-4">
      {order.map((h) => (
        <div key={h}>
          <h4 className="text-sm font-semibold text-slate-700 mb-2 flex items-center gap-1.5"><Network size={14} className="text-brand-600" /> {h} ({groups.get(h)!.length})</h4>
          <div className="space-y-2">{groups.get(h)!.map((r) => <RecCard impr={impr(r)} key={r.key} rec={r} selected={selection?.key === r.key} {...cardProps} />)}</div>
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
      <table className="w-full text-xs border border-slate-200">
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

function RecCard({ rec, selected, onToggle, renderCards, pageOptions, onAccept, onAsk, kwStats, impr, onDetails, linkApproved, onApproveLink }: { rec: StructureRec; selected: boolean; impr: number } & CardProps) {
  const [mode, setMode] = useState<null | "partial" | "note">(null);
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
    <div className="rounded-lg border p-3" style={selected ? { background: c.bg, borderColor: c.border, borderRightWidth: 5 } : { borderColor: "#e2e8f0" }}>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-semibold text-slate-900">{rec.title}</span>
        <span className="badge bg-slate-100 text-slate-600">{REC_TYPE_LABEL[rec.type] || rec.type}</span>
        {impr > 0 && <span className="badge bg-sky-50 text-sky-700" title="סכום החשיפות של כל המילים בהמלצה">{impr.toLocaleString("he-IL")} חשיפות בסך הכל</span>}
        <span className={`badge ${rec.priority === "high" ? "bg-rose-50 text-rose-600" : rec.priority === "low" ? "bg-slate-100 text-slate-500" : "bg-amber-50 text-amber-700"}`}>{PRI[rec.priority]}</span>
      </div>
      <div className={`mt-1.5 text-sm font-semibold inline-flex items-center gap-1 ${rec.type === "new_page" || rec.actions.some((a) => !a.page_url) ? "text-violet-700" : "text-slate-800"}`}>
        מה עושים: {rec.actions.some((a) => !a.page_url) && rec.type !== "new_page" ? `${DO_LABEL[rec.type] || ""} + צריך ליצור עמוד חדש` : (DO_LABEL[rec.type] || rec.type)}
      </div>
      {rec.explanation && <Md text={rec.explanation} className="mt-1" />}
      {rec.new_page_title && <div className="text-sm text-violet-700 mt-1"><b>שם מוצע לעמוד החדש:</b> {rec.new_page_title}</div>}
      <div className="mt-2"><ActionList actions={rec.actions} keywords={rec.keywords} kwStats={kwStats} /></div>
      <RecDetailsBlock rec={rec} onDetails={onDetails} linkApproved={linkApproved} onApproveLink={onApproveLink} />

      <div className="flex flex-wrap gap-3 mt-2">
        <button className="text-sm font-medium inline-flex items-center gap-1 text-amber-700 hover:underline" onClick={() => onToggle(rec)}>
          {selected ? <EyeOff size={14} /> : <Eye size={14} />} {selected ? "סגור" : `שיקולים, מילים ועמודים (${rec.keywords.length})`}
        </button>
        <button className="text-sm inline-flex items-center gap-1 text-brand-700 hover:underline" onClick={() => onAsk(rec)}><MessageCircle size={14} /> שאל על ההמלצה בשיחה</button>
        <button className="btn-primary text-sm py-1 px-3" disabled={save.isPending} onClick={() => save.mutate({ actions: rec.actions, mode: "full", note: null })}
          title="שומר את כל ההמלצה (מה עושים, מילים, עמודים, כוונת משתמש, קישורים, כותרות) ומעביר אותה מפורטת להצעות שיפור תוכן">
          {save.isPending ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} {save.isPending ? (rec.details ? "מאשר…" : "מכין פירוט מלא ומאשר…") : "אשר המלצה"}
        </button>
      </div>
      {save.isError && !selected && <div className="text-sm text-rose-600 mt-1">שגיאה: {(save.error as Error).message}</div>}

      {selected && (
        <div className="mt-3 space-y-3">
          <Considerations c={rec.considerations} />
          {rec.extra_steps && <div className="bg-white border border-slate-200 rounded-lg p-3"><div className="text-sm font-semibold text-slate-800 mb-1">צעדים נוספים</div><Md text={rec.extra_steps} /></div>}
          {rec.intent_analysis && (
            <details className="bg-white border border-slate-200 rounded-lg p-3">
              <summary className="cursor-pointer text-sm font-semibold text-brand-700">כוונת המשתמש של הקבוצה (מפורט)</summary>
              <div className="mt-2"><Md text={rec.intent_analysis} /></div>
            </details>
          )}
          {rec.keywords.length > 0 && (
            <>
              <p className="text-xs text-amber-800">המילים של ההמלצה מסומנות בצבע הזה גם בטבלה למטה.</p>
              <div className="space-y-3 bg-white/70 rounded-lg p-2">{renderCards(rec.keywords)}</div>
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
