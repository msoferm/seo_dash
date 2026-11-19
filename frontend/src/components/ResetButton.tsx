import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, RotateCcw } from "lucide-react";
import * as api from "../api";

/**
 * "איפוס": clears all of a client's tasks (scope "tasks": content jobs, work plan, SEO-tools audit and the
 * structure approvals they came from) or the client's automatic blog (scope "blog").
 * Every deleted row is backed up in the database first (reset_archive), and nothing on the live site changes.
 */
export default function ResetButton({ cid, scope }: { cid: number; scope: "tasks" | "blog" }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const ask = scope === "tasks"
    ? "איפוס כל המשימות של הלקוח?\n\nיימחקו:\n• כל המשימות בהצעות שיפור תוכן\n• כל המשימות בתכנית העבודה (כולל ידניות)\n• כל הבעיות בכלי SEO (אודיט טכני)\n• האישורים בלשונית מבנה — ההמלצות שם יחזרו להיות פתוחות, ואפשר לאשר אותן מחדש\n\nהצעות מאמר בבלוג שנוצרו מהמשימות ועוד לא נכתבו יסומנו כנדחו. מאמרים שכבר נכתבו, ההמלצות עצמן והאתר החי לא משתנים.\nלפני המחיקה נשמר גיבוי מלא במערכת."
    : "איפוס הבלוג האוטומטי של הלקוח?\n\nיימחקו מהמערכת כל המאמרים, הצעות המאמרים והתיקיות של הבלוג.\nחיבור הוורדפרס וההגדרות נשמרים. מאמרים שכבר פורסמו בוורדפרס נשארים באתר — שם לא נוגעים בכלום.\nלפני המחיקה נשמר גיבוי מלא במערכת.";
  const run = async () => {
    if (!confirm(ask)) return;
    setBusy(true);
    try {
      const r: Record<string, number> = scope === "tasks" ? await api.resetClientTasks(cid) : await api.resetClientBlog(cid);
      const keys = scope === "tasks"
        ? ["recs", "tasks", "audit-issues", "structure-decisions", "kw-targets", "blog-posts", "structure-analysis"]
        : ["blog-posts", "blog-folders", "recs", "tasks"];
      await Promise.all(keys.map((k) => qc.invalidateQueries({ queryKey: [k, cid] })));
      alert(scope === "tasks"
        ? `האיפוס הושלם. נמחקו ${r.recommendations ?? 0} משימות תוכן, ${r.tasks ?? 0} משימות בתכנית העבודה, ${r.audit_issues ?? 0} בעיות אודיט ו-${r.decisions ?? 0} אישורים. גיבוי נשמר במערכת.`
        : `האיפוס הושלם. נמחקו ${r.posts ?? 0} מאמרים והצעות ו-${r.folders ?? 0} תיקיות. גיבוי נשמר במערכת.`);
    } catch (e) {
      alert(`האיפוס נכשל ולא נמחק כלום: ${(e as Error).message}`);
    } finally { setBusy(false); }
  };
  return (
    <button className="btn-secondary text-rose-700 border-rose-200 hover:bg-rose-50" disabled={busy} onClick={run}
      title={scope === "tasks" ? "מוחק את כל המשימות של הלקוח (עם גיבוי)" : "מוחק את כל המאמרים והתיקיות של הבלוג (עם גיבוי)"}>
      {busy ? <Loader2 size={18} className="animate-spin" /> : <RotateCcw size={18} />} איפוס
    </button>
  );
}
