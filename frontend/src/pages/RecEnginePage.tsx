import { useState } from "react";
import { useParams, Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Wrench, Pencil, CheckCheck, MessageCircle, EyeOff, Newspaper, CheckCircle2, CalendarCheck, Network, Layers } from "lucide-react";
import * as api from "../api";
import type { Recommendation, RecType } from "../api";
import PageHeader from "../components/PageHeader";
import ResetButton from "../components/ResetButton";
import Spinner from "../components/Spinner";
import TaskAssistant, { AssistantFab } from "./TaskAssistant";
import type { AssistantSeed } from "./TaskAssistant";
import { useFocusTarget } from "../components/useFocusTarget";
import WritingGuideView, { LinksTable, MetaTable, PageRef } from "../components/WritingGuideView";
import { useTabLabel } from "../useTabLabel";

/** Departments — every approved recommendation is split into jobs of these kinds. */
export const DEPT: { type: RecType; label: string; badge: string }[] = [
  { type: "new_content", label: "עמודים חדשים לכתיבה", badge: "bg-violet-50 text-violet-700" },
  { type: "improve_page", label: "חיזוק ושכתוב עמודים קיימים", badge: "bg-brand-50 text-brand-700" },
  { type: "title_meta", label: "כותרות ותיאורי META", badge: "bg-blue-50 text-blue-700" },
  { type: "internal_link", label: "קישורים פנימיים", badge: "bg-indigo-50 text-indigo-700" },
  { type: "cannibalization", label: "איחוד עמודים והעברת מילים", badge: "bg-rose-50 text-rose-700" },
  { type: "site_structure", label: "מבנה האתר וניווט", badge: "bg-slate-100 text-slate-700" },
];
const DEPT_BY = Object.fromEntries(DEPT.map((d) => [d.type, d])) as Record<string, (typeof DEPT)[number]>;
const PRI = { high: ["עדיפות גבוהה", "bg-rose-50 text-rose-700"], medium: ["עדיפות בינונית", "bg-amber-50 text-amber-700"], low: ["עדיפות נמוכה", "bg-slate-100 text-slate-500"] } as const;
const WRITES = new Set<RecType>(["new_content", "improve_page"]);
// Only the SEO title + meta description are written to the site from here (never the H1 or the content).
const WP_APPLY = new Set<RecType>(["title_meta"]);
// Longer than this can't be written in one go without being cut off.
export const WORD_OPTIONS = [600, 900, 1200, 1500, 1800];
const STATUS: { key: "pending" | "done" | "ignored" | "all"; label: string }[] = [
  { key: "pending", label: "ממתין לביצוע" }, { key: "done", label: "בוצע" }, { key: "ignored", label: "התעלמתי" }, { key: "all", label: "הכל" },
];
const fmt = (d: string | null | undefined) => (d ? new Date(d).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" }) : "");

function JobCard({ r, cid, label, onAsk }: { r: Recommendation; cid: number; label: (k: string) => string; onAsk: (r: Recommendation) => void }) {
  const qc = useQueryClient();
  // Returned, so a button stays disabled until the fresh data is on screen (no second click on stale data).
  const inv = () => Promise.all(["recs", "tasks", "blog-posts"].map((k) => qc.invalidateQueries({ queryKey: [k, cid] })));
  const [mod, setMod] = useState<string | null>(null);
  const [words, setWords] = useState(r.type === "new_content" ? 1200 : 900);
  const apply = useMutation({ mutationFn: (m?: string) => api.applyRecommendation(r.id, m), onSuccess: () => { setMod(null); return inv(); } });
  const status = useMutation({ mutationFn: (s: "done" | "ignored" | "pending") => api.setRecommendationStatus(r.id, s), onSuccess: inv });
  const blog = useMutation({ mutationFn: () => api.sendRecToBlog(r, words), onSuccess: inv });
  const d = DEPT_BY[r.type];
  const g = r.brief;
  const done = r.status === "done" || r.status === "applied";
  return (
    <div className={`card ${done ? "border-emerald-200 bg-emerald-50/30" : r.status === "ignored" ? "opacity-60" : ""}`} data-focus={String(r.id)}>
      <div className="flex items-center gap-2 flex-wrap mb-1.5">
        {d && <span className={`badge ${d.badge}`}>{d.label}</span>}
        <span className={`badge ${PRI[r.potential]?.[1] || ""}`}>{PRI[r.potential]?.[0]}</span>
        {r.approved_at && <span className="badge bg-emerald-50 text-emerald-700 inline-flex items-center gap-1"><CalendarCheck size={11} /> אושר ב-{fmt(r.approved_at)}</span>}
        {done && <span className="badge bg-emerald-100 text-emerald-800 inline-flex items-center gap-1"><CheckCircle2 size={11} /> בוצע{r.applied_at ? ` ${fmt(r.applied_at)}` : ""}</span>}
        {r.blog_post_id && !done && <Link to={`/clients/${cid}/blog`} className="badge bg-violet-50 text-violet-700 hover:underline inline-flex items-center gap-1"><Newspaper size={11} /> נשלח ל{label("blog")}</Link>}
      </div>
      <div className="font-semibold text-slate-900">{r.title}</div>
      <div className="text-xs text-slate-500 mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">
        {g?.rec_title && <span>מתוך ההמלצה: <Link to={`/clients/${cid}/structure`} className="text-brand-600 hover:underline inline-flex items-center gap-0.5"><Network size={11} /> {g.rec_title}</Link> ({label("structure")})</span>}
        {r.page && <PageRef url={r.page} label={r.page} />}
      </div>

      {r.type === "internal_link" && g?.link ? (
        <div className="mt-2"><LinksTable links={[g.link]} /></div>
      ) : r.type === "title_meta" && g?.meta ? (
        <div className="mt-2"><MetaTable metas={[g.meta]} /></div>
      ) : (
        r.action && <div className="mt-2 text-sm text-slate-700 whitespace-pre-wrap"><span className="font-medium">מה עושים: </span>{r.action}</div>
      )}
      {r.keywords?.length > 0 && r.type !== "internal_link" && (
        <div className="flex flex-wrap gap-1 mt-2">{(g?.keywords?.length ? g.keywords : r.keywords.map((t) => ({ term: t, impressions: 0, position: null }))).slice(0, 20).map((k) => (
          <span key={k.term} className="text-xs bg-slate-50 border border-slate-200 rounded-full px-2 py-0.5">{k.term}{k.impressions ? ` · ${k.impressions.toLocaleString("he-IL")}` : ""}{k.position ? ` · מ' ${k.position}` : ""}</span>
        ))}</div>
      )}
      {g && (WRITES.has(r.type) || r.type === "cannibalization" || r.type === "site_structure") && (
        <div className="mt-3"><WritingGuideView g={g} title={WRITES.has(r.type) ? "מדריך כתיבה מלא" : "כל הפרטים"} defaultOpen={false} /></div>
      )}
      {r.applied_note && <div className={`mt-2 text-xs whitespace-pre-wrap ${done ? "text-emerald-700" : "text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1.5"}`}>{r.applied_note}</div>}

      {r.status === "pending" && (
        <div className="flex items-center gap-2 flex-wrap mt-3">
          {WRITES.has(r.type) && !r.blog_post_id && (
            <span className="inline-flex items-center gap-1">
              <button className="btn-primary text-sm py-1.5" onClick={() => blog.mutate()} disabled={blog.isPending} title={`יוצר הצעת מאמר ב${label("blog")} עם כל מדריך הכתיבה`}>
                {blog.isPending ? <Loader2 size={15} className="animate-spin" /> : <Newspaper size={15} />} שלח לבלוג האוטומטי
              </button>
              <select className="input py-1 text-xs w-auto" value={words} onChange={(e) => setWords(Number(e.target.value))} title="כמות מילים למאמר">
                {WORD_OPTIONS.map((w) => <option key={w} value={w}>{w} מילים</option>)}
              </select>
            </span>
          )}
          {WP_APPLY.has(r.type) && r.page && (
            <button className={`${WRITES.has(r.type) ? "btn-secondary" : "btn-primary"} text-sm py-1.5`} onClick={() => apply.mutate(undefined)} disabled={apply.isPending} title="מעדכן באתר רק את כותרת ה-SEO ואת תיאור המטא. כותרת העמוד (H1) והתוכן לא משתנים">
              {apply.isPending ? <Loader2 size={15} className="animate-spin" /> : <Wrench size={15} />} עדכן באתר (כותרת SEO ותיאור)
            </button>
          )}
          <button className="btn-secondary text-sm py-1.5" disabled={status.isPending} onClick={() => status.mutate("done")} title="סמן כבוצע (עשית את זה ידנית)"><CheckCheck size={15} /> בוצע</button>
          <button className="btn-secondary text-sm py-1.5" onClick={() => onAsk(r)}><MessageCircle size={15} /> שאל</button>
          <button className="text-sm py-1.5 px-3 rounded-lg text-slate-500 hover:bg-slate-100 inline-flex items-center gap-1" onClick={() => status.mutate("ignored")}><EyeOff size={15} /> התעלם</button>
        </div>
      )}
      {r.status !== "pending" && <button className="mt-2 text-xs text-brand-600 hover:underline" onClick={() => status.mutate("pending")}>החזר לממתין</button>}
      {mod != null && (
        <div className="mt-2 flex flex-col gap-2">
          <textarea className="input text-sm" rows={2} autoFocus placeholder="הערה לביצוע (למשל: שמור על הטון, תוסיף CTA)" value={mod} onChange={(e) => setMod(e.target.value)} />
          <button className="btn-primary text-sm py-1.5 self-start" onClick={() => apply.mutate(mod || undefined)} disabled={apply.isPending || !mod.trim()}>{apply.isPending ? <Loader2 size={15} className="animate-spin" /> : <Wrench size={15} />} בצע עם ההערה</button>
        </div>
      )}
      {(apply.isError || blog.isError || status.isError) && <div className="text-sm text-rose-600 mt-2">{((apply.error || blog.error || status.error) as any)?.message}</div>}
    </div>
  );
}

export default function RecEnginePage() {
  const { clientId } = useParams();
  const cid = Number(clientId);
  const label = useTabLabel(cid);
  const [st, setSt] = useState<"pending" | "done" | "ignored" | "all">("pending");
  const [dept, setDept] = useState<RecType | "all">("all");
  const [byRec, setByRec] = useState(false);
  const { data: client } = useQuery({ queryKey: ["client", cid], queryFn: () => api.getClient(cid), enabled: !!cid });
  const { data: recs, isLoading } = useQuery({ queryKey: ["recs", cid], queryFn: () => api.listRecommendations(cid), enabled: !!cid });

  const [chatOpen, setChatOpen] = useState(false);
  const [chatSeed, setChatSeed] = useState<AssistantSeed | null>(null);
  const onAsk = (r: Recommendation) => {
    setChatSeed({ title: r.title, nonce: Date.now(), context: `משימה מהמלצה שאושרה: "${r.title}" | מחלקה: ${DEPT_BY[r.type]?.label || r.type} | עמוד: ${r.page || "—"} | מה עושים: ${r.action || "—"} | ההמלצה המקורית: ${r.brief?.rec_title || "—"} | למה: ${r.brief?.why || r.opportunity || "—"}` });
    setChatOpen(true);
  };

  // Only jobs that came from recommendations approved in the structure tab.
  const all = (recs || []).filter((r) => r.rec_key).sort((a, b) => (b.score || 0) - (a.score || 0));
  const isDone = (r: Recommendation) => r.status === "done" || r.status === "applied";
  const byStatus = all.filter((r) => st === "all" || (st === "done" ? isDone(r) : r.status === st));
  const visible = dept === "all" ? byStatus : byStatus.filter((r) => r.type === dept);
  useFocusTarget(!isLoading && all.length > 0, () => { setSt("all"); setDept("all"); setByRec(false); });

  const groups = [...visible.reduce((m, r) => { const k = r.brief?.rec_title || r.rec_key || ""; (m.get(k) || m.set(k, []).get(k)!).push(r); return m; }, new Map<string, Recommendation[]>()).entries()];

  return (
    <div>
      <PageHeader
        title={label("engine")}
        subtitle={`${client ? `${client.name} · ` : ""}רק המלצות שאושרו בלשונית "${label("structure")}", מפורטות ומחולקות למחלקות`}
        actions={<><ResetButton cid={cid} scope="tasks" /><button className={`btn-secondary ${byRec ? "bg-brand-50 text-brand-700 border-brand-200" : ""}`} onClick={() => setByRec((g) => !g)}><Layers size={18} /> {byRec ? "תצוגה לפי מחלקה" : "קבץ לפי המלצה"}</button></>}
      />
      {isLoading ? <Spinner /> : all.length === 0 ? (
        <div className="card text-center py-12 text-slate-500">
          <CheckCircle2 size={40} className="mx-auto mb-3 text-slate-300" />
          <p className="text-slate-700 font-medium mb-1">אין עדיין המלצות שאושרו</p>
          <p className="text-sm">אשר המלצות בלשונית <Link to={`/clients/${cid}/structure`} className="text-brand-600 underline">{label("structure")}</Link> ("אשר המלצה" או "אשר קישור פנימי") — הן יופיעו כאן מפורטות, מחולקות למחלקות, ומשם ל{label("tasks")}.</p>
        </div>
      ) : (
        <div className="flex gap-6 items-start">
          <div className="w-52 shrink-0 sticky top-6 flex flex-col gap-1">
            <div className="text-xs text-slate-400 px-3 mb-1">מצב</div>
            {STATUS.map((s) => {
              const n = all.filter((r) => s.key === "all" || (s.key === "done" ? isDone(r) : r.status === s.key)).length;
              return <button key={s.key} onClick={() => setSt(s.key)} className={`flex items-center justify-between px-3 py-1.5 rounded-lg text-sm font-medium ${st === s.key ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-100"}`}><span>{s.label}</span><span className={`text-xs rounded-full px-1.5 ${st === s.key ? "bg-white/25" : "bg-slate-100 text-slate-500"}`}>{n}</span></button>;
            })}
            <div className="text-xs text-slate-400 px-3 mt-4 mb-1">מחלקה</div>
            <button onClick={() => setDept("all")} className={`flex items-center justify-between px-3 py-1.5 rounded-lg text-sm ${dept === "all" ? "bg-slate-200 text-slate-800" : "text-slate-600 hover:bg-slate-100"}`}><span>כל המחלקות</span><span className="text-xs bg-slate-100 text-slate-500 rounded-full px-1.5">{byStatus.length}</span></button>
            {DEPT.map((d) => {
              const n = byStatus.filter((r) => r.type === d.type).length;
              return <button key={d.type} onClick={() => setDept(d.type)} className={`flex items-center justify-between px-3 py-1.5 rounded-lg text-sm text-right ${dept === d.type ? "bg-slate-200 text-slate-800" : "text-slate-600 hover:bg-slate-100"} ${n ? "" : "opacity-50"}`}><span>{d.label}</span><span className="text-xs bg-slate-100 text-slate-500 rounded-full px-1.5">{n}</span></button>;
            })}
            <div className="mt-4 px-3 text-xs text-slate-500">ההתקדמות מתעדכנת גם ב<Link to={`/clients/${cid}/tasks`} className="text-brand-600 underline">{label("tasks")}</Link> וב<Link to={`/clients/${cid}/blog`} className="text-brand-600 underline">{label("blog")}</Link>.</div>
          </div>
          <div className="flex-1 min-w-0 space-y-3">
            {visible.length === 0 ? <div className="card text-center py-10 text-slate-400 text-sm">אין משימות בסינון הזה.</div>
              : byRec ? groups.map(([title, rs]) => (
                <div key={title} className="space-y-2">
                  <h3 className="font-semibold text-slate-800 flex items-center gap-2 mt-2"><Network size={16} className="text-brand-600" /> {title} <span className="text-xs font-normal text-slate-500">({rs.length} משימות{rs[0]?.approved_at ? ` · אושר ב-${fmt(rs[0].approved_at)}` : ""})</span></h3>
                  {rs.map((r) => <JobCard key={r.id} r={r} cid={cid} label={label} onAsk={onAsk} />)}
                </div>
              ))
              : visible.map((r) => <JobCard key={r.id} r={r} cid={cid} label={label} onAsk={onAsk} />)}
          </div>
        </div>
      )}
      <AssistantFab onClick={() => { setChatSeed(null); setChatOpen(true); }} />
      <TaskAssistant cid={cid} open={chatOpen} onClose={() => setChatOpen(false)} seed={chatSeed} />
    </div>
  );
}
