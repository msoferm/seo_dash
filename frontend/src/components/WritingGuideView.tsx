import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, ExternalLink, BookOpen } from "lucide-react";
import type { WritingGuide, RecLink, RecMeta } from "../api";
import { Md } from "./RichText";

const decode = (u: string | null | undefined) => { if (!u) return ""; try { return decodeURIComponent(u.replace(/^https?:\/\/[^/]+/, "")) || u; } catch { return u; } };
export const KIND_LABEL: Record<WritingGuide["kind"], string> = {
  new_page: "עמוד חדש לכתיבה", rewrite: "שכתוב / חיזוק עמוד קיים", link: "קישור פנימי", meta: "כותרת ותיאור META", merge: "איחוד / העברת מילים", structure: "מבנה וניווט",
};

function Section({ title, children, open: initial = true }: { title: string; children: ReactNode; open?: boolean }) {
  const [open, setOpen] = useState(initial);
  return (
    <div className="border-t border-slate-100 pt-2">
      <button className="w-full flex items-center justify-between text-sm font-semibold text-slate-800" onClick={() => setOpen((o) => !o)}>
        <span>{title}</span>{open ? <ChevronUp size={14} className="text-slate-400" /> : <ChevronDown size={14} className="text-slate-400" />}
      </button>
      {open && <div className="mt-1.5">{children}</div>}
    </div>
  );
}

export function PageRef({ url, label }: { url: string | null; label: string }) {
  if (!url) return <span className="text-violet-700">{label}</span>;
  return <a href={url} target="_blank" rel="noreferrer" className="text-sky-700 hover:underline inline-flex items-center gap-0.5 break-all"><ExternalLink size={11} className="shrink-0" /> {decode(url)}</a>;
}

/** One internal link in plain words: the sentence to link, with the anchor highlighted. */
export function LinkText({ l }: { l: RecLink }) {
  const t = l.existing_text || l.new_text;
  const i = t ? t.indexOf(l.anchor) : -1;
  return (
    <div className="text-sm">
      <div className="text-xs text-slate-500">{l.existing_text ? "משפט שכבר קיים בעמוד — להפוך את המילים המודגשות לקישור:" : "משפט להוספה לעמוד (עם הקישור):"}</div>
      {t ? (i >= 0
        ? <span>{t.slice(0, i)}<b className="text-brand-700 underline">{l.anchor}</b>{t.slice(i + l.anchor.length)}</span>
        : <span>{t} <span className="text-xs text-slate-500">(עוגן: <b className="text-brand-700">{l.anchor}</b>)</span></span>)
        : <span>עוגן: <b className="text-brand-700">{l.anchor}</b></span>}
    </div>
  );
}

