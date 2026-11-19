import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  MessagesSquare, Loader2, ExternalLink, Trash2, Plus, Pencil, Save, X, Settings2, ChevronDown, FolderPlus,
  Search, Radar, CalendarClock, Square, Play, AlertTriangle, ScanSearch,
} from "lucide-react";
import * as api from "../api";
import type { ForumFolder, ForumSub, ForumScanRun, GlobalForumLead, ProspectStatus } from "../api";
import PageHeader from "../components/PageHeader";
import Spinner from "../components/Spinner";
import { LeadCard } from "./ForumOutreachTab";

/**
 * "איתור קישורים גלובאלי" › פורומים ותגובות › סרוק פורומים.
 * One shared bank of forums (folders → sub-forums). A manual scan reads the active sub-forums once and finds,
 * for ALL clients, threads their existing content can help answer. The team posts the replies by hand;
 * "בוצע" logs the link in "קישורים גלובאלי" (and so in the client's monthly report).
 */

type StatusFilter = "all" | "new" | "done" | "rejected";
const STATUS_FILTERS: { key: StatusFilter; label: string }[] = [
  { key: "all", label: "הכל" }, { key: "new", label: "חדשים" }, { key: "done", label: "בוצע" }, { key: "rejected", label: "נדחה" },
];
/** "חדשים" = everything not yet closed. */
const bucket = (s: ProspectStatus): Exclude<StatusFilter, "all"> => (s === "done" ? "done" : s === "rejected" ? "rejected" : "new");
const STALE_MS = 4 * 60000;
/** Fewer discussions than this in the last scan = "הודעות מעטות" (0 = "אין הודעות"). */
const FEW_THREADS = 10;
const fmtDate = (d: string) => new Date(d).toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, ".");
const errMsg = (e: unknown) => (e as any)?.message || "שגיאה";
const validUrl = (u: string) => /^https?:\/\/\S+\.\S+/i.test(u.trim());
/** A lead's folder group: the live folder, or the saved name of a folder that was deleted. */
const groupKey = (folderId: number | null, folderName: string | null) => (folderId != null ? `f${folderId}` : `x${folderName || ""}`);

function Toggle({ on, onClick, title, disabled }: { on: boolean; onClick: () => void; title: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} title={title} disabled={disabled} onClick={(e) => { e.stopPropagation(); onClick(); }}
      className={`w-9 h-5 rounded-full shrink-0 relative transition-colors disabled:opacity-50 ${on ? "bg-brand-600" : "bg-slate-300"}`}>
      <span className={`absolute top-0.5 w-4 h-4 bg-white rounded-full transition-all ${on ? "right-0.5" : "right-4"}`} />
    </button>
  );
}

function EditRow({ name, url, onSave, onCancel, busy }: { name: string; url: string; onSave: (n: string, u: string) => void; onCancel: () => void; busy: boolean }) {
  const [n, setN] = useState(name);
  const [u, setU] = useState(url);
  const ok = n.trim().length > 0 && validUrl(u);
  return (
    <div className="flex flex-wrap gap-2 items-center w-full" onClick={(e) => e.stopPropagation()}>
      <input className="input w-52" placeholder="שם" value={n} onChange={(e) => setN(e.target.value)} />
      <input className="input flex-1 min-w-[220px]" dir="ltr" placeholder="https://..." value={u} onChange={(e) => setU(e.target.value)} />
      <button className="btn-primary text-sm py-1.5" disabled={!ok || busy} onClick={() => onSave(n.trim(), u.trim())}><Save size={15} /> שמור</button>
      <button className="btn-secondary text-sm py-1.5" onClick={onCancel}><X size={15} /> ביטול</button>
    </div>
  );
}

