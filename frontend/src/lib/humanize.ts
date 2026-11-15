/** Turns the AI's internal shorthand into plain Hebrew for the reader:
 *  "ח192" → "192 חשיפות", "מ3.2" → "מיקום 3.2", "ק5" → "5 קליקים",
 *  and intent-group ids (C4) → the group's name. */
const SHORT = /(^|[^֐-׿A-Za-z0-9_])([חמק])(\*\*)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*[–-]\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)?)(\+?)(\*\*)?/g;

export function humanize(text: string | null | undefined, names?: Map<string, string>): string {
  let s = String(text || "");
  if (!s) return s;
  s = s.replace(SHORT, (m, pre, letter, b1, num, plus, b2, offset: number, str: string) => {
    const rest = str.slice(offset + m.length);
    const bold = (x: string) => (b1 && b2 ? `**${x}**` : `${b1 || ""}${x}${b2 || ""}`);
    if (letter === "ח") return /^\s*חשיפות/.test(rest) ? `${pre}${bold(num + plus)}` : `${pre}${bold(`${num}${plus} חשיפות`)}`;
    if (letter === "ק") return /^\s*קליקים/.test(rest) ? `${pre}${bold(num + plus)}` : `${pre}${bold(`${num}${plus} קליקים`)}`;
    // "מ3.2" = average position — but not "יותר מ100 חשיפות" / "מ5 עמודים"
    if (/^\s*(?:חשיפות|קליקים|%|מילים|מילות|עמודים|ש"ח|₪|ביטויים|דפים)/.test(rest)) return m;
    return `${pre}${bold(`מיקום ${num}${plus}`)}`;
  });
  if (names?.size) {
    // Only intent-group ids (C4). "H1" is left alone — in SEO text it usually means the page heading.
    s = s.replace(/\b(C_OTHER|C\d+)\b/g, (m) => {
      const n = names.get(m);
      return n ? `"${n}"` : m;
    });
  }
  return s;
}

/** Id → name map for an analysis: intent groups (C..). */
export function analysisNames(a: { map?: { clusters?: { id: string; name: string }[] } | null } | null | undefined) {
  const m = new Map<string, string>();
  for (const c of a?.map?.clusters || []) m.set(c.id, `קבוצת ${c.name}`);
  return m;
}
