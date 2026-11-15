import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Filter, Loader2, Check, X, ChevronDown, ChevronUp, RotateCcw, EyeOff, Info } from "lucide-react";
import * as api from "../api";

type Kw = { term: string; impressions: number };
type Row = Kw & { reason: "low_impr" | "irrelevant"; note?: string };

const LS_KEY = (cid: number) => `kw-classify-min-${cid}`;
const loadMin = (cid: number) => { try { const v = localStorage.getItem(LS_KEY(cid)); return v ? Number(v) : 10; } catch { return 10; } };
const saveMin = (cid: number, n: number) => { try { localStorage.setItem(LS_KEY(cid), String(n)); } catch { /* ignore */ } };

export const useSkipKeywords = (cid: number) =>
  useQuery({ queryKey: ["analysis-skip", cid], queryFn: () => api.listSkipKeywords(cid), enabled: !!cid });

/** One review table (low impressions / irrelevant) with per-row and select-all checkboxes. */
function ReviewTable({ title, hint, rows, checked, setChecked, showReason }: {
  title: string; hint: string; rows: Row[]; checked: Set<string>; setChecked: (f: (s: Set<string>) => Set<string>) => void; showReason?: boolean;
}) {
  const all = rows.length > 0 && rows.every((r) => checked.has(r.term));
  const toggleAll = (v: boolean) => setChecked((s) => { const n = new Set(s); for (const r of rows) { if (v) n.add(r.term); else n.delete(r.term); } return n; });
  const n = rows.filter((r) => checked.has(r.term)).length;
  return (
    <div className="border border-slate-200 rounded-lg overflow-hidden">
      <div className="bg-slate-50 px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
        <div className="font-semibold text-sm text-slate-800">{title} <span className="font-normal text-slate-500">({rows.length} · {n} מסומנות)</span></div>
        <span className="text-xs text-slate-500">{hint}</span>
      </div>
      {rows.length === 0 ? <div className="px-3 py-3 text-sm text-slate-400">אין מילים בקטגוריה הזו.</div> : (
        <div className="max-h-80 overflow-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-white shadow-sm"><tr className="text-right text-xs text-slate-500">
              <th className="py-1.5 px-2 w-8"><input type="checkbox" className="h-4 w-4 accent-rose-600" checked={all} onChange={(e) => toggleAll(e.target.checked)} title="סמן הכל בטבלה" /></th>
              <th className="py-1.5 px-2 font-medium">מילת מפתח</th>
              <th className="py-1.5 px-2 font-medium w-24">חשיפות</th>
              {showReason && <th className="py-1.5 px-2 font-medium">למה לא רלוונטית</th>}
            </tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.term} className={`border-t border-slate-100 ${checked.has(r.term) ? "bg-rose-50/60" : ""}`}>
                  <td className="py-1 px-2"><input type="checkbox" className="h-4 w-4 accent-rose-600" checked={checked.has(r.term)} onChange={(e) => setChecked((s) => { const x = new Set(s); if (e.target.checked) x.add(r.term); else x.delete(r.term); return x; })} /></td>
                  <td className="py-1 px-2">{r.term}</td>
                  <td className="py-1 px-2 tabular-nums">{r.impressions.toLocaleString()}</td>
                  {showReason && <td className="py-1 px-2 text-xs text-slate-500">{r.note || "—"}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * "סיווג המילים" — a step before the full AI analysis: finds keywords with few impressions (by a
 * threshold the user picks) and keywords that are irrelevant to the business (AI), lets the team tick
 * them and keep them OUT of the analysis (saves credits and noise). Keywords stay in the list.
 */
export default function KeywordClassifier({ cid, keywords }: { cid: number; keywords: Kw[] }) {
  const qc = useQueryClient();
  const { data: skip } = useSkipKeywords(cid);
  const skipSet = useMemo(() => new Set((skip || []).map((s) => s.keyword)), [skip]);
  const [minImpr, setMinImpr] = useState(() => loadMin(cid));
  const [useAi, setUseAi] = useState(true);
  const [res, setRes] = useState<{ low: Row[]; irr: Row[] } | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [prog, setProg] = useState<{ done: number; total: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Candidates: every keyword in the tab that is not already kept out of the analysis.
  const candidates = useMemo(() => keywords.filter((k) => !skipSet.has(k.term.trim().toLowerCase())), [keywords, skipSet]);
  const lowPreview = candidates.filter((k) => k.impressions < minImpr).length;
  const aiCount = candidates.length - lowPreview;

  const run = async () => {
    setErr(null); setRes(null); setChecked(new Set());
    saveMin(cid, minImpr);
    const low: Row[] = candidates.filter((k) => k.impressions < minImpr).sort((a, b) => b.impressions - a.impressions).map((k) => ({ ...k, reason: "low_impr" }));
    const rest = candidates.filter((k) => k.impressions >= minImpr).sort((a, b) => b.impressions - a.impressions);
    const irr: Row[] = [];
    if (useAi && rest.length) {
      const chunks: Kw[][] = [];
      for (let i = 0; i < rest.length; i += 300) chunks.push(rest.slice(i, i + 300));
      setProg({ done: 0, total: chunks.length });
      const byTerm = new Map(rest.map((k) => [k.term, k]));
      try {
        for (const [i, ch] of chunks.entries()) {
          const r = await api.classifyKeywords(cid, ch);
          for (const x of r.irrelevant) { const k = byTerm.get(x.term); if (k) irr.push({ ...k, reason: "irrelevant", note: x.reason }); }
          setProg({ done: i + 1, total: chunks.length });
        }
      } catch (e) {
        setErr(`בדיקת הרלוונטיות נעצרה: ${(e as Error).message}. מוצגות התוצאות עד עכשיו.`);
      }
      setProg(null);
    }
    setRes({ low, irr: irr.sort((a, b) => b.impressions - a.impressions) });
  };

  const confirm = useMutation({
    mutationFn: async () => {
      const rows = [...(res?.irr || []), ...(res?.low || [])].filter((r) => checked.has(r.term));
      const uniq = new Map(rows.map((r) => [r.term.toLowerCase(), r]));
      await api.addSkipKeywords(cid, [...uniq.values()].map((r) => ({ keyword: r.term, reason: r.reason, impressions: r.impressions, note: r.note || null })));
      return uniq.size;
    },
    onSuccess: () => { setRes(null); setChecked(new Set()); qc.invalidateQueries({ queryKey: ["analysis-skip", cid] }); },
  });

  const allRows = [...(res?.low || []), ...(res?.irr || [])];
  const allChecked = allRows.length > 0 && allRows.every((r) => checked.has(r.term));

  return (
    <div className="card mb-4 border-r-4 border-r-sky-400">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="font-semibold text-slate-800 flex items-center gap-2"><Filter size={17} className="text-sky-600" /> סיווג המילים לפני הניתוח הכולל</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            מוצא מילים עם מעט חשיפות ומילים שלא רלוונטיות לעסק. מה שתסמן ותאשר לא ייכנס לניתוח ה-AI הכולל, כדי לחסוך קרדיטים ורעש. המילים נשארות ברשימה ואפשר להחזיר אותן לניתוח בכל רגע.
            {(skip?.length || 0) > 0 && <> כרגע <b>{skip!.length}</b> מילים מחוץ לניתוח.</>}
          </p>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-3 flex-wrap text-sm">
        <label className="inline-flex items-center gap-1.5 text-slate-700">
          מינימום חשיפות:
          <input type="number" min={0} className="input py-1 text-sm w-20" value={minImpr} onChange={(e) => setMinImpr(Math.max(0, Number(e.target.value) || 0))} />
        </label>
        <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer" title="בודק עם AI רק את המילים שעברו את מינימום החשיפות">
          <input type="checkbox" className="h-4 w-4 accent-sky-600" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} /> בדוק גם רלוונטיות עם AI
        </label>
        <button className="btn-primary text-sm" disabled={!!prog || !candidates.length} onClick={run}>
          {prog ? <Loader2 size={15} className="animate-spin" /> : <Filter size={15} />} {prog ? `בודק רלוונטיות… ${prog.done}/${prog.total}` : "סיווג המילים"}
        </button>
        <span className="text-xs text-slate-500 inline-flex items-center gap-1"><Info size={12} /> {lowPreview} מילים מתחת ל-{minImpr} חשיפות{useAi ? ` · ${aiCount} ייבדקו לרלוונטיות` : ""}</span>
      </div>
      {err && <div className="mt-2 text-xs text-amber-700">{err}</div>}

      {res && (
        <div className="mt-4 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap text-sm">
            <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-slate-700">
              <input type="checkbox" className="h-4 w-4 accent-rose-600" checked={allChecked} onChange={(e) => setChecked(e.target.checked ? new Set(allRows.map((r) => r.term)) : new Set())} /> סמן את כל המילים ({allRows.length})
            </label>
            <div className="flex items-center gap-2">
              <button className="text-xs text-slate-500 hover:underline inline-flex items-center gap-1" onClick={() => { setRes(null); setChecked(new Set()); }}><X size={12} /> סגור בלי לשמור</button>
              <button className="btn-primary text-sm" disabled={!checked.size || confirm.isPending} onClick={() => confirm.mutate()}>
                {confirm.isPending ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />} אישור: הוצא {checked.size} מילים מהניתוח
              </button>
            </div>
          </div>
          {confirm.isError && <div className="text-xs text-rose-600">{(confirm.error as Error).message}</div>}
          <ReviewTable title="מילים עם מעט חשיפות" hint={`פחות מ-${minImpr} חשיפות`} rows={res.low} checked={checked} setChecked={setChecked} />
          {useAi && <ReviewTable title="מילים לא רלוונטיות" hint="לפי בדיקת AI מול תחום העסק. כדאי לעבור לפני האישור" rows={res.irr} checked={checked} setChecked={setChecked} showReason />}
        </div>
      )}
    </div>
  );
}

/** Bottom of the page: keywords kept out of the full analysis (collapsible), with bulk "return to analysis". */
export function SkippedKeywordsTable({ cid }: { cid: number }) {
  const qc = useQueryClient();
  const { data: skip } = useSkipKeywords(cid);
  const [open, setOpen] = useState(false);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [tab, setTab] = useState<"all" | "low_impr" | "irrelevant">("all");
  const restore = useMutation({
    mutationFn: (ids: number[]) => api.removeSkipKeywords(ids),
    onSuccess: () => { setChecked(new Set()); qc.invalidateQueries({ queryKey: ["analysis-skip", cid] }); },
  });
  if (!skip?.length) return null;
  const rows = skip.filter((s) => tab === "all" || s.reason === tab);
  const all = rows.length > 0 && rows.every((r) => checked.has(r.id));
  const cnt = (r: string) => skip.filter((s) => s.reason === r).length;
  return (
    <div className="card mt-4">
      <button className="w-full flex items-center justify-between gap-2 text-right" onClick={() => setOpen((o) => !o)}>
        <h3 className="font-semibold flex items-center gap-2 text-slate-700"><EyeOff size={17} className="text-sky-600" /> מילים שלא נכנסות לניתוח הכולל <span className="text-xs font-normal text-slate-400">({skip.length} · {cnt("low_impr")} מעט חשיפות · {cnt("irrelevant")} לא רלוונטיות)</span></h3>
        {open ? <ChevronUp size={18} className="text-slate-400" /> : <ChevronDown size={18} className="text-slate-400" />}
      </button>
      {open && (
        <div className="mt-3 space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap text-sm">
            <div className="flex gap-1.5">
              {([["all", "הכל"], ["low_impr", "מעט חשיפות"], ["irrelevant", "לא רלוונטיות"]] as const).map(([k, l]) => (
                <button key={k} className={`text-xs py-1 px-2.5 rounded-full border ${tab === k ? "bg-sky-600 text-white border-sky-600" : "border-slate-200 text-slate-600 hover:bg-slate-50"}`} onClick={() => setTab(k)}>{l}</button>
              ))}
            </div>
            {checked.size > 0 && (
              <button className="btn-secondary text-xs py-1 px-2" disabled={restore.isPending} onClick={() => restore.mutate([...checked])}>
                {restore.isPending ? <Loader2 size={13} className="animate-spin" /> : <RotateCcw size={13} />} החזר {checked.size} מילים לניתוח
              </button>
            )}
          </div>
          {restore.isError && <div className="text-xs text-rose-600">{(restore.error as Error).message}</div>}
          <div className="max-h-96 overflow-auto border border-slate-200 rounded-lg">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-slate-50"><tr className="text-right text-xs text-slate-500">
                <th className="py-1.5 px-2 w-8"><input type="checkbox" className="h-4 w-4 accent-sky-600" checked={all} onChange={(e) => setChecked(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())} title="סמן הכל" /></th>
                <th className="py-1.5 px-2 font-medium">מילת מפתח</th>
                <th className="py-1.5 px-2 font-medium w-24">חשיפות</th>
                <th className="py-1.5 px-2 font-medium">סיבה</th>
                <th className="py-1.5 px-2 font-medium w-24">תאריך</th>
              </tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className={`border-t border-slate-100 ${checked.has(r.id) ? "bg-sky-50" : ""}`}>
                    <td className="py-1 px-2"><input type="checkbox" className="h-4 w-4 accent-sky-600" checked={checked.has(r.id)} onChange={(e) => setChecked((s) => { const n = new Set(s); if (e.target.checked) n.add(r.id); else n.delete(r.id); return n; })} /></td>
                    <td className="py-1 px-2">{r.keyword}</td>
                    <td className="py-1 px-2 tabular-nums">{r.impressions?.toLocaleString() ?? "—"}</td>
                    <td className="py-1 px-2 text-xs text-slate-500">{r.reason === "low_impr" ? "מעט חשיפות" : `לא רלוונטית${r.note ? `: ${r.note}` : ""}`}</td>
                    <td className="py-1 px-2 text-xs text-slate-400">{new Date(r.created_at).toLocaleDateString("he-IL")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