/* ---------------- One folder (a main forum): a single row when closed ---------------- */
function FolderCard({ folder, subs, total, fresh, scanning, onChanged }: {
  folder: ForumFolder; subs: ForumSub[]; total: number; fresh: number; scanning: boolean; onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);          // always closed when the screen is entered
  const [editFolder, setEditFolder] = useState(false);
  const [editSub, setEditSub] = useState<number | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [err, setErr] = useState("");
  const opts = { onSuccess: () => { setErr(""); onChanged(); }, onError: (e: unknown) => setErr(errMsg(e)) };

  const saveFolder = useMutation({ mutationFn: (b: Partial<ForumFolder>) => api.updateForumFolder(folder.id, b), ...opts, onSuccess: () => { setEditFolder(false); setErr(""); onChanged(); } });
  const delFolder = useMutation({ mutationFn: () => api.deleteForumFolder(folder.id), ...opts });
  const saveSub = useMutation({ mutationFn: ({ id, b }: { id: number; b: Partial<ForumSub> }) => api.updateForumSub(id, b), ...opts, onSuccess: () => { setEditSub(null); setErr(""); onChanged(); } });
  const delSub = useMutation({ mutationFn: (id: number) => api.deleteForumSub(id), ...opts });
  const addSub = useMutation({ mutationFn: () => api.createForumSub(folder.id, newName.trim(), newUrl.trim()), ...opts, onSuccess: () => { setNewName(""); setNewUrl(""); setAddOpen(false); setErr(""); onChanged(); } });

  const activeSubs = subs.filter((s) => s.active).length;

  return (
    <div className={`rounded-xl border mb-3 ${folder.active ? "bg-brand-50/70 border-brand-200" : "bg-slate-50 border-slate-200"}`}>
      <div className="flex items-center gap-3 px-4 py-3 cursor-pointer" onClick={() => !editFolder && setOpen((o) => !o)}>
        {editFolder ? (
          <EditRow name={folder.name} url={folder.url} busy={saveFolder.isPending} onCancel={() => setEditFolder(false)}
            onSave={(name, url) => saveFolder.mutate({ name, url })} />
        ) : (
          <>
            <Toggle on={folder.active} disabled={saveFolder.isPending} title={folder.active ? "פעיל לסריקה — לחץ כדי להוציא את כל התיקייה מהסריקה" : "כבוי — התיקייה לא תיסרק"}
              onClick={() => saveFolder.mutate({ active: !folder.active })} />
            <div className="flex-1 min-w-0">
              <div className="font-semibold text-slate-800 truncate">{folder.name}</div>
              <div className="text-xs text-slate-500">
                {folder.active ? "פעיל לסריקה" : "כבוי לסריקה"} · {subs.length ? `${activeSubs} מתוך ${subs.length} תתי-פורומים פעילים` : "עדיין לא התגלו תתי-פורומים"}
              </div>
            </div>
            {scanning ? (
              <span className="text-sm text-brand-700 flex items-center gap-1.5 shrink-0"><Loader2 size={15} className="animate-spin" /> בסריקה…</span>
            ) : (
              <span className="font-bold text-slate-800 shrink-0">
                נמצאו {total} הזדמנויות{fresh > 0 && fresh !== total ? <span className="font-normal text-slate-500 text-sm"> ({fresh} חדשות)</span> : null}
              </span>
            )}
            <button className="text-slate-400 hover:text-brand-600 p-1 shrink-0" title="ערוך שם וכתובת" onClick={(e) => { e.stopPropagation(); setEditFolder(true); }}><Pencil size={15} /></button>
            <button className="text-slate-400 hover:text-rose-600 p-1 shrink-0" title="מחק תיקייה" disabled={delFolder.isPending}
              onClick={(e) => {
                e.stopPropagation();
                if (confirm(`למחוק את התיקייה "${folder.name}" ואת ${subs.length} תתי-הפורומים שבה?\n\nהיא תוסר מהסריקות הבאות. ההזדמנויות שכבר נמצאו בה יישארו אצל הלקוחות עם הסטטוס שלהן, והקישורים שכבר נרשמו ב"קישורים גלובאלי" ובדוחות לא ישתנו.`)) delFolder.mutate();
              }}><Trash2 size={15} /></button>
            <ChevronDown size={20} className={`text-slate-600 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
          </>
        )}
      </div>
      {err && <div className="px-4 pb-2 text-sm text-rose-600">{err}</div>}

      {open && (
        <div className="px-4 pb-4 border-t border-brand-100/80 pt-3">
          <a href={folder.url} target="_blank" rel="noreferrer" dir="ltr" className="text-xs text-brand-600 hover:underline inline-flex items-center gap-1 break-all mb-2"><ExternalLink size={12} /> {folder.url}</a>
          {subs.length === 0 ? (
            <p className="text-sm text-slate-500 mb-2">אין עדיין תתי-פורומים. בחר את התיקייה למעלה ולחץ "סרוק תתי פורומים", או הוסף ידנית.</p>
          ) : (
            <ul className="grid grid-cols-1 lg:grid-cols-2 gap-x-6">
              {subs.map((s) => (
                <li key={s.id} className="py-1.5 border-b border-brand-100/60">
                  {editSub === s.id ? (
                    <EditRow name={s.name} url={s.url} busy={saveSub.isPending} onCancel={() => setEditSub(null)} onSave={(name, url) => saveSub.mutate({ id: s.id, b: { name, url } })} />
                  ) : (
                    <div className="flex items-center gap-2">
                      <Toggle on={s.active} disabled={saveSub.isPending}
                        title={!folder.active ? "התיקייה כבויה — תת-הפורום לא ייסרק עד שתדליק אותה (הבחירה שלו נשמרת)" : s.active ? "ייכלל בסריקה" : "לא ייכלל בסריקה"}
                        onClick={() => saveSub.mutate({ id: s.id, b: { active: !s.active } })} />
                      <div className={`flex-1 min-w-0 ${folder.active ? "" : "opacity-60"}`}>
                        <div className="flex items-center gap-1.5 min-w-0">
                          <a href={s.url} target="_blank" rel="noreferrer" className="text-sm text-slate-800 hover:text-brand-600 hover:underline truncate">{s.name}</a>
                          {/* After a scan: a sub-forum where nothing (or almost nothing) was found to read */}
                          {s.last_scanned_at && s.last_scan_threads != null && s.last_scan_threads < FEW_THREADS && (
                            <span className={`badge shrink-0 ${s.last_scan_threads === 0 ? "bg-rose-100 text-rose-700" : "bg-amber-100 text-amber-800"}`}
                              title={s.last_scan_threads === 0 ? "בסריקה האחרונה לא נמצאו בו דיונים" : `בסריקה האחרונה נמצאו בו רק ${s.last_scan_threads} דיונים`}>
                              {s.last_scan_threads === 0 ? "אין הודעות" : "הודעות מעטות"}
                            </span>
                          )}
                        </div>
                        {s.last_scan_note && <div className={`text-[11px] truncate ${(s.last_scan_found || 0) > 0 ? "text-emerald-700" : "text-slate-400"}`} title={s.last_scan_note}>{s.last_scanned_at ? `${fmtDate(s.last_scanned_at)} · ` : ""}{s.last_scan_note}</div>}
                      </div>
                      <button className="text-slate-400 hover:text-brand-600 p-1 shrink-0" title="ערוך שם וכתובת" onClick={() => setEditSub(s.id)}><Pencil size={13} /></button>
                      <button className="text-slate-400 hover:text-rose-600 p-1 shrink-0" title="מחק תת-פורום" disabled={delSub.isPending}
                        onClick={() => { if (confirm(`למחוק את תת-הפורום "${s.name}"?\n\nהוא יוסר מהסריקות הבאות. ההזדמנויות שכבר נמצאו בו יישארו.`)) delSub.mutate(s.id); }}><Trash2 size={13} /></button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {addOpen ? (
            <div className="flex flex-wrap gap-2 items-center mt-3">
              <input className="input w-52" placeholder="שם תת-הפורום" value={newName} onChange={(e) => setNewName(e.target.value)} />
              <input className="input flex-1 min-w-[220px]" dir="ltr" placeholder="https://..." value={newUrl} onChange={(e) => setNewUrl(e.target.value)} />
              <button className="btn-primary text-sm py-1.5" disabled={!newName.trim() || !validUrl(newUrl) || addSub.isPending} onClick={() => addSub.mutate()}><Plus size={15} /> הוסף</button>
              <button className="btn-secondary text-sm py-1.5" onClick={() => setAddOpen(false)}>ביטול</button>
            </div>
          ) : (
            <button className="mt-3 text-sm text-brand-600 hover:underline inline-flex items-center gap-1" onClick={() => setAddOpen(true)}><Plus size={14} /> הוסף תת-פורום ידנית</button>
          )}
        </div>
      )}
    </div>
  );
}

/* ---------------- Scan settings: the team's explanations and examples ---------------- */
type NoteMode = "text" | "link" | "qa";
const NOTE_MODES: { k: NoteMode; label: string; hint: string }[] = [
  { k: "text", label: "טקסט חופשי", hint: "כותבים עיקרון, הסבר או דוגמה במילים שלך." },
  { k: "link", label: "קישור להודעה שכתבתי", hint: "מדביקים קישור להודעה שלך בפורום. המערכת קוראת אותה ואת השאלה שענית עליה, ומנסחת מזה תובנה לסורק." },
  { k: "qa", label: "שאלה ותשובה", hint: "מדביקים את שאלת הגולש ואת התשובה שלך, והמערכת מנסחת מזה תובנה לסורק. מתאים גם לפורום שחוסם קריאה אוטומטית." },
];

function ScanSettings() {
  const qc = useQueryClient();
  const [mode, setMode] = useState<NoteMode>("text");
  const [text, setText] = useState("");
  const [url, setUrl] = useState("");
  const [username, setUsername] = useState(() => { try { return localStorage.getItem("forum-username") || ""; } catch { return ""; } });
  const [question, setQuestion] = useState("");
  const [reply, setReply] = useState("");
  // The link to the client's site that was placed in the forum reply.
  const [link, setLink] = useState("");
  // What the system understood from the example — editable, and saved only when the team says so.
  const [insight, setInsight] = useState<{ text: string; question: string; reply: string; source: string } | null>(null);
  const { data: notes, isLoading } = useQuery({ queryKey: ["forum-scan-notes"], queryFn: api.listForumScanNotes });
  const inv = () => qc.invalidateQueries({ queryKey: ["forum-scan-notes"] });
  const add = useMutation({ mutationFn: (body: string) => api.addForumScanNote(body.trim()), onSuccess: () => { setText(""); setInsight(null); setUrl(""); setQuestion(""); setReply(""); setLink(""); return inv(); } });
  const del = useMutation({ mutationFn: (id: number) => api.deleteForumScanNote(id), onSuccess: inv });
  const learn = useMutation({
    mutationFn: () => api.learnForumExample({ ...(mode === "link" ? { url: url.trim(), username: username.trim() } : { question: question.trim(), reply: reply.trim() }), link: link.trim() || undefined }),
    onSuccess: (r) => {
      if (mode === "link") { try { localStorage.setItem("forum-username", username.trim()); } catch { /* remembering the name is only a convenience */ } }
      setInsight({ text: r.insight, question: r.question, reply: r.reply, source: r.source });
    },
  });
  const pick = (m: NoteMode) => { setMode(m); setInsight(null); learn.reset(); add.reset(); };
  const canScan = mode === "link" ? !!url.trim() && !!username.trim() : !!question.trim() && !!reply.trim();
  const insightBody = () => (insight ? `${insight.text.trim()}${link.trim() ? `\n\nהקישור ששולב בתשובה: ${link.trim()}` : ""}${insight.source ? `\n${link.trim() ? "" : "\n"}מקור הדוגמה: ${insight.source}` : ""}` : "");
  const textBody = () => `${text.trim()}${link.trim() ? `\n\nהקישור ששולב בתשובה: ${link.trim()}` : ""}`;

  return (
    <div className="mt-4 border-t border-slate-200 pt-4">
      <h4 className="font-semibold text-sm text-slate-800 mb-1 flex items-center gap-2"><Settings2 size={16} /> הסברים, עקרונות ודוגמאות לסורק</h4>
      <p className="text-xs text-slate-500 mb-3">כל מה שנשמר כאן נטען מחדש לפני כל סריקה ומשמש את קלוד כבר בשלב איתור ההודעות, ואחר כך גם בניסוח התגובה.</p>

      <div className="inline-flex rounded-lg border border-slate-300 overflow-hidden text-sm mb-2">
        {NOTE_MODES.map((m, i) => (
          <button key={m.k} className={`px-3 py-1.5 ${i ? "border-r border-slate-300" : ""} ${mode === m.k ? "bg-brand-600 text-white font-medium" : "bg-white text-slate-600 hover:bg-slate-50"}`} onClick={() => pick(m.k)}>{m.label}</button>
        ))}
      </div>
      <p className="text-xs text-slate-500 mb-2">{NOTE_MODES.find((m) => m.k === mode)!.hint}</p>

      <div className="mb-2">
        <label className="block text-xs text-slate-500 mb-1">הקישור ששמת בפורום לאתר של הלקוח (לא חובה)</label>
        <input className="input w-full" dir="ltr" placeholder="https://…" value={link} onChange={(e) => setLink(e.target.value)} />
      </div>

      {mode === "text" && (
        <>
          <textarea className="input" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="לדוגמה: בפורום עיצוב הבית שאלו על עלות שיפוץ מטבח. עניתי עם טווח מחירים וקישרתי למאמר על כתב כמויות, כי הוא מסביר איך בונים את החישוב." />
          <div className="flex items-center gap-2 mt-2">
            <button className="btn-primary text-sm py-1.5" disabled={!text.trim() || add.isPending} onClick={() => add.mutate(textBody())}>
              {add.isPending ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />} שמור
            </button>
            {add.isError && <span className="text-sm text-rose-600">{errMsg(add.error)}</span>}
          </div>
        </>
      )}

      {mode === "link" && (
        <div className="grid gap-2 md:grid-cols-[1fr_220px]">
          <div>
            <label className="block text-xs text-slate-500 mb-1">קישור ישיר להודעה שכתבת</label>
            <input className="input w-full" dir="ltr" placeholder="https://…" value={url} onChange={(e) => setUrl(e.target.value)} />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">שם המשתמש שלך בפורום</label>
            <input className="input w-full" placeholder="בדיוק כמו שהוא מופיע בפורום" value={username} onChange={(e) => setUsername(e.target.value)} />
          </div>
        </div>
      )}

      {mode === "qa" && (
        <div className="grid gap-2 md:grid-cols-2">
          <div>
            <label className="block text-xs text-slate-500 mb-1">שאלת המשתמש</label>
            <textarea className="input w-full" rows={6} placeholder="הדבק כאן את ההודעה של הגולש" value={question} onChange={(e) => setQuestion(e.target.value)} />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">התשובה שלך</label>
            <textarea className="input w-full" rows={6} placeholder="הדבק כאן את התשובה שכתבת, כולל הקישור אם היה" value={reply} onChange={(e) => setReply(e.target.value)} />
          </div>
        </div>
      )}

      {mode !== "text" && (
        <>
          <div className="flex items-center gap-2 mt-2 flex-wrap">
            <button className="btn-primary text-sm py-1.5" disabled={!canScan || learn.isPending} onClick={() => { setInsight(null); learn.mutate(); }}>
              {learn.isPending ? <Loader2 size={15} className="animate-spin" /> : <ScanSearch size={15} />} {learn.isPending ? "סורק ומנסח תובנה…" : "סריקה"}
            </button>
            {learn.isError && <span className="text-sm text-rose-600">{errMsg(learn.error)}</span>}
          </div>
          {insight && (
            <div className="mt-3 rounded-xl border-2 border-violet-200 bg-violet-50 p-3">
              <div className="text-sm font-semibold text-violet-900">מה המערכת הבינה (אפשר לערוך לפני השמירה)</div>
              <p className="text-xs text-slate-600 mt-0.5 mb-2">זה הטקסט שהסורק יקרא לפני הסריקה הבאה. תקן, קצר או הוסף מה שחסר, ורק אז שמור.</p>
              <textarea className="input w-full bg-white" rows={11} value={insight.text} onChange={(e) => setInsight({ ...insight, text: e.target.value })} />
              {mode === "link" && (
                <details className="mt-2 text-xs text-slate-600">
                  <summary className="cursor-pointer">מה נקרא מהעמוד (לבדיקה שזוהתה ההודעה הנכונה)</summary>
                  <div className="mt-1.5 grid gap-2 md:grid-cols-2">
                    <div className="bg-white border border-slate-200 rounded-lg p-2"><b>השאלה:</b><p className="whitespace-pre-wrap break-words mt-1">{insight.question || "לא זוהתה"}</p></div>
                    <div className="bg-white border border-slate-200 rounded-lg p-2"><b>התשובה שלך:</b><p className="whitespace-pre-wrap break-words mt-1">{insight.reply}</p></div>
                  </div>
                </details>
              )}
              <div className="flex items-center gap-2 mt-2">
                <button className="btn-primary text-sm py-1.5" disabled={!insight.text.trim() || add.isPending} onClick={() => add.mutate(insightBody())}>
                  {add.isPending ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />} שמור כהגדרה לסורק
                </button>
                <button className="btn-secondary text-sm py-1.5" disabled={add.isPending} onClick={() => setInsight(null)}>בטל</button>
                {add.isError && <span className="text-sm text-rose-600">{errMsg(add.error)}</span>}
              </div>
            </div>
          )}
        </>
      )}

      <div className="mt-4">
        <div className="text-xs font-semibold text-slate-500 mb-1">נשמרו עד עכשיו ({(notes || []).length})</div>
        {isLoading ? <Spinner /> : (notes || []).length === 0 ? (
          <p className="text-sm text-slate-400">עדיין לא נשמרו הסברים או דוגמאות.</p>
        ) : (
          <ul className="space-y-2">
            {(notes || []).map((n) => (
              <li key={n.id} className="bg-slate-50 rounded-lg p-3 flex items-start gap-2">
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-slate-700 whitespace-pre-wrap break-words">{n.body}</p>
                  <div className="text-[11px] text-slate-400 mt-1">נשמר ב-{fmtDate(n.created_at)}</div>
                </div>
                <button className="text-slate-400 hover:text-rose-600 p-1 shrink-0" title="מחק" disabled={del.isPending}
                  onClick={() => { if (confirm(`למחוק את ההסבר הזה?\n\n"${n.body.slice(0, 120)}${n.body.length > 120 ? "…" : ""}"`)) del.mutate(n.id); }}><Trash2 size={14} /></button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export default function GlobalProspectsPage() {
  const qc = useQueryClient();
  const { data: clients } = useQuery({ queryKey: ["clients"], queryFn: () => api.listClients() });
  const { data: runs } = useQuery({
    queryKey: ["forum-runs"], queryFn: api.latestForumScanRuns,
    refetchInterval: (q) => (((q.state.data as ForumScanRun[] | undefined) || [])[0]?.status === "running" ? 5000 : false),
  });
  const run = (runs || [])[0] || null;
  const running = run?.status === "running";
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!running) return; const t = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(t); }, [running]);
  const stuck = running && now - new Date(run!.heartbeat_at).getTime() > STALE_MS;
  const lastDone = (runs || []).find((r) => r.status === "done" && r.finished_at) || null;

  const { data: folders, isLoading: loadingFolders } = useQuery({ queryKey: ["forum-folders"], queryFn: api.listForumFolders });
  const { data: subs } = useQuery({ queryKey: ["forum-subs"], queryFn: api.listForumSubs, refetchInterval: running ? 10000 : false });
  const { data: counts } = useQuery({ queryKey: ["forum-global-counts"], queryFn: api.forumGlobalCounts, refetchInterval: running ? 10000 : false });
  const invSources = () => Promise.all(["forum-folders", "forum-subs", "forum-global-counts"].map((k) => qc.invalidateQueries({ queryKey: [k] })));

  // When a scan ends, everything it produced is reloaded once.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) { invSources(); qc.invalidateQueries({ queryKey: ["forum-global-leads"] }); }
    wasRunning.current = running;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);

  /* --- 1. new folder --- */
  const [fName, setFName] = useState("");
  const [fUrl, setFUrl] = useState("");
  const addFolder = useMutation({
    mutationFn: () => api.createForumFolder(fName.trim(), fUrl.trim()),
    onSuccess: (f) => { setFName(""); setFUrl(""); setDiscFolder(f.id); return invSources(); },
  });

  /* --- 2. discover sub-forums --- */
  const [discFolder, setDiscFolder] = useState<number | "">("");
  const discover = useMutation({ mutationFn: () => api.discoverForumFolder(Number(discFolder)), onSuccess: invSources });

  /* --- 3. scan --- */
  const [pages, setPages] = useState<number>(3);
  const pagesTouched = useRef(false);
  useEffect(() => { if (!pagesTouched.current && run?.pages_per_sub) setPages(run.pages_per_sub); }, [run?.pages_per_sub]);
  const [showSettings, setShowSettings] = useState(false);
  const invRuns = () => qc.invalidateQueries({ queryKey: ["forum-runs"] });
  const scan = useMutation({ mutationFn: () => api.startGlobalForumScan(pages), onSuccess: invRuns });
  const resume = useMutation({ mutationFn: api.resumeGlobalForumScan, onSuccess: invRuns });
  const stop = useMutation({ mutationFn: api.stopGlobalForumScan, onSuccess: invRuns });

  const subsByFolder = useMemo(() => {
    const m = new Map<number, ForumSub[]>();
    for (const s of subs || []) { if (!m.has(s.folder_id)) m.set(s.folder_id, []); m.get(s.folder_id)!.push(s); }
    return m;
  }, [subs]);
  const activeSubCount = (folders || []).filter((f) => f.active).reduce((n, f) => n + (subsByFolder.get(f.id) || []).filter((s) => s.active).length, 0);
  // A folder shows its counter only after all of its sub-forums in this scan were read.
  const scanningFolders = useMemo(() => {
    const set = new Set<number>();
    if (!running || !run) return set;
    const pending = new Set<number>([...(run.queue || []), ...(run.current_sub_id != null ? [run.current_sub_id] : [])]);
    for (const s of subs || []) if (pending.has(s.id)) set.add(s.folder_id);
    return set;
  }, [running, run, subs]);

  /* --- counts --- */
  const folderTotals = useMemo(() => {
    const m = new Map<number, { total: number; fresh: number }>();
    for (const c of counts || []) {
      if (c.folder_id == null) continue;
      const cur = m.get(c.folder_id) || { total: 0, fresh: 0 };
      cur.total += c.n; if (bucket(c.status) === "new") cur.fresh += c.n;
      m.set(c.folder_id, cur);
    }
    return m;
  }, [counts]);
  const clientTotals = useMemo(() => {
    const m = new Map<number, number>();
    for (const c of counts || []) m.set(c.client_id, (m.get(c.client_id) || 0) + c.n);
    return m;
  }, [counts]);

  /* --- 6-7. client → folder → opportunities --- */
  const [clientId, setClientId] = useState<number | "">("");
  const [group, setGroup] = useState<string | null>(null);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const cid = clientId === "" ? null : clientId;
  const { data: leads, isLoading: loadingLeads } = useQuery({
    queryKey: ["forum-global-leads", cid], queryFn: () => api.listGlobalForumLeads(cid!), enabled: cid != null,
    refetchInterval: running && cid != null ? 15000 : false,
  });
  const invLeads = () => Promise.all([
    qc.invalidateQueries({ queryKey: ["forum-global-leads", cid] }),
    qc.invalidateQueries({ queryKey: ["forum-global-counts"] }),
    qc.invalidateQueries({ queryKey: ["report-links", cid] }),
  ]);
  const [actionErr, setActionErr] = useState("");
  const setStatus = useMutation({
    mutationFn: ({ id, s }: { id: number; s: ProspectStatus }) => (s === "done" ? api.markGlobalForumLeadDone(id) : api.setForumLeadStatus(id, s)),
    onSuccess: () => { setActionErr(""); return invLeads(); },
    onError: (e) => setActionErr(errMsg(e)),
  });
  const saveLead = useMutation({ mutationFn: ({ id, body }: { id: number; body: any }) => api.updateForumLead(id, body), onSuccess: invLeads, onError: (e) => setActionErr(errMsg(e)) });

  const groups = useMemo(() => {
    const m = new Map<string, { key: string; label: string; deleted: boolean; leads: GlobalForumLead[] }>();
    const live = new Map((folders || []).map((f) => [f.id, f.name]));
    for (const l of leads || []) {
      const exists = l.folder_id != null && live.has(l.folder_id);
      const key = exists ? groupKey(l.folder_id, null) : groupKey(null, l.folder_name);
      if (!m.has(key)) m.set(key, { key, label: exists ? live.get(l.folder_id!)! : (l.folder_name || "פורום"), deleted: !exists, leads: [] });
      m.get(key)!.leads.push(l);
    }
    return [...m.values()].sort((a, b) => b.leads.length - a.leads.length);
  }, [leads, folders]);
  useEffect(() => { setGroup(null); setFilter("all"); setActionErr(""); }, [cid]);
  useEffect(() => { if (group && !groups.some((g) => g.key === group)) setGroup(null); }, [groups, group]);
  const activeGroup = groups.find((g) => g.key === group) || null;
  const inGroup = activeGroup?.leads || [];
  const statusCounts: Record<StatusFilter, number> = { all: inGroup.length, new: 0, done: 0, rejected: 0 };
  for (const l of inGroup) statusCounts[bucket(l.status)]++;
  const visible = filter === "all" ? inGroup : inGroup.filter((l) => bucket(l.status) === filter);
  const clientName = (clients || []).find((c) => c.id === cid)?.name || "";
  const clientTotal = (leads || []).length;

  const pill = "px-4 py-2 rounded-lg text-sm font-medium bg-brand-600 text-white inline-flex items-center gap-2";

  return (
    <div>
      <PageHeader title="איתור קישורים גלובאלי" subtitle="מאגר פורומים משותף לכל הלקוחות · הזדמנויות קישור לאישור ידני" />
      <div className="flex items-center gap-2 mb-2 flex-wrap">
        <span className={pill}><MessagesSquare size={16} /> פורומים ותגובות</span>
        <span className="text-slate-300">›</span>
        <span className={pill}><Radar size={16} /> סרוק פורומים</span>
      </div>
      <p className="text-sm text-slate-500 flex items-center gap-1.5 mb-5">
        <CalendarClock size={14} /> הרצה ידנית בלבד. סריקה אחת עוברת על כל תתי-הפורומים הפעילים ומחפשת הזדמנויות לכל הלקוחות. את התגובות מפרסמים ידנית.
      </p>

      {/* 1 */}
      <div className="card mb-4">
        <h3 className="font-semibold text-slate-800 mb-3 flex items-center gap-2"><FolderPlus size={18} className="text-brand-600" /> הוסף תיקיית פורום ראשי חדש</h3>
        <div className="flex flex-wrap gap-2">
          <input className="input w-56" placeholder="שם הפורום" value={fName} onChange={(e) => setFName(e.target.value)} />
          <input className="input flex-1 min-w-[260px]" dir="ltr" placeholder="כתובת ה-URL של הפורום הראשי (https://...)" value={fUrl} onChange={(e) => setFUrl(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && fName.trim() && validUrl(fUrl)) addFolder.mutate(); }} />
          <button className="btn-primary shrink-0" disabled={!fName.trim() || !validUrl(fUrl) || addFolder.isPending} onClick={() => addFolder.mutate()}>
            {addFolder.isPending ? <Loader2 size={18} className="animate-spin" /> : <FolderPlus size={18} />} פתח תיקייה
          </button>
        </div>
        {addFolder.isError && <div className="text-sm text-rose-600 mt-2">{errMsg(addFolder.error)}</div>}
        {addFolder.isSuccess && <div className="text-sm text-emerald-700 mt-2">התיקייה נפתחה. עכשיו אפשר לגלות את תתי-הפורומים שלה למטה.</div>}
      </div>

      {/* 2 */}
      <div className="card mb-4">
        <h3 className="font-semibold text-slate-800 mb-1 flex items-center gap-2"><Search size={18} className="text-brand-600" /> גילוי תתי-פורומים</h3>
        <p className="text-xs text-slate-500 mb-3">בונה את רשימת המקורות: מאתר את תתי-הפורומים של הפורום שנבחר ושומר את השם והכתובת של כל אחד. ההודעות עצמן נסרקות בשלב הבא.</p>
        <div className="flex flex-wrap gap-2">
          <select className="input flex-1 min-w-[240px]" value={discFolder} onChange={(e) => { setDiscFolder(e.target.value ? Number(e.target.value) : ""); discover.reset(); }}>
            <option value="">בחר פורום מרשימת הפורומים הראשיים</option>
            {(folders || []).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
          <button className="btn-secondary shrink-0" disabled={discFolder === "" || discover.isPending} onClick={() => discover.mutate()}>
            {discover.isPending ? <Loader2 size={18} className="animate-spin" /> : <Search size={18} />} סרוק תתי פורומים
          </button>
        </div>
        {discover.isError && <div className="text-sm text-rose-600 mt-2">{errMsg(discover.error)}</div>}
        {discover.isSuccess && (
          <div className={`text-sm mt-2 ${discover.data.found ? "text-emerald-700" : "text-amber-700"}`}>
            {discover.data.found
              ? `אותרו ${discover.data.found} תתי-פורומים: ${discover.data.added} חדשים נוספו לתיקייה${discover.data.found - discover.data.added > 0 ? `, ${discover.data.found - discover.data.added} כבר היו בה` : ""}.`
              : discover.data.note}
          </div>
        )}
      </div>

      {/* 3 */}
      <div className="card mb-6">
        <h3 className="font-semibold text-slate-800 mb-3 flex items-center gap-2"><Radar size={18} className="text-brand-600" /> סריקת הודעות ואיתור הזדמנויות</h3>
        <div className="flex flex-wrap gap-2 items-end">
          <label className="text-xs text-slate-500">
            <span className="block mb-1">כמות דפים לסריקה בכל תת-פורום</span>
            <input type="number" min={1} max={20} className="input w-44" value={pages}
              onChange={(e) => { pagesTouched.current = true; setPages(Math.max(1, Math.min(20, Math.floor(Number(e.target.value)) || 1))); }} />
          </label>
          <button className="btn-primary" disabled={scan.isPending || running || activeSubCount === 0} onClick={() => scan.mutate()}
            title={activeSubCount === 0 ? "אין תתי-פורומים פעילים לסריקה" : `ייסרקו ${activeSubCount} תתי-פורומים פעילים`}>
            {scan.isPending || (running && !stuck) ? <Loader2 size={18} className="animate-spin" /> : <Radar size={18} />}
            {running && !stuck ? "סורק ברקע…" : "סרוק את כל תתי הפורומים וגלה הודעות מתאימות"}
          </button>
          <button className="btn-secondary" onClick={() => setShowSettings((s) => !s)}>
            <Settings2 size={18} /> הרחב הגדרות <ChevronDown size={16} className={`transition-transform ${showSettings ? "rotate-180" : ""}`} />
          </button>
        </div>
        <div className="text-xs text-slate-500 mt-2">
          המספר חל על כל תת-פורום בנפרד, מהדיונים האחרונים (עד 20 דפים). ייסרקו {activeSubCount} תתי-פורומים פעילים.
        </div>
        <div className="text-sm font-semibold text-slate-700 mt-2">תאריך סריקה אחרון: {lastDone?.finished_at ? fmtDate(lastDone.finished_at) : "עדיין לא בוצעה סריקה"}</div>
        {scan.isError && <div className="text-sm text-rose-600 mt-2">{errMsg(scan.error)}</div>}

        {running && run && !stuck && (
          <div className="mt-3 bg-brand-50 border border-brand-200 rounded-lg p-3 text-sm text-brand-700 flex items-center gap-2 flex-wrap">
            <Loader2 size={16} className="animate-spin" />
            <span>נסרקו {run.done_count} מתוך {run.total} תתי-פורומים · נמצאו עד עכשיו {run.found} הזדמנויות. אפשר לעזוב את המסך, הסריקה ממשיכה ברקע.</span>
            <button className="btn-secondary text-xs py-1 px-2 mr-auto" disabled={stop.isPending} onClick={() => { if (confirm("לעצור את הסריקה? מה שכבר נמצא יישמר.")) stop.mutate(); }}><Square size={13} /> עצור</button>
          </div>
        )}
        {stuck && run && (
          <div className="mt-3 bg-amber-50 border border-amber-200 rounded-lg p-3 text-sm text-amber-800 flex items-center gap-2 flex-wrap">
            <AlertTriangle size={16} />
            <span>הסריקה נעצרה באמצע ({run.done_count} מתוך {run.total} תתי-פורומים). מה שנמצא עד עכשיו נשמר.</span>
            <button className="btn-primary text-xs py-1 px-2 mr-auto" disabled={resume.isPending} onClick={() => resume.mutate()}><Play size={13} /> המשך סריקה</button>
            <button className="btn-secondary text-xs py-1 px-2" disabled={stop.isPending} onClick={() => stop.mutate()}><Square size={13} /> סיים כאן</button>
          </div>
        )}
        {(resume.isError || stop.isError) && <div className="text-sm text-rose-600 mt-2">{errMsg(resume.error || stop.error)}</div>}
        {!running && run?.status === "stopped" && <div className="text-xs text-slate-500 mt-2">הסריקה האחרונה נעצרה אחרי {run.done_count} מתוך {run.total} תתי-פורומים.</div>}

        {showSettings && <ScanSettings />}
      </div>

      {/* 4-5 */}
      <h3 className="font-semibold text-slate-800 mb-3">תיקיות הפורומים</h3>
      {loadingFolders ? <Spinner /> : (folders || []).length === 0 ? (
        <div className="card text-center py-10 text-slate-500 mb-6">
          <MessagesSquare size={36} className="mx-auto mb-3 text-slate-300" />
          <p className="text-sm">עדיין אין תיקיות. הוסף פורום ראשי למעלה.</p>
        </div>
      ) : (
        <div className="mb-8">
          {(folders || []).map((f) => (
            <FolderCard key={f.id} folder={f} subs={subsByFolder.get(f.id) || []} scanning={scanningFolders.has(f.id)}
              total={folderTotals.get(f.id)?.total || 0} fresh={folderTotals.get(f.id)?.fresh || 0} onChanged={invSources} />
          ))}
        </div>
      )}

      {/* 6 */}
      <div className="card mb-4">
        <select className="input w-full md:w-96 font-medium" value={clientId} onChange={(e) => setClientId(e.target.value ? Number(e.target.value) : "")}>
          <option value="">בחר לקוח</option>
          {(clients || []).map((c) => <option key={c.id} value={c.id}>{c.name} ({clientTotals.get(c.id) || 0})</option>)}
        </select>

        {cid != null && (
          <div className="mt-4">
            {loadingLeads ? <Spinner /> : (
              <>
                <div className="text-slate-800 mb-3">
                  {clientTotal === 0 ? `עדיין לא נמצאו הזדמנויות לקישורים ללקוח - ${clientName}` : clientTotal === 1 ? `ישנה הזדמנות אחת לקישור ללקוח - ${clientName}` : `ישנן ${clientTotal} הזדמנויות לקישורים ללקוח - ${clientName}`}
                </div>
                <div className="flex flex-wrap gap-2">
                  {groups.map((g) => (
                    <button key={g.key} onClick={() => { setGroup(g.key); setFilter("all"); }}
                      className={`px-4 py-2 rounded-full text-sm font-medium transition-colors ${group === g.key ? "bg-brand-700 text-white ring-2 ring-brand-300" : "bg-brand-600 text-white hover:bg-brand-700"}`}>
                      {g.label}{g.deleted ? " (נמחק)" : ""} ({g.leads.length})
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* 7 */}
      {cid != null && activeGroup && (
        <div>
          <h3 className="text-lg font-bold text-slate-800 mb-3">{clientName} <span className="text-slate-400 font-normal text-base">· {activeGroup.label}</span></h3>
          {actionErr && <div className="mb-3 text-sm text-rose-600">שגיאה: {actionErr}</div>}
          <div className="flex gap-6 items-start">
            <div className="w-40 shrink-0 sticky top-6 flex flex-col gap-2">
              <div className="text-xs text-slate-400 px-1">סטטוס</div>
              {STATUS_FILTERS.map((t) => (
                <button key={t.key} onClick={() => setFilter(t.key)}
                  className={`flex items-center justify-between px-4 py-2.5 rounded-xl text-sm font-medium transition-colors ${filter === t.key ? "bg-brand-600 text-white" : "bg-brand-100 text-slate-700 hover:bg-brand-200"}`}>
                  <span>{t.label}</span>
                  <span className={`text-xs rounded-full px-1.5 py-0.5 ${filter === t.key ? "bg-white/25" : "bg-white text-slate-500"}`}>{statusCounts[t.key]}</span>
                </button>
              ))}
            </div>
            <div className="flex-1 min-w-0 space-y-4">
              {visible.length === 0 ? (
                <div className="card text-center py-10 text-slate-400 text-sm">אין הזדמנויות בסטטוס הזה.</div>
              ) : visible.map((l) => (
                <LeadCard key={l.id} lead={l} simple forumName={l.sub_name || "תת-פורום"}
                  onStatus={(id, s) => {
                    if (s === "done" && !confirm(`לסמן "בוצע"?\n\nהקישור להודעה יירשם ב"קישורים גלובאלי" של ${clientName} (סוג קישור: פורום) וייכנס לדוח החודשי של החודש הנוכחי.`)) return;
                    if (s === "new" && l.status === "done" && !confirm(`להחזיר לחדשים?\n\nהרשומה שכבר נוספה ל"קישורים גלובאלי" נשארת. אם סימנת בטעות, מחק אותה שם.`)) return;
                    setStatus.mutate({ id, s });
                  }}
                  onSave={(id, body) => saveLead.mutate({ id, body })}
                  onDelete={() => { /* not offered on this screen */ }}
                />
              ))}
            </div>
          </div>
        </div>
      )}
      {cid != null && !activeGroup && !loadingLeads && groups.length > 0 && (
        <p className="text-sm text-slate-500">לחץ על אחד הפורומים כדי לראות את ההזדמנויות של {clientName} בו.</p>
      )}
    </div>
  );
}