export function LinksTable({ links, action }: { links: RecLink[]; action?: (l: RecLink) => ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm border-collapse">
        <thead>
          <tr className="text-xs text-slate-500 bg-slate-50">
            <th className="text-right p-1.5 font-medium">סיבת הקישור</th>
            <th className="text-right p-1.5 font-medium">URL יוצא (מאיפה)</th>
            <th className="text-right p-1.5 font-medium">URL יעד (לאן)</th>
            <th className="text-right p-1.5 font-medium">טקסט הקישור</th>
            {action && <th className="p-1.5"></th>}
          </tr>
        </thead>
        <tbody>
          {links.map((l, i) => (
            <tr key={i} className="border-t border-slate-100 align-top">
              <td className="p-1.5 text-slate-700 min-w-[160px]">{l.reason}</td>
              <td className="p-1.5 min-w-[140px]"><PageRef url={l.from_url} label={l.from_label} /></td>
              <td className="p-1.5 min-w-[140px]"><PageRef url={l.to_url} label={l.to_label} /></td>
              <td className="p-1.5 min-w-[220px]"><LinkText l={l} /></td>
              {action && <td className="p-1.5 whitespace-nowrap">{action(l)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MetaTable({ metas }: { metas: RecMeta[] }) {
  return (
    <div className="space-y-2">
      {metas.map((m, i) => (
        <div key={i} className="border border-slate-200 rounded-lg p-2 text-sm">
          <div className="mb-1"><PageRef url={m.page_url} label={m.page_label} /></div>
          <div className="grid md:grid-cols-2 gap-2">
            <div><div className="text-xs text-slate-500">כותרת (title)</div>
              {m.current_title && <div className="text-slate-400 line-through">{m.current_title}</div>}
              <div className="font-medium text-slate-900">{m.new_title || "בלי שינוי"} {m.new_title && <span className="text-xs text-slate-400">({m.new_title.length} תווים)</span>}</div></div>
            <div><div className="text-xs text-slate-500">תיאור מטא</div>
              {m.current_meta && <div className="text-slate-400 line-through">{m.current_meta}</div>}
              <div className="text-slate-900">{m.new_meta || "בלי שינוי"} {m.new_meta && <span className="text-xs text-slate-400">({m.new_meta.length} תווים)</span>}</div></div>
          </div>
          {m.why && <div className="text-xs text-slate-600 mt-1">למה: {m.why}</div>}
        </div>
      ))}
    </div>
  );
}

/** The full guide for one approved job — what the writer (person or AI) must follow. */
export default function WritingGuideView({ g, title = "מדריך כתיבה למאמר", defaultOpen = true }: { g: WritingGuide; title?: string; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const o = g.outline;
  return (
    <div className="border border-indigo-200 bg-indigo-50/40 rounded-lg p-3">
      <button className="w-full flex items-center justify-between gap-2" onClick={() => setOpen((x) => !x)}>
        <span className="font-semibold text-indigo-900 inline-flex items-center gap-1.5"><BookOpen size={16} /> {title} <span className="text-xs font-normal text-indigo-700">({KIND_LABEL[g.kind]})</span></span>
        <span className="text-xs text-indigo-700 inline-flex items-center gap-1">{open ? "סגור" : "פתח"} {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2 bg-white rounded-lg p-3 border border-indigo-100">
          <div className="text-xs text-slate-500">
            מתוך ההמלצה שאושרה{g.approved_at ? ` ב-${new Date(g.approved_at).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" })}` : ""}: <b className="text-slate-700">{g.rec_title}</b>
            {g.target_url ? <> · עמוד: <PageRef url={g.target_url} label={g.page_label} /></> : g.page_label ? <> · {g.page_label}</> : null}
          </div>
          {(g.summary || g.why) && (
            <Section title="מה עושים ולמה">
              {g.why && <div className="bg-emerald-50 border border-emerald-200 rounded p-2 text-sm text-emerald-900 mb-1.5"><b>בשורה התחתונה:</b> {g.why}</div>}
              {g.summary && <Md text={g.summary} />}
            </Section>
          )}
          {g.intent && <Section title="מה המחפשים רוצים (כוונת המשתמש)"><Md text={g.intent} /></Section>}
          {g.keywords.length > 0 && (
            <Section title={`מילות מפתח לשלב (${g.keywords.length})`}>
              <div className="flex flex-wrap gap-1.5">
                {g.keywords.map((k, i) => (
                  <span key={k.term} className={`text-xs rounded-full px-2 py-0.5 border ${i === 0 ? "bg-brand-50 border-brand-200 text-brand-800 font-semibold" : "bg-slate-50 border-slate-200 text-slate-700"}`}>
                    {i === 0 ? "ראשית: " : ""}{k.term} · {k.impressions.toLocaleString("he-IL")} חשיפות{k.position ? ` · מיקום ${k.position}` : ""}
                  </span>
                ))}
              </div>
            </Section>
          )}
          {o && (
            <Section title="מבנה הכותרות (H1 / H2 / H3)">
              <div className="text-sm space-y-1">
                {o.h1 && <div><span className="badge bg-indigo-100 text-indigo-800 ml-1">H1</span><b>{o.h1}</b></div>}
                {o.sections.map((s, i) => (
                  <div key={i} className="mr-3">
                    <div><span className="badge bg-slate-100 text-slate-700 ml-1">H2</span>{s.h2}</div>
                    {s.h3.map((h, j) => <div key={j} className="mr-5 text-slate-600"><span className="badge bg-slate-50 text-slate-500 ml-1">H3</span>{h}</div>)}
                  </div>
                ))}
              </div>
              {o.must_include.length > 0 && (
                <div className="mt-2 text-sm"><div className="text-xs font-semibold text-slate-600">העמוד חייב לכלול:</div>
                  <ul className="list-disc mr-5">{o.must_include.map((m, i) => <li key={i}>{m}</li>)}</ul></div>
              )}
            </Section>
          )}
          {g.meta && <Section title="כותרת ותיאור META"><MetaTable metas={[g.meta]} /></Section>}
          {g.links_out.length > 0 && <Section title={`קישורים פנימיים לשים בעמוד הזה (${g.links_out.length})`}><LinksTable links={g.links_out} /></Section>}
          {g.links_in.length > 0 && <Section title={`קישורים מעמודים אחרים אל העמוד הזה (${g.links_in.length})`} open={false}><LinksTable links={g.links_in} /></Section>}
          {g.link && g.kind === "link" && <Section title="הקישור"><LinksTable links={[g.link]} /></Section>}
          {g.extra_steps && <Section title="צעדים נוספים"><Md text={g.extra_steps} /></Section>}
          {g.facts.length > 0 && <Section title="מה הנתונים מראים" open={false}><ol className="list-decimal mr-5 text-sm space-y-0.5">{g.facts.map((f, i) => <li key={i}><Md text={f} /></li>)}</ol></Section>}
          {g.intent_detail && <Section title="כוונת המשתמש של הקבוצה (מפורט)" open={false}><Md text={g.intent_detail} /></Section>}
          {g.risks && <Section title="סיכונים ואיך להימנע מהם" open={false}><Md text={g.risks} /></Section>}
          {g.note && <Section title="הערת הצוות באישור"><div className="text-sm">{g.note}</div></Section>}
        </div>
      )}
    </div>
  );
}
