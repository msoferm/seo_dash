import { supabase, invokeFn, invokeLongFn, invokeFnFormData } from "./supabase";
import type { NavEntry } from "./navItems";

export interface Client {
  id: number;
  name: string;
  domain: string;
  gsc_property: string | null;
  ga4_property_id: string | null;
  zefo_site_id: number | null;
  notes: string | null;
  created_at: string;
  google_token_json: string | null;
  link_prefs?: string | null;
  forum_prefs?: string | null;
  /** Manual corrections to the auto-detected main service pages. */
  key_pages?: { include?: string[]; exclude?: string[] } | null;
}

/** Pages under a services section of the site (must match structure-chat SERVICE_PATH_RE). */
const SERVICE_PATH_RE = new RegExp("^/(?:[a-z]{2}/)?(שירותים|שירות|השירותים-שלנו|שירותי-[^/]+|services?|our-services|solutions|פתרונות|תחומי-התמחות|תחומי-פעילות|תחומי-עיסוק)/[^/]+/?$", "i");
const svcPath = (u: string) => { try { return decodeURIComponent(u.replace(new RegExp("^https?://[^/]+"), "")) || u; } catch { return u; } };
const svcKey = (u: string) => svcPath(u).replace(new RegExp("/+$"), "").toLowerCase();
/** Is this one of the business's main service pages? "auto" = by its URL, "manual" = added by the team. */
export function servicePageKind(url: string | null | undefined, kp: Client["key_pages"]): "auto" | "manual" | null {
  if (!url) return null;
  const k = svcKey(url);
  if ((kp?.exclude || []).some((u) => svcKey(u) === k)) return null;
  if ((kp?.include || []).some((u) => svcKey(u) === k)) return "manual";
  return SERVICE_PATH_RE.test(svcPath(url)) ? "auto" : null;
}
export async function setServicePage(client: Client, url: string, on: boolean): Promise<void> {
  const k = svcKey(url);
  const kp = client.key_pages || {};
  let include = (kp.include || []).filter((u) => svcKey(u) !== k);
  let exclude = (kp.exclude || []).filter((u) => svcKey(u) !== k);
  const auto = SERVICE_PATH_RE.test(svcPath(url));
  if (on && !auto) include = [...include, url];
  if (!on && auto) exclude = [...exclude, url];
  const { error } = await supabase.from("clients").update({ key_pages: { include, exclude } }).eq("id", client.id);
  if (error) throw error;
}

/** Adds several service pages at once (pasted URLs). Returns how many were new. */
export async function addServicePages(client: Client, urls: string[]): Promise<number> {
  const kp = client.key_pages || {};
  let include = [...(kp.include || [])];
  let exclude = [...(kp.exclude || [])];
  let added = 0;
  for (const url of urls) {
    const k = svcKey(url);
    const was = servicePageKind(url, { include, exclude });
    exclude = exclude.filter((u) => svcKey(u) !== k);
    if (!SERVICE_PATH_RE.test(svcPath(url)) && !include.some((u) => svcKey(u) === k)) include.push(url);
    if (!was) added++;
  }
  const { error } = await supabase.from("clients").update({ key_pages: { include, exclude } }).eq("id", client.id);
  if (error) throw error;
  return added;
}

export interface Keyword {
  id: number;
  client_id: number;
  term: string;
  monthly_searches: number;
  competition: string | null;
  competition_index: number | null;
  top_bid_low: number | null;
  top_bid_high: number | null;
  position: number | null;
  source: string;
  monthly_history?: { year: number; month: number; searches: number }[];
}

export interface PageRow {
  id: number;
  client_id: number;
  url: string;
  title: string | null;
  has_faq: boolean;
  last_crawled: string | null;
  content_excerpt?: string | null;
}

export interface FaqItem {
  id: number;
  page_id: number;
  question: string;
  answer: string;
  kind: "general" | "specific" | "cta";
  order: number;
  missing_info: string | null;
}

export interface ChatSession {
  id: number;
  client_id: number;
  title: string;
  messages_json: any[];
  created_at: string;
  updated_at: string;
}

export type TaskStatus = "open" | "done" | "ignored";
export type Level = "high" | "medium" | "low";
export interface Task {
  id: number;
  client_id: number;
  title: string;
  details: string | null;
  status: TaskStatus;
  source: "manual" | "claude" | "upload" | "plan";
  priority: Level | null;
  sort_order: number;
  created_at: string;
  done_at: string | null;
  parent_id: number | null;
  category: string | null;
  is_pillar: boolean;
  kind: "claude" | "manual" | null;
  target_month: number | null;
  impact: Level | null;
  effort: Level | null;
  note: string | null;
  source_type: string | null;
  source_ref: string | null;
  due_date: string | null;
  preview: string | null;
  writes_text: boolean;
  page_url: string | null;
}

/** Everything needed to do one approved job: the writing guide for content pages, or the link / meta. */
export interface WritingGuide {
  kind: "new_page" | "rewrite" | "link" | "meta" | "merge" | "structure";
  rec_title: string;              // the approved structure recommendation
  approved_at: string;
  target_url: string | null;
  page_label: string;
  main_keyword: string | null;
  summary: string;                // what to do and why
  why: string;                    // bottom line
  intent: string;                 // what searchers want
  intent_detail: string;          // detailed user-intent analysis of the group
  extra_steps: string;
  facts: string[];
  risks: string;
  keywords: { term: string; impressions: number; position: number | null }[];
  outline: RecOutline | null;
  links_out: RecLink[];           // links to put in this page / article
  links_in: RecLink[];            // links other pages should add to this page
  meta: RecMeta | null;
  link?: RecLink;
  note: string | null;            // team note on approval
}

export interface SuggestionAttachment {
  name: string;
  path: string;
  type: string;
  size: number;
}

export type SuggestionStatus = "open" | "in_progress" | "done";

export interface SuggestionComment {
  id: number;
  suggestion_id: number;
  author: "moshe" | "mordechai";
  body: string;
  created_at: string;
}

export interface Suggestion {
  id: number;
  client_id: number | null;
  author: "moshe" | "mordechai";
  body: string | null;
  attachments: SuggestionAttachment[];
  status: SuggestionStatus;
  done_at: string | null;
  created_at: string;
  comments?: SuggestionComment[];
}

export interface Ga4ConversionRow {
  channel: string | null;
  source: string | null;
  conversions: number;
  sessions: number;
}

// ===== Clients =====
export async function listClients(): Promise<Client[]> {
  const { data, error } = await supabase
    .from("clients")
    .select("*")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function getClient(id: number): Promise<Client | null> {
  const { data, error } = await supabase.from("clients").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  return data;
}

export async function createClient(body: Partial<Client>): Promise<Client> {
  const { data, error } = await supabase.from("clients").insert(body).select().single();
  if (error) throw error;
  return data;
}

export async function updateClient(id: number, body: Partial<Client>): Promise<Client> {
  const { data, error } = await supabase.from("clients").update(body).eq("id", id).select().single();
  if (error) throw error;
  return data;
}

export async function deleteClient(id: number): Promise<void> {
  const { error } = await supabase.from("clients").delete().eq("id", id);
  if (error) throw error;
}

// ===== Keywords =====
export async function listKeywords(clientId: number, search?: string): Promise<Keyword[]> {
  let q = supabase
    .from("keywords")
    .select("*, monthly_history:monthly_searches(year, month, searches)")
    .eq("client_id", clientId)
    .order("monthly_searches", { ascending: false })
    .limit(500);
  if (search) q = q.ilike("term", `%${search}%`);
  const { data, error } = await q;
  if (error) throw error;
  return (data as any) || [];
}

export async function uploadKeywordsCsv(clientId: number, file: File): Promise<{ inserted: number; filename: string }> {
  const fd = new FormData();
  fd.append("file", file);
  return await invokeFnFormData("upload-keywords", fd, { client_id: String(clientId) });
}

// ===== Pages =====
export async function listPages(clientId: number): Promise<PageRow[]> {
  const { data, error } = await supabase
    .from("pages")
    .select("*")
    .eq("client_id", clientId)
    .order("url");
  if (error) throw error;
  return data || [];
}

export async function crawlSite(clientId: number, url?: string): Promise<PageRow[]> {
  return await invokeFn("crawl-site", { client_id: clientId, url: url || null });
}

// ===== FAQ =====
export async function listFaqs(pageId: number): Promise<FaqItem[]> {
  const { data, error } = await supabase
    .from("faq_items")
    .select("*")
    .eq("page_id", pageId)
    .order("order");
  if (error) throw error;
  return data || [];
}

export async function generateFaq(pageIds: number[], businessContext: string | null) {
  return await invokeFn("faq-generate", { page_ids: pageIds, business_context: businessContext });
}

export async function refineFaq(pageId: number, additionalInfo: string) {
  return await invokeFn("faq-refine", { page_id: pageId, additional_info: additionalInfo });
}

export async function suggestMoreFaqs(pageId: number) {
  return await invokeFn<{ suggestions: any[] }>("faq-suggest", { page_id: pageId });
}

// ===== Claude chat =====
export async function listChatSessions(clientId: number): Promise<ChatSession[]> {
  const { data, error } = await supabase
    .from("chat_sessions")
    .select("*")
    .eq("client_id", clientId)
    .order("updated_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function deleteChatSession(id: number): Promise<void> {
  const { error } = await supabase.from("chat_sessions").delete().eq("id", id);
  if (error) throw error;
}

export async function sendChat(clientId: number, message: string, sessionId: number | null): Promise<{ session_id: number; reply: string; tool_calls: any[] }> {
  return await invokeFn("claude-chat", { client_id: clientId, session_id: sessionId, message });
}

// ===== Google OAuth =====
export async function gscAuthorize(clientId: number): Promise<{ auth_url: string }> {
  return await invokeFn("gsc-authorize", { client_id: clientId });
}

export async function gscSync(clientId: number, days = 90): Promise<{ synced: number }> {
  return await invokeFn("gsc-sync", { client_id: clientId, days });
}

export interface GscSite { site_url: string; permission_level: string }
export async function gscListSites(clientId: number): Promise<{ sites: GscSite[] }> {
  return await invokeFn("gsc-list-sites", { client_id: clientId });
}

export async function bulkImportGscProperties(sourceClientId: number, properties: string[]) {
  return await invokeFn<{ created: Client[]; skipped: string[]; created_count: number; skipped_count: number }>(
    "clients-bulk-import-gsc",
    { source_client_id: sourceClientId, properties },
  );
}

// ===== GA4 =====
export interface Ga4Property { property_id: string; display_name: string; parent_account: string }
export async function ga4ListProperties(clientId: number): Promise<{ properties: Ga4Property[] }> {
  return await invokeFn("ga4-list-properties", { client_id: clientId });
}
export async function ga4Sync(clientId: number, days = 30): Promise<{ synced: number }> {
  return await invokeFn("ga4-sync", { client_id: clientId, days });
}

// ===== ZEFO =====
export interface ZefoSite {
  id: number;
  domain: string;
  path: string | null;
  name: string | null;
  status: string;
  linked_client: { client_id: number; client_name: string } | null;
}
export async function zefoListSites(): Promise<{ sites: ZefoSite[] }> {
  return await invokeFn("zefo-list-sites", {});
}
export async function zefoLinkSite(clientId: number, zefoSiteId: number | null) {
  return await invokeFn("zefo-link-site", { client_id: clientId, zefo_site_id: zefoSiteId });
}
export async function zefoSync(clientId: number): Promise<{ synced: number }> {
  return await invokeFn("zefo-sync", { client_id: clientId });
}

export interface ZefoKeyword {
  id: number;
  client_id: number;
  zefo_keyword_id: number;
  keyword: string;
  engine: string | null;
  is_mobile: boolean;
  linked_page: string | null;
  rank_page: string | null;
  ranking: number | null;
  previous_ranking: number | null;
  initial_ranking: number | null;
  best_rank: number | null;
  best_rank_date: string | null;
  local_searches: number | null;
  global_searches: number | null;
  difficulty: number | null;
  monthly_history: { month: string; searches: number }[] | null;
}

export async function listZefoKeywords(clientId: number, search?: string): Promise<ZefoKeyword[]> {
  let q = supabase.from("zefo_keywords").select("*").eq("client_id", clientId).order("ranking", { ascending: true, nullsFirst: false }).limit(1000);
  if (search) q = q.ilike("keyword", `%${search}%`);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

// Daily GSC totals for charts — from gsc_daily_totals (accurate date-only totals)
export async function gscDaily(clientId: number, from?: string, to?: string): Promise<{ date: string; clicks: number; impressions: number; avg_position: number }[]> {
  let q = supabase.from("gsc_daily_totals").select("date, clicks, impressions, position").eq("client_id", clientId).order("date");
  if (from) q = q.gte("date", from);
  if (to) q = q.lte("date", to);
  const { data, error } = await q;
  if (error) throw error;
  return (data || []).map((r: any) => ({ date: r.date, clicks: r.clicks, impressions: r.impressions, avg_position: r.position }));
}

// GSC KPI totals for a date range
export interface GscKpis {
  clicks: number;
  impressions: number;
  avg_position: number;
}

export async function getGscKpis(clientId: number, from: string, to: string): Promise<GscKpis> {
  const { data, error } = await supabase
    .from("gsc_daily_totals")
    .select("date, clicks, impressions, position")
    .eq("client_id", clientId)
    .gte("date", from)
    .lte("date", to);
  if (error) throw error;
  const rows = data || [];
  if (rows.length === 0) return { clicks: 0, impressions: 0, avg_position: 0 };
  let clicks = 0;
  let impressions = 0;
  let weightedPos = 0;
  let posSum = 0;
  for (const r of rows) {
    clicks += r.clicks || 0;
    impressions += r.impressions || 0;
    weightedPos += (r.position || 0) * (r.impressions || 0);
    posSum += r.position || 0;
  }
  const avg_position = impressions > 0 ? weightedPos / impressions : posSum / rows.length;
  return { clicks, impressions, avg_position: Math.round(avg_position * 10) / 10 };
}

// Conversions summary for a date range
export interface ConversionsSummary {
  total: number;          // all channels
  organic: number;        // Organic Search channel only
  total_sessions: number;
  by_source: { label: string; conversions: number; sessions: number }[];
}

function isOrganicChannel(channel: string | null): boolean {
  return !!channel && /organic/i.test(channel);
}

export async function getConversionsSummary(clientId: number, from: string, to: string): Promise<ConversionsSummary> {
  const { data, error } = await supabase
    .from("ga4_conversions")
    .select("source, channel, conversions, sessions, date")
    .eq("client_id", clientId)
    .gte("date", from)
    .lte("date", to);
  if (error) throw error;
  const rows = (data || []) as { source: string | null; channel: string | null; conversions: number; sessions: number }[];
  let total = 0;
  let organic = 0;
  let totalSessions = 0;
  const bySrc = new Map<string, { conversions: number; sessions: number }>();
  for (const r of rows) {
    total += r.conversions || 0;
    if (isOrganicChannel(r.channel)) organic += r.conversions || 0;
    totalSessions += r.sessions || 0;
    const label = r.channel || r.source || "לא ידוע";
    const cur = bySrc.get(label) || { conversions: 0, sessions: 0 };
    cur.conversions += r.conversions || 0;
    cur.sessions += r.sessions || 0;
    bySrc.set(label, cur);
  }
  const by_source = [...bySrc.entries()]
    .map(([label, v]) => ({ label, ...v }))
    .sort((a, b) => b.conversions - a.conversions)
    .slice(0, 8);
  return { total, organic, total_sessions: totalSessions, by_source };
}

// ===== GSC opportunity analyses (for the report) =====
export interface GscQueryStat { term: string; clicks: number; impressions: number; ctr: number; position: number }
export interface GscOpportunities {
  near_first_page: GscQueryStat[];                          // position 8-20 with real impressions
  low_ctr: (GscQueryStat & { expected_ctr: number })[];    // high impressions, CTR low FOR ITS POSITION
}

/** Rough organic CTR-by-position curve (0-1). CTR is only "low" relative to position. */
export function expectedCtr(pos: number): number {
  const t: Record<number, number> = { 1: 0.30, 2: 0.15, 3: 0.10, 4: 0.07, 5: 0.05, 6: 0.04, 7: 0.035, 8: 0.03, 9: 0.025, 10: 0.02 };
  const p = Math.round(pos);
  if (p <= 1) return 0.30;
  if (p >= 11) return 0.012;
  return t[p] ?? 0.02;
}

export async function getGscOpportunities(clientId: number, from: string, to: string): Promise<GscOpportunities> {
  const { data, error } = await supabase.rpc("gsc_query_opportunities", { p_client_id: clientId, p_from: from, p_to: to });
  if (error) throw error;
  const rows = (data || []) as GscQueryStat[];
  const near_first_page = rows
    .filter((r) => r.position >= 8 && r.position <= 20 && r.impressions >= 30)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 15);
  const low_ctr = rows
    .filter((r) => r.impressions >= 50 && r.ctr < expectedCtr(r.position) * 0.6)
    .map((r) => ({ ...r, expected_ctr: expectedCtr(r.position) }))
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 15);
  return { near_first_page, low_ctr };
}

// ===== Query map per page (cannibalization / content sharpening) =====
export interface PageMapEntry {
  page: string;
  primary: string;
  secondary: string[];
  clicks: number;
  impressions: number;
  position: number;
  ctr: number;
  action: string;
  cannibalized: boolean;
}
export interface CannibalTerm { term: string; pages: { page: string; impressions: number; position: number }[] }
export interface PageQueryMap { pages: PageMapEntry[]; cannibalization: CannibalTerm[] }

export async function getPageQueryMap(clientId: number, from: string, to: string): Promise<PageQueryMap> {
  const { data, error } = await supabase.rpc("gsc_page_query_map", { p_client_id: clientId, p_from: from, p_to: to });
  if (error) throw error;
  const rows = (data || []) as { page: string; term: string; clicks: number; impressions: number; ctr: number; position: number }[];

  // term -> pages (for cannibalization: one query ranking on several pages)
  const termPages = new Map<string, { page: string; impressions: number; position: number }[]>();
  for (const r of rows) {
    const arr = termPages.get(r.term) || [];
    arr.push({ page: r.page, impressions: r.impressions, position: r.position });
    termPages.set(r.term, arr);
  }
  const cannibalTerms = new Set<string>();
  const cannibalization: CannibalTerm[] = [];
  for (const [term, pages] of termPages) {
    const strong = pages.filter((p) => p.impressions >= 20);
    if (strong.length >= 2) {
      cannibalTerms.add(term);
      cannibalization.push({ term, pages: strong.sort((a, b) => b.impressions - a.impressions) });
    }
  }
  cannibalization.sort((a, b) => b.pages.reduce((s, p) => s + p.impressions, 0) - a.pages.reduce((s, p) => s + p.impressions, 0));

  // group by page
  const byPage = new Map<string, typeof rows>();
  for (const r of rows) {
    const arr = byPage.get(r.page) || [];
    arr.push(r);
    byPage.set(r.page, arr);
  }
  const pages: PageMapEntry[] = [];
  for (const [page, prows] of byPage) {
    const sorted = [...prows].sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
    const primary = sorted[0]?.term || "";
    const secondary = sorted.slice(1, 4).map((r) => r.term);
    let clicks = 0, impressions = 0, wPos = 0;
    for (const r of prows) { clicks += r.clicks; impressions += r.impressions; wPos += r.position * r.impressions; }
    const position = impressions > 0 ? Math.round((wPos / impressions) * 10) / 10 : 0;
    const ctr = impressions > 0 ? clicks / impressions : 0;
    const cannibalized = cannibalTerms.has(primary);
    let action: string;
    if (cannibalized) action = "קניבליזציה — כמה עמודים על אותו ביטוי, אחד ראשי";
    else if (position <= 3) action = "מדורג היטב — לשמר ולחזק";
    else if (position <= 10) action = "להרחיב תוכן סביב הביטוי המרכזי";
    else if (position <= 20) action = "פוטנציאל עלייה — שיפור תוכן/כותרות/קישורים פנימיים";
    else action = "לשפר משמעותית או לבדוק התאמת כוונת חיפוש";
    pages.push({ page, primary, secondary, clicks, impressions, position, ctr, action, cannibalized });
  }
  pages.sort((a, b) => b.impressions - a.impressions);
  return { pages: pages.slice(0, 30), cannibalization: cannibalization.slice(0, 15) };
}

/** Internal (team) SEO recommendations from the GSC opportunities — NOT the client report. */
export async function generateSeoRecommendations(clientId: number, from: string, to: string): Promise<{ recommendations: string }> {
  return await invokeFn("seo-recommendations", { client_id: clientId, from, to });
}

// ===== Agents: link prospecting + outreach + SEO tools =====
export type ProspectStatus = "new" | "approved" | "in_progress" | "done" | "rejected";
export type ProspectType = "directory" | "blog" | "forum" | "mention" | "local" | "other";

export interface LinkProspect {
  id: number;
  client_id: number;
  type: ProspectType;
  url: string;
  title: string | null;
  reason: string | null;
  suggested_action: string | null;
  contact: string | null;
  score: number;
  status: ProspectStatus;
  notes: string | null;
  created_at: string;
}

/** Kick off the research agent (runs in the background; poll the list for results). */
export async function runLinkProspector(clientId: number): Promise<{ started: boolean }> {
  return await invokeFn("link-prospector", { client_id: clientId });
}

/** Free-text preferences the prospecting agent always respects (learning). */
export async function updateClientLinkPrefs(clientId: number, prefs: string): Promise<void> {
  const { error } = await supabase.from("clients").update({ link_prefs: prefs }).eq("id", clientId);
  if (error) throw error;
}

export async function listLinkProspects(clientId: number): Promise<LinkProspect[]> {
  const { data, error } = await supabase
    .from("link_prospects")
    .select("*")
    .eq("client_id", clientId)
    .order("score", { ascending: false })
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function setProspectStatus(id: number, status: ProspectStatus): Promise<void> {
  const { error } = await supabase.from("link_prospects").update({ status }).eq("id", id);
  if (error) throw error;
}

export async function deleteProspect(id: number): Promise<void> {
  const { error } = await supabase.from("link_prospects").delete().eq("id", id);
  if (error) throw error;
}

const PROSPECT_TYPE_LABEL: Record<ProspectType, string> = {
  directory: "אינדקס עסקים", blog: "פוסט בבלוג", forum: "פורום", mention: "אזכור מותג", local: "רישום מקומי", other: "אחר",
};

/** Approve a prospect into the manual link bank + mark it done. */
export async function promoteProspectToBank(p: LinkProspect): Promise<void> {
  await createReportLink(p.client_id, { link_type: PROSPECT_TYPE_LABEL[p.type] || "אחר", url: p.url, notes: p.title || null });
  await setProspectStatus(p.id, "done");
}

/** Phase 2 — draft outreach for a prospect. */
export async function draftOutreach(prospectId: number): Promise<{ subject: string; body: string }> {
  return await invokeFn("outreach-draft", { prospect_id: prospectId });
}

// ===== Forum outreach (URL-specific link finding) =====
export interface ForumSite {
  id: number;
  client_id: number;
  url: string;
  name: string | null;
  max_pages: number;
  max_threads: number;
  active: boolean;
  last_scanned_at: string | null;
  last_scan_note: string | null;
  last_scan_found: number | null;
  parent_url: string | null;
  created_at: string;
}
export interface ForumLead {
  id: number;
  client_id: number;
  forum_site_id: number | null;
  thread_url: string;
  thread_title: string | null;
  question: string | null;
  suggested_reply: string | null;
  target_url: string | null;
  score: number;
  status: ProspectStatus;
  notes: string | null;
  created_at: string;
}

export async function listForumSites(clientId: number): Promise<ForumSite[]> {
  const { data, error } = await supabase.from("forum_sites").select("*")
    .eq("client_id", clientId).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}
export async function createForumSite(clientId: number, body: { url: string; name?: string | null; max_pages?: number; max_threads?: number }): Promise<ForumSite> {
  const { data, error } = await supabase.from("forum_sites")
    .insert({ client_id: clientId, ...body }).select().single();
  if (error) throw error;
  return data;
}
export async function updateForumSite(id: number, body: Partial<Pick<ForumSite, "url" | "name" | "max_pages" | "max_threads" | "active">>): Promise<void> {
  const { error } = await supabase.from("forum_sites").update(body).eq("id", id);
  if (error) throw error;
}
export async function deleteForumSite(id: number): Promise<void> {
  const { error } = await supabase.from("forum_sites").delete().eq("id", id);
  if (error) throw error;
}

/** Kick off the forum scan (runs in the background; poll the leads list for results). */
export async function runForumScan(clientId: number): Promise<{ started: boolean; remaining: number; note?: string }> {
  return await invokeFn("forum-scan", { client_id: clientId });
}

/** Discover sub-forums under a parent forum URL; add=true also registers them as sites. */
export async function discoverSubforums(clientId: number, url: string, add: boolean): Promise<{ found: { url: string; title: string }[]; added: number; note?: string }> {
  return await invokeFn("forum-discover", { client_id: clientId, url, add });
}

export async function listForumLeads(clientId: number): Promise<ForumLead[]> {
  const { data, error } = await supabase.from("forum_leads").select("*")
    .eq("client_id", clientId)
    .order("score", { ascending: false })
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}
export async function setForumLeadStatus(id: number, status: ProspectStatus): Promise<void> {
  const { error } = await supabase.from("forum_leads").update({ status }).eq("id", id);
  if (error) throw error;
}
export async function updateForumLead(id: number, body: Partial<Pick<ForumLead, "suggested_reply" | "target_url" | "notes" | "status">>): Promise<void> {
  const { error } = await supabase.from("forum_leads").update(body).eq("id", id);
  if (error) throw error;
}
export async function deleteForumLead(id: number): Promise<void> {
  const { error } = await supabase.from("forum_leads").delete().eq("id", id);
  if (error) throw error;
}

// ===== Global forum finder ("איתור קישורים גלובאלי"): one shared bank of forums scanned for all clients =====
export interface ForumFolder { id: number; name: string; url: string; active: boolean; last_discovered_at: string | null; created_at: string }
export interface ForumSub {
  id: number; folder_id: number; name: string; url: string; active: boolean;
  last_scanned_at: string | null; last_scan_threads: number | null; last_scan_found: number | null; last_scan_note: string | null;
}
export interface ForumScanNote { id: number; body: string; created_at: string }
export interface ForumScanRun {
  id: number; status: "running" | "done" | "stopped" | "error"; pages_per_sub: number; queue: number[]; current_sub_id: number | null;
  total: number; done_count: number; found: number; note: string | null; started_at: string; heartbeat_at: string; finished_at: string | null;
}
export interface GlobalForumLead extends ForumLead {
  folder_id: number | null; sub_id: number | null; folder_name: string | null; sub_name: string | null;
  match_reason: string | null; done_at: string | null; report_link_id: number | null;
}
export interface ForumGlobalCount { client_id: number; folder_id: number | null; folder_name: string | null; status: ProspectStatus; n: number }

export async function listForumFolders(): Promise<ForumFolder[]> {
  const { data, error } = await supabase.from("forum_folders").select("*").order("id");
  if (error) throw error;
  return data || [];
}
export async function createForumFolder(name: string, url: string): Promise<ForumFolder> {
  const { data, error } = await supabase.from("forum_folders").insert({ name, url }).select().single();
  if (error) throw error;
  return data;
}
export async function updateForumFolder(id: number, body: Partial<Pick<ForumFolder, "name" | "url" | "active">>): Promise<void> {
  const { error } = await supabase.from("forum_folders").update(body).eq("id", id);
  if (error) throw error;
}
/** Removes the folder (and its sub-forums) from future scans. Its opportunities and the links already logged stay. */
export async function deleteForumFolder(id: number): Promise<void> {
  const { error } = await supabase.from("forum_folders").delete().eq("id", id);
  if (error) throw error;
}
export async function listForumSubs(): Promise<ForumSub[]> {
  const { data, error } = await supabase.from("forum_subs").select("*").order("id").limit(5000);
  if (error) throw error;
  return data || [];
}
export async function createForumSub(folderId: number, name: string, url: string): Promise<void> {
  const { error } = await supabase.from("forum_subs").insert({ folder_id: folderId, name, url });
  if (error) throw error;
}
export async function updateForumSub(id: number, body: Partial<Pick<ForumSub, "name" | "url" | "active">>): Promise<void> {
  const { error } = await supabase.from("forum_subs").update(body).eq("id", id);
  if (error) throw error;
}
export async function deleteForumSub(id: number): Promise<void> {
  const { error } = await supabase.from("forum_subs").delete().eq("id", id);
  if (error) throw error;
}
export async function discoverForumFolder(folderId: number): Promise<{ found: number; added: number; note?: string }> {
  return await invokeFn("forum-global", { action: "discover", folder_id: folderId });
}
export async function startGlobalForumScan(pages: number): Promise<{ started: boolean; run_id: number; total: number; pages: number }> {
  return await invokeFn("forum-global", { action: "scan", pages });
}
export async function resumeGlobalForumScan(): Promise<void> { await invokeFn("forum-global", { action: "resume" }); }
export async function stopGlobalForumScan(): Promise<void> { await invokeFn("forum-global", { action: "stop" }); }
export async function latestForumScanRuns(): Promise<ForumScanRun[]> {
  const { data, error } = await supabase.from("forum_scan_runs").select("*").order("id", { ascending: false }).limit(5);
  if (error) throw error;
  return data || [];
}
export async function listForumScanNotes(): Promise<ForumScanNote[]> {
  const { data, error } = await supabase.from("forum_scan_notes").select("*").order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}
export async function addForumScanNote(body: string): Promise<void> {
  const { error } = await supabase.from("forum_scan_notes").insert({ body });
  if (error) throw error;
}
/** Turns one real reply of the team into an insight for the scanner — from a link to the message (+ the team's
 *  user name in that forum) or from a pasted question and reply. Nothing is saved: the team edits the text and saves it. */
export async function learnForumExample(p: ({ url: string; username: string } | { question: string; reply: string }) & { link?: string }): Promise<{ insight: string; question: string; reply: string; source: string; link?: string }> {
  return await invokeFn("forum-global", { action: "learn", ...p });
}
export async function deleteForumScanNote(id: number): Promise<void> {
  const { error } = await supabase.from("forum_scan_notes").delete().eq("id", id);
  if (error) throw error;
}
export async function forumGlobalCounts(): Promise<ForumGlobalCount[]> {
  const { data, error } = await supabase.rpc("forum_global_counts");
  if (error) throw error;
  return ((data || []) as any[]).map((r) => ({ ...r, n: Number(r.n) }));
}
/** A client's opportunities from the shared forums (all folders, including ones that were deleted since). */
export async function listGlobalForumLeads(clientId: number): Promise<GlobalForumLead[]> {
  const { data, error } = await supabase.from("forum_leads").select("*")
    .eq("client_id", clientId).not("folder_name", "is", null)
    .order("score", { ascending: false }).order("created_at", { ascending: false }).limit(2000);
  if (error) throw error;
  return data || [];
}
/** "בוצע": closes the opportunity and logs the link (type "פורום") in the client's manual links, in one transaction. */
export async function markGlobalForumLeadDone(id: number): Promise<void> {
  const { error } = await supabase.rpc("forum_lead_mark_done", { p_id: id });
  if (error) throw error;
}

/** Per-client guidance the forum agent always respects. */
export async function updateClientForumPrefs(clientId: number, prefs: string): Promise<void> {
  const { error } = await supabase.from("clients").update({ forum_prefs: prefs }).eq("id", clientId);
  if (error) throw error;
}

// ===== Unified recommendation engine =====
export type RecType = "title_meta" | "improve_page" | "add_keywords" | "new_content" | "cannibalization" | "internal_link" | "performance_drop" | "technical" | "site_structure";
export type RecStatus = "pending" | "applied" | "ignored" | "done";
export interface Recommendation {
  id: number;
  client_id: number;
  type: RecType;
  source: string | null;
  page: string | null;
  keyword: string | null;
  title: string;
  opportunity: string | null;
  whats_missing: string | null;
  action: string | null;
  potential: "high" | "medium" | "low";
  est_visits: number;
  effort: "low" | "medium" | "high";
  confidence: string;
  score: number;
  status: RecStatus;
  example: string | null;
  applied_note: string | null;
  applied_at: string | null;
  clicks_before: number | null;
  created_at: string;
  decision_id: number | null;
  rec_key: string | null;
  keywords: string[];
  brief: WritingGuide | null;
  approved_at: string | null;
  blog_post_id: number | null;
}

export async function generateRecommendations(clientId: number, months: 3 | 6 | 12): Promise<{ count: number; months: number }> {
  return await invokeFn("recommendations-generate", { client_id: clientId, months });
}
export async function listRecommendations(clientId: number): Promise<Recommendation[]> {
  const { data, error } = await supabase.from("recommendations").select("*").eq("client_id", clientId).order("score", { ascending: false });
  if (error) throw error;
  return data || [];
}
export async function generateRecExample(recId: number): Promise<{ example: string }> {
  return await invokeFn("recommendation-example", { rec_id: recId });
}
export async function applyRecommendation(recId: number, modification?: string): Promise<{ applied: boolean; note: string }> {
  return await invokeFn("recommendation-apply", { rec_id: recId, modification: modification || undefined });
}
export async function setRecommendationStatus(recId: number, status: RecStatus): Promise<void> {
  const patch: any = { status };
  if (status === "done" || status === "applied") patch.applied_at = new Date().toISOString();
  const { error } = await supabase.from("recommendations").update(patch).eq("id", recId);
  if (error) throw error;
}

// ===== Generic data uploads =====
export interface UploadedDataset {
  id: number; client_id: number; filename: string | null; source: string | null; data_type: string | null;
  date_from: string | null; date_to: string | null; row_count: number; mapping: Record<string, string> | null; created_at: string;
  kw_count: number | null; page_count: number | null; new_keywords: string[] | null; new_pages: string[] | null; period_label: string | null; storage_path: string | null;
}
export interface UploadPeriod { date_from: string | null; date_to: string | null; period_label: string | null }
export interface UploadDataResult { dataset_id: number; source: string; data_type: string; row_count: number; columns: Record<string, string>; date_from: string | null; date_to: string | null; routed_to?: string | null; kw_count?: number; page_count?: number; new_keywords?: string[]; new_pages?: string[] }
/** Uploads one file: the original goes to storage (so it can be downloaded/viewed again), then it is parsed. */
export async function uploadData(clientId: number, filename: string, content: string, period?: UploadPeriod): Promise<UploadDataResult> {
  let storage_path: string | null = null;
  try {
    const path = `${clientId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.csv`;
    const body = new Blob(["﻿" + content.replace(/^﻿/, "")], { type: "text/csv;charset=utf-8" });
    const { error } = await supabase.storage.from("uploads").upload(path, body, { contentType: "text/csv;charset=utf-8" });
    if (!error) storage_path = path;
  } catch { /* the data itself is still saved; only the original copy is missing */ }
  return await invokeFn("data-upload", { client_id: clientId, filename, content, storage_path, ...(period || {}) });
}
export async function updateDatasetPeriod(id: number, p: UploadPeriod): Promise<void> {
  const { error } = await supabase.from("uploaded_datasets").update(p).eq("id", id);
  if (error) throw error;
}
/** The file's content as CSV: the stored original, or (files uploaded before originals were kept) rebuilt from the saved rows. */
export async function getDatasetCsv(d: UploadedDataset): Promise<{ csv: string; rebuilt: boolean }> {
  if (d.storage_path) {
    const { data, error } = await supabase.storage.from("uploads").download(d.storage_path);
    if (!error && data) return { csv: (await data.text()).replace(/^﻿/, ""), rebuilt: false };
  }
  const rows: UploadedRow[] = [];
  for (let off = 0; off < 200000; off += 1000) {
    const { data, error } = await supabase.from("uploaded_rows").select("*").eq("dataset_id", d.id).order("id").range(off, off + 999);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const fields = ["page", "query", "keyword", "clicks", "impressions", "ctr", "position", "sessions", "conversions"] as const;
  const used = fields.filter((f) => rows.some((r) => r[f] != null));
  const head = used.map((f) => d.mapping?.[f] || f);
  const esc = (v: unknown) => { const t = v == null ? "" : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  return { csv: [head.map(esc).join(","), ...rows.map((r) => used.map((f) => esc(r[f])).join(","))].join("\n"), rebuilt: true };
}
export async function listDatasets(clientId: number): Promise<UploadedDataset[]> {
  const { data, error } = await supabase.from("uploaded_datasets").select("*").eq("client_id", clientId).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}
export interface UploadedRow {
  id: number; dataset_id: number; page: string | null; query: string | null; keyword: string | null;
  clicks: number | null; impressions: number | null; ctr: number | null; position: number | null;
  sessions: number | null; conversions: number | null;
}
export async function listUploadedRows(datasetId: number, limit = 50): Promise<UploadedRow[]> {
  const { data, error } = await supabase.from("uploaded_rows").select("*").eq("dataset_id", datasetId).limit(limit);
  if (error) throw error;
  return data || [];
}

export async function deleteDataset(id: number): Promise<void> {
  const { data: d } = await supabase.from("uploaded_datasets").select("storage_path").eq("id", id).maybeSingle();
  const { error } = await supabase.from("uploaded_datasets").delete().eq("id", id);
  if (error) throw error;
  if (d?.storage_path) await supabase.storage.from("uploads").remove([d.storage_path]);
}

/** Delete several uploaded files (and their rows + stored originals) at once. */
export async function deleteDatasets(ids: number[]): Promise<void> {
  if (!ids.length) return;
  const { data: ds, error: e1 } = await supabase.from("uploaded_datasets").select("id, storage_path").in("id", ids);
  if (e1) throw e1;
  const { error } = await supabase.from("uploaded_datasets").delete().in("id", ids);
  if (error) throw error;
  const paths = (ds || []).map((d) => d.storage_path).filter(Boolean) as string[];
  if (paths.length) await supabase.storage.from("uploads").remove(paths);
}

// ===== Site crawl =====
export interface CrawledPage {
  url: string; title: string | null; page_type: string | null; word_count: number | null;
  meta_description: string | null; h1: string | null; images_missing_alt: number | null;
  internal_links_out: number | null; last_full_crawl: string | null;
}
export async function runSiteCrawl(clientId: number): Promise<{ started: boolean }> {
  return await invokeFn("site-crawl", { client_id: clientId });
}
export async function listCrawledPages(clientId: number): Promise<CrawledPage[]> {
  const { data, error } = await supabase
    .from("pages")
    .select("url, title, page_type, word_count, meta_description, h1, images_missing_alt, internal_links_out, last_full_crawl")
    .eq("client_id", clientId)
    .not("last_full_crawl", "is", null);
  if (error) throw error;
  return (data || []) as CrawledPage[];
}

// ===== Impact tracking (computed from GSC history) =====
export interface ImpactRow {
  rec_id: string; kind?: string; page: string | null; title: string; applied_note: string | null; applied_at: string;
  clicks_before: number; clicks_now: number; impressions_before: number; impressions_now: number;
}
export async function getImpactStats(clientId: number): Promise<ImpactRow[]> {
  const { data, error } = await supabase.rpc("impact_stats", { p_client_id: clientId });
  if (error) throw error;
  return (data || []).map((r: any) => ({
    ...r,
    clicks_before: +r.clicks_before, clicks_now: +r.clicks_now,
    impressions_before: +r.impressions_before, impressions_now: +r.impressions_now,
  }));
}

export interface ImpactDiagnostics { has_google_token: boolean; has_gsc_property: boolean; gsc_metric_rows: number; actions_with_page: number }
/** Explain why the impact table is empty: which of the 4 preconditions for a client are met. */
export async function getImpactDiagnostics(clientId: number): Promise<ImpactDiagnostics> {
  const { data, error } = await supabase.rpc("impact_diagnostics", { p_client_id: clientId });
  if (error) throw error;
  const r = (Array.isArray(data) ? data[0] : data) || {};
  return {
    has_google_token: !!r.has_google_token,
    has_gsc_property: !!r.has_gsc_property,
    gsc_metric_rows: Number(r.gsc_metric_rows || 0),
    actions_with_page: Number(r.actions_with_page || 0),
  };
}

// ===== Activity log (what was done) — for the annual client report =====
export interface ActivityEntry {
  id: string; date: string | null; area: string; title: string; page: string | null; note: string | null;
  kind: "recommendation" | "audit" | "task";
  clicks_before?: number; clicks_now?: number; impressions_before?: number; impressions_now?: number;
}
const REC_AREA: Record<string, string> = {
  title_meta: "תוכן על-עמודי", improve_page: "תוכן על-עמודי", add_keywords: "תוכן על-עמודי",
  new_content: "תוכן חדש", internal_link: "קישורים פנימיים", cannibalization: "קניבליזציה",
  performance_drop: "שחזור ביצועים", technical: "טכני",
};
const PILLAR_AREA: Record<string, string> = {
  technical: "תשתית טכנית", speed: "מהירות", content: "תוכן על-עמודי", traffic: "הרחבת תנועה",
  authority: "סמכות וקישורים", conversions: "המרות ו-UX",
};

/** Unified log of everything done (applied recs, applied audit fixes, completed manual tasks).
 * #2: pass from/to (YYYY-MM-DD) to keep only actions whose done-date falls in that range
 * (a month "folder"); dateless actions are kept so nothing is silently dropped. */
export async function getActivityLog(clientId: number, from?: string, to?: string): Promise<ActivityEntry[]> {
  const [recsR, auditsR, tasksR, impact] = await Promise.all([
    supabase.from("recommendations").select("id, type, title, page, applied_note, applied_at").eq("client_id", clientId).in("status", ["applied", "done"]),
    supabase.from("audit_issues").select("id, issue, page, applied_note, created_at").eq("client_id", clientId).eq("status", "applied"),
    supabase.from("tasks").select("*").eq("client_id", clientId).eq("status", "done"),
    getImpactStats(clientId).catch(() => [] as ImpactRow[]),
  ]);
  if (recsR.error) throw recsR.error;
  const impByRec = new Map<string, ImpactRow>((impact || []).map((r) => [r.rec_id, r]));
  const out: ActivityEntry[] = [];

  for (const r of recsR.data || []) {
    const im = impByRec.get(String(r.id));
    out.push({
      id: `rec:${r.id}`, date: r.applied_at, area: REC_AREA[r.type] || "תוכן", title: r.title, page: r.page, note: r.applied_note,
      kind: "recommendation",
      clicks_before: im?.clicks_before, clicks_now: im?.clicks_now, impressions_before: im?.impressions_before, impressions_now: im?.impressions_now,
    });
  }
  for (const a of auditsR.data || []) {
    out.push({ id: `audit:${a.id}`, date: a.created_at, area: "אודיט טכני", title: a.issue, page: a.page, note: a.applied_note, kind: "audit" });
  }
  for (const t of tasksR.data || []) {
    if (t.source_type === "recommendation" || t.source_type === "audit") continue; // covered above
    out.push({ id: `task:${t.id}`, date: t.done_at || t.due_date, area: PILLAR_AREA[t.category || ""] || "משימה", title: t.title, page: t.page_url, note: t.note, kind: "task" });
  }
  const sorted = out.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  if (from && to) return sorted.filter((e) => { if (!e.date) return true; const d = e.date.slice(0, 10); return d >= from && d <= to; });
  return sorted;
}

// ===== All-pages master =====
export interface PageStat { page: string; clicks: number; impressions: number; ctr: number; position: number }
export async function getPageStats(clientId: number, from: string, to: string): Promise<PageStat[]> {
  const { data, error } = await supabase.rpc("gsc_page_stats", { p_client_id: clientId, p_from: from, p_to: to });
  if (error) throw error;
  return (data || []) as PageStat[];
}

// ===== #3: Keyword/page structure (target map) — "אופטימיזציית מבנה ומילות מפתח" =====
export interface KeywordTarget { id: number; keyword: string; page_url: string | null; is_primary: boolean; intent: string; status: string; notes: string | null }
export interface KwPageRow { page: string; term: string; clicks: number; impressions: number; ctr: number; position: number }

/** The full keyword × page data of exactly this range, straight from Search Console (the per-day detail the system
 *  keeps is missing many rows). Fetched at most once every 12 hours per range; `force` fetches now. */
export async function ensureGscRange(clientId: number, from: string, to: string, force = false): Promise<{ fetched: boolean; fetched_at: string | null; rows: number }> {
  const { data } = await supabase.from("gsc_range_fetches").select("fetched_at, row_count").eq("client_id", clientId).eq("date_from", from).eq("date_to", to).maybeSingle();
  if (data && !force && Date.now() - new Date(data.fetched_at).getTime() < 12 * 3600000) return { fetched: false, fetched_at: data.fetched_at, rows: data.row_count };
  const r = await invokeFn("gsc-sync", { client_id: clientId, from, to, mode: "range" });
  return r.stored ? { fetched: true, fetched_at: new Date().toISOString(), rows: r.rows } : { fetched: false, fetched_at: data?.fetched_at ?? null, rows: data?.row_count ?? 0 };
}
/** GSC page↔query map (which keyword ranks on which page) for the full-picture view. */
export async function getKeywordPageMap(clientId: number, from: string, to: string, minImpr = 10): Promise<KwPageRow[]> {
  // Read in pages: one request returns at most 1,000 rows, and a site can have more keyword × page pairs than that.
  const data: any[] = [];
  for (let off = 0; off < 5000; off += 1000) {
    const { data: part, error } = await supabase.rpc("gsc_page_query_map", { p_client_id: clientId, p_from: from, p_to: to, p_min_impr: minImpr }).range(off, off + 999);
    if (error) throw error;
    data.push(...(part || []));
    if (!part || part.length < 1000) break;
  }
  return (data || []).map((r: any) => ({ page: r.page, term: r.term, clicks: Number(r.clicks || 0), impressions: Number(r.impressions || 0), ctr: Number(r.ctr || 0), position: Number(r.position || 0) }));
}
/** Every keyword from every uploaded file (max across files). */
export interface UploadedKeyword { term: string; impressions: number; clicks: number; position: number | null; files: string[]; first_uploaded: string }
export async function getUploadedKeywords(clientId: number): Promise<UploadedKeyword[]> {
  const { data, error } = await supabase.rpc("uploaded_keywords", { p_client_id: clientId });
  if (error) throw error;
  return (data || []).map((r: any) => ({ term: String(r.term).trim(), impressions: Number(r.impressions || 0), clicks: Number(r.clicks || 0), position: r.position == null ? null : Number(r.position), files: r.files || [], first_uploaded: r.first_uploaded }));
}
/** Keywords the team removed as irrelevant (hidden in the structure tab and the AI analysis; restorable). */
export async function listExcludedKeywords(clientId: number): Promise<{ id: number; keyword: string; created_at: string }[]> {
  const { data, error } = await supabase.from("excluded_keywords").select("id, keyword, created_at").eq("client_id", clientId).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}
export async function excludeKeywords(clientId: number, keywords: string[]): Promise<void> {
  const { error } = await supabase.from("excluded_keywords").upsert(keywords.map((k) => ({ client_id: clientId, keyword: k.trim().toLowerCase() })), { onConflict: "client_id,keyword", ignoreDuplicates: true });
  if (error) throw error;
}
export async function restoreExcludedKeywords(ids: number[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 200) {
    const { error } = await supabase.from("excluded_keywords").delete().in("id", ids.slice(i, i + 200));
    if (error) throw error;
  }
}
export async function restoreExcludedKeyword(id: number): Promise<void> {
  const { error } = await supabase.from("excluded_keywords").delete().eq("id", id);
  if (error) throw error;
}
/** New-keyword tracking for the structure tab: unacknowledged = new (light purple). */
export async function listSeenKeywords(clientId: number): Promise<{ keyword: string; first_seen: string; acknowledged_at: string | null }[]> {
  const out: { keyword: string; first_seen: string; acknowledged_at: string | null }[] = [];
  for (let off = 0; off < 100000; off += 1000) {
    const { data, error } = await supabase.from("kw_seen").select("keyword, first_seen, acknowledged_at").eq("client_id", clientId).range(off, off + 999);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}
export async function registerSeenKeywords(clientId: number, keywords: string[]): Promise<void> {
  for (let i = 0; i < keywords.length; i += 500) {
    const { error } = await supabase.from("kw_seen").upsert(keywords.slice(i, i + 500).map((k) => ({ client_id: clientId, keyword: k.trim().toLowerCase() })), { onConflict: "client_id,keyword", ignoreDuplicates: true });
    if (error) throw error;
  }
}
export async function acknowledgeNewKeywords(clientId: number): Promise<void> {
  const { error } = await supabase.from("kw_seen").update({ acknowledged_at: new Date().toISOString() }).eq("client_id", clientId).is("acknowledged_at", null);
  if (error) throw error;
}
export async function listKeywordTargets(clientId: number): Promise<KeywordTarget[]> {
  const { data, error } = await supabase.from("keyword_targets").select("*").eq("client_id", clientId).order("keyword");
  if (error) throw error;
  return (data || []) as KeywordTarget[];
}
export async function upsertKeywordTarget(clientId: number, t: { keyword: string; page_url?: string | null; is_primary?: boolean; intent?: string; status?: string; notes?: string | null }): Promise<void> {
  const row = { client_id: clientId, keyword: t.keyword, page_url: t.page_url ?? null, is_primary: t.is_primary ?? true, intent: t.intent || (t.page_url ? "strengthen" : "new_page"), status: t.status || "active", notes: t.notes ?? null, updated_at: new Date().toISOString() };
  const { error } = await supabase.from("keyword_targets").upsert(row, { onConflict: "client_id,keyword" });
  if (error) throw error;
}
export async function deleteKeywordTarget(id: number): Promise<void> {
  const { error } = await supabase.from("keyword_targets").delete().eq("id", id);
  if (error) throw error;
}

// --- Part 2: secondary keywords attached to a page ("עמודי יעד וביטויי משנה") ---
export interface PageKeyword { id: number; client_id: number; page_url: string; keyword: string; role: string; created_at: string }
export async function listPageKeywords(clientId: number): Promise<PageKeyword[]> {
  const { data, error } = await supabase.from("page_keywords").select("*").eq("client_id", clientId);
  if (error) throw error;
  return (data || []) as PageKeyword[];
}
export async function addPageKeyword(clientId: number, pageUrl: string, keyword: string, role = "secondary"): Promise<void> {
  const { error } = await supabase.from("page_keywords").upsert({ client_id: clientId, page_url: pageUrl, keyword, role }, { onConflict: "client_id,page_url,keyword" });
  if (error) throw error;
}
export async function deletePageKeyword(id: number): Promise<void> {
  const { error } = await supabase.from("page_keywords").delete().eq("id", id);
  if (error) throw error;
}
/** "שים כרגע בצד" — set a keyword aside with no page decision yet. */
export async function parkKeyword(clientId: number, keyword: string): Promise<void> {
  await upsertKeywordTarget(clientId, { keyword, page_url: null, intent: "strengthen", status: "parked" });
}
/** Move / attach a keyword to a specific target page ("העבר לעמוד אחר"). */
export async function moveKeywordToPage(clientId: number, keyword: string, pageUrl: string): Promise<void> {
  await upsertKeywordTarget(clientId, { keyword, page_url: pageUrl, intent: "strengthen", status: "active" });
}
/** "דורש עמוד חדש" — mark a keyword as needing its own new page. */
export async function markKeywordNewPage(clientId: number, keyword: string): Promise<void> {
  await upsertKeywordTarget(clientId, { keyword, page_url: null, intent: "new_page", status: "active" });
}

// --- Part 3: user-intent & page analysis ("כוונת המשתמש") ---
export interface PageIntent {
  id: number; client_id: number; page_url: string;
  intent_analysis: string | null; page_analysis: string | null; conclusions: string | null;
  quality_score: number | null; primary_keywords: string[] | null; secondary_keywords: string[] | null;
  saved_summary: string | null; created_at: string; updated_at: string;
}
export async function listPageIntent(clientId: number): Promise<PageIntent[]> {
  const { data, error } = await supabase.from("page_intent").select("*").eq("client_id", clientId);
  if (error) throw error;
  return (data || []) as PageIntent[];
}
export async function savePageIntent(clientId: number, pageUrl: string, body: Partial<Omit<PageIntent, "id" | "client_id" | "page_url" | "created_at" | "updated_at">>): Promise<void> {
  const { error } = await supabase.from("page_intent").upsert(
    { client_id: clientId, page_url: pageUrl, ...body, updated_at: new Date().toISOString() },
    { onConflict: "client_id,page_url" },
  );
  if (error) throw error;
}
export interface IntentAnalysisResult { intent_analysis?: string; page_analysis?: string; conclusions?: string; quality_score?: number | null; title?: string; meta_description?: string; fetched?: boolean; source?: string; answer?: string }
export async function analyzePageIntent(clientId: number, params: {
  page_url: string; action: "intent" | "page" | "consult";
  primary_keywords?: string[]; secondary_keywords?: string[];
  intent_analysis?: string; page_analysis?: string; conclusions?: string; question?: string;
}): Promise<IntentAnalysisResult> {
  return await invokeFn("page-intent", { client_id: clientId, ...params });
}

// Phase 3 — SEO tools
export type AuditSeverity = "high" | "medium" | "low";
export type AuditStatus = "pending" | "applied" | "rejected";
export interface AuditIssueRow {
  id: number;
  client_id: number;
  page: string;
  issue: string;
  fix: string;
  severity: AuditSeverity;
  status: AuditStatus;
  applied_note: string | null;
  created_at: string;
}

/** Run the audit — it persists the findings and returns a summary. */
export async function runSeoAudit(clientId: number): Promise<{ summary: string; count: number; pages_checked: number }> {
  return await invokeFn("seo-audit", { client_id: clientId });
}

/** Persisted audit findings (survive refresh; each keeps its status until acted on). */
export async function listAuditIssues(clientId: number): Promise<AuditIssueRow[]> {
  const { data, error } = await supabase.from("audit_issues").select("*").eq("client_id", clientId).order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

/** Apply a fix (optionally with a user modification). Reversible via WP revisions. */
export async function applyAuditFix(issueId: number, modification?: string): Promise<{ applied: boolean; target: string; note: string }> {
  return await invokeFn("audit-fix", { issue_id: issueId, modification: modification || undefined });
}

export async function rejectAuditIssue(id: number): Promise<void> {
  const { error } = await supabase.from("audit_issues").update({ status: "rejected" }).eq("id", id);
  if (error) throw error;
}

export async function resetAuditIssue(id: number): Promise<void> {
  const { error } = await supabase.from("audit_issues").update({ status: "pending", applied_note: null }).eq("id", id);
  if (error) throw error;
}

export async function setAuditStatus(id: number, status: "pending" | "applied" | "rejected", note?: string): Promise<void> {
  const patch: any = { status };
  if (note !== undefined) patch.applied_note = note;
  const { error } = await supabase.from("audit_issues").update(patch).eq("id", id);
  if (error) throw error;
}

// ===== EEAT / relevance analyzer =====
export interface EeatScore { score: number; note: string }
export interface EeatResult {
  page_url: string; keyword: string; title: string; h1: string; meta_description: string;
  overall_score: number;
  relevance: { score: number; verdict: string };
  direct_answer: { answers_directly: boolean; early: boolean; explanation: string; suggested_snippet: string };
  eeat: { experience: EeatScore; expertise: EeatScore; authoritativeness: EeatScore; trust: EeatScore };
  fixes: string[];
}
export async function analyzeEeat(clientId: number, pageUrl: string, keyword: string): Promise<EeatResult> {
  return await invokeFn("eeat-analyze", { client_id: clientId, page_url: pageUrl, keyword });
}
/** Push the analyzer's fixes into the recommendation engine (→ flows to tasks + impact). */
export async function addFixesAsRecommendations(clientId: number, pageUrl: string, keyword: string, fixes: string[]): Promise<number> {
  const rows = fixes.map((f) => ({
    client_id: clientId, type: "improve_page", page: pageUrl, keyword,
    title: f.slice(0, 200), action: f, opportunity: `EEAT/רלוונטיות: ${keyword}`,
    potential: "medium", status: "pending", source: "eeat",
  }));
  const { data, error } = await supabase.from("recommendations").insert(rows).select("id");
  if (error) throw error;
  return data?.length || 0;
}

// ===== Auto-blog (WordPress) =====
export interface ClientWordpress {
  client_id: number;
  site_url: string;
  username: string;
  mode: "publish" | "draft";
  enabled: boolean;
  require_approval: boolean;
  blog_instructions: string | null;
  last_published_at: string | null;
  bridge_enabled: boolean;
  created_at: string;
}
export interface BlogPost {
  id: number;
  rec_id: number | null;
  brief: WritingGuide | null;
  word_count: number | null;
  target_url: string | null;
  client_id: number;
  title: string;
  keyword: string | null;
  reason: string | null;
  wp_post_id: number | null;
  url: string | null;
  status: string | null;
  error: string | null;
  sources: string[] | null;
  created_at: string;
}

/** Read the WP connection WITHOUT the app password. */
export async function getWordpress(clientId: number): Promise<ClientWordpress | null> {
  const { data, error } = await supabase
    .from("client_wordpress")
    .select("client_id, site_url, username, mode, enabled, require_approval, blog_instructions, last_published_at, bridge_enabled, created_at")
    .eq("client_id", clientId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function connectWordpress(
  clientId: number,
  body: { site_url: string; username: string; app_password: string; mode: "publish" | "draft"; enabled?: boolean },
): Promise<{ ok: boolean; wp_user: string; site: string }> {
  return await invokeFn("wp-connect", { client_id: clientId, ...body });
}

export async function updateWordpressSettings(clientId: number, patch: { mode?: "publish" | "draft"; enabled?: boolean; require_approval?: boolean; blog_instructions?: string; bridge_secret?: string; bridge_enabled?: boolean }): Promise<void> {
  const { error } = await supabase.from("client_wordpress").update(patch).eq("client_id", clientId);
  if (error) throw error;
}

/** Semi-auto step 1: propose a topic + rationale (no article written yet). */
export async function proposeBlog(clientId: number): Promise<{ keyword: string; title: string; reason: string }> {
  return await invokeFn("blog-propose", { client_id: clientId });
}

/** Semi-auto step 2: approve a proposal → write & publish it. */
export async function approveBlogProposal(proposalId: number, modification?: string, internalLinks?: InternalLink[]): Promise<{ title: string; url: string; status: string; keyword: string }> {
  return await invokeLongFn("blog-approve", { proposal_id: proposalId, modification: modification || undefined, internal_links: internalLinks && internalLinks.length ? internalLinks : undefined });
}

export async function rejectBlogProposal(id: number): Promise<void> {
  const { error } = await supabase.from("blog_posts").update({ status: "rejected" }).eq("id", id);
  if (error) throw error;
}

/** Mark a blog proposal as done manually (handled outside the system). */
export async function setBlogPostDone(id: number): Promise<void> {
  const { error } = await supabase.from("blog_posts").update({ status: "done" }).eq("id", id);
  if (error) throw error;
}

export async function deleteBlogPost(id: number): Promise<void> {
  const { error } = await supabase.from("blog_posts").delete().eq("id", id);
  if (error) throw error;
}

export async function disconnectWordpress(clientId: number): Promise<void> {
  const { error } = await supabase.from("client_wordpress").delete().eq("client_id", clientId);
  if (error) throw error;
}

export async function publishBlogNow(clientId: number): Promise<{ title: string; url: string; status: string; keyword: string }> {
  return await invokeLongFn("blog-publish", { client_id: clientId });
}

/** Generate a SAMPLE article draft (no publishing). Returns the title + a preview. */
export interface InternalLink { url: string; anchor?: string }

export async function sampleBlog(clientId: number, keyword?: string, sources?: string[], modification?: string, internalLinks?: InternalLink[], proposalId?: number): Promise<{ title: string; keyword: string; preview?: string; body?: string; excerpt?: string; image?: boolean }> {
  return await invokeLongFn("blog-publish", { client_id: clientId, dry_run: true, keyword: keyword || undefined, sources: sources && sources.length ? sources : undefined, modification: modification || undefined, internal_links: internalLinks && internalLinks.length ? internalLinks : undefined, proposal_id: proposalId || undefined });
}

/** #1a: publish an article the team edited manually (exact title/body), without regenerating. */
export async function publishEditedBlog(clientId: number, f: { title: string; html: string; excerpt?: string; keyword?: string; proposalId?: number }): Promise<{ title: string; url: string; status: string; keyword: string }> {
  return await invokeFn("blog-publish-edited", { client_id: clientId, title: f.title, html: f.html, excerpt: f.excerpt || undefined, keyword: f.keyword || undefined, proposal_id: f.proposalId || undefined });
}

/** #4b: revert a published/history article back to a pending proposal — SYSTEM ONLY.
 * Does NOT touch the live WordPress post (per the user's choice). */
export async function revertBlogPost(id: number): Promise<void> {
  const { error } = await supabase.from("blog_posts").update({ status: "proposed", wp_post_id: null, url: null, error: null }).eq("id", id);
  if (error) throw error;
}

/** #1b: the client's known site pages (from GSC), most-visible first, for the internal-links picker. */
export async function listClientPages(clientId: number): Promise<{ page: string; impressions: number; clicks: number }[]> {
  const { data, error } = await supabase.rpc("client_pages", { p_client_id: clientId });
  if (error) throw error;
  return (data || []).map((r: any) => ({ page: r.page, impressions: Number(r.impressions || 0), clicks: Number(r.clicks || 0) }));
}

/** Save the reference source URLs the writer must use for a specific proposal. */
export async function setBlogProposalSources(id: number, sources: string[]): Promise<void> {
  const { error } = await supabase.from("blog_posts").update({ sources }).eq("id", id);
  if (error) throw error;
}

export async function listBlogPosts(clientId: number): Promise<BlogPost[]> {
  const { data, error } = await supabase.from("blog_posts").select("*").eq("client_id", clientId).order("created_at", { ascending: false }).limit(50);
  if (error) throw error;
  return data || [];
}

/** #4a: user-controlled folders for the blog history (name + date range). */
export interface BlogFolder {
  id: number;
  client_id: number;
  name: string;
  date_from: string | null; // YYYY-MM-DD
  date_to: string | null;   // YYYY-MM-DD
  created_at: string;
}

export async function listBlogFolders(clientId: number): Promise<BlogFolder[]> {
  const { data, error } = await supabase.from("blog_folders").select("*").eq("client_id", clientId).order("date_from", { ascending: false, nullsFirst: false });
  if (error) throw error;
  return data || [];
}

export async function createBlogFolder(clientId: number, name: string, dateFrom: string | null, dateTo: string | null): Promise<BlogFolder> {
  const { data, error } = await supabase.from("blog_folders").insert({ client_id: clientId, name, date_from: dateFrom, date_to: dateTo }).select().single();
  if (error) throw error;
  return data;
}

export async function updateBlogFolder(id: number, patch: { name?: string; date_from?: string | null; date_to?: string | null }): Promise<void> {
  const { error } = await supabase.from("blog_folders").update(patch).eq("id", id);
  if (error) throw error;
}

export async function deleteBlogFolder(id: number): Promise<void> {
  const { error } = await supabase.from("blog_folders").delete().eq("id", id);
  if (error) throw error;
}

export interface ContentBrief {
  keyword: string;
  suggested_title: string;
  search_intent: string;
  outline: string[];
  questions: string[];
  entities: string[];
  internal_links: string;
  word_count: string;
  notes: string;
}
export async function generateContentBrief(clientId: number, keyword: string): Promise<ContentBrief> {
  return await invokeFn("content-brief", { client_id: clientId, keyword });
}

/**
 * Sync GSC + GA4 for an exact period so the report reflects real, current numbers.
 * Best-effort per source — one failing shouldn't block the other.
 */
export async function syncReportPeriod(clientId: number, from: string, to: string): Promise<{ gsc?: string; ga4?: string }> {
  const result: { gsc?: string; ga4?: string } = {};
  const [gsc, ga4] = await Promise.allSettled([
    invokeFn("gsc-sync", { client_id: clientId, from, to }),
    invokeFn("ga4-sync", { client_id: clientId, from, to }),
  ]);
  if (gsc.status === "rejected") result.gsc = (gsc.reason as Error)?.message || "שגיאת GSC";
  if (ga4.status === "rejected") result.ga4 = (ga4.reason as Error)?.message || "שגיאת GA4";
  return result;
}

// GA4 daily totals for charts (organic only — server-side filtered already)
export async function ga4Daily(clientId: number, from?: string, to?: string): Promise<{ date: string; sessions: number; users: number }[]> {
  let q = supabase
    .from("ga4_metrics")
    .select("date, sessions, total_users")
    .eq("client_id", clientId);
  if (from) q = q.gte("date", from);
  if (to) q = q.lte("date", to);
  const { data, error } = await q;
  if (error) throw error;
  // Aggregate client-side per date
  const agg = new Map<string, { sessions: number; users: number }>();
  for (const r of data || []) {
    const cur = agg.get(r.date) || { sessions: 0, users: 0 };
    cur.sessions += r.sessions || 0;
    cur.users += r.total_users || 0;
    agg.set(r.date, cur);
  }
  return [...agg.entries()].map(([date, v]) => ({ date, ...v })).sort((a, b) => a.date.localeCompare(b.date));
}

export interface RankBuckets { top3: number; top10: number; top30: number; top100: number; unranked: number; total: number }
export async function zefoRankBuckets(clientId: number): Promise<RankBuckets | null> {
  const { data, error } = await supabase.from("zefo_rank_buckets").select("*").eq("client_id", clientId).maybeSingle();
  if (error) throw error;
  return data;
}

// ===== Tasks =====
export async function listTasks(clientId: number): Promise<Task[]> {
  const { data, error } = await supabase
    .from("tasks")
    .select("*")
    .eq("client_id", clientId)
    .order("status", { ascending: true })
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function createTask(
  clientId: number,
  title: string,
  details?: string | null,
  priority?: Task["priority"],
): Promise<Task> {
  const { data, error } = await supabase
    .from("tasks")
    .insert({ client_id: clientId, title, details: details ?? null, priority: priority ?? null, source: "manual", status: "open" })
    .select()
    .single();
  if (error) throw error;
  return data;
}

/** Log a task that was already completed (flows into the activity log + reports). */
export async function createCompletedTask(
  clientId: number,
  body: { title: string; note?: string | null; page_url?: string | null; done_on?: string | null },
): Promise<Task> {
  const done_at = body.done_on ? new Date(body.done_on + "T12:00:00").toISOString() : new Date().toISOString();
  const { data, error } = await supabase.from("tasks")
    .insert({ client_id: clientId, title: body.title, note: body.note || null, page_url: body.page_url || null, source: "manual", status: "done", done_at })
    .select().single();
  if (error) throw error;
  return data;
}

export async function setTaskDone(id: number, done: boolean): Promise<void> {
  const { error } = await supabase
    .from("tasks")
    .update({ status: done ? "done" : "open", done_at: done ? new Date().toISOString() : null })
    .eq("id", id);
  if (error) throw error;
}

export async function deleteTask(id: number): Promise<void> {
  const { error } = await supabase.from("tasks").delete().eq("id", id);
  if (error) throw error;
}

export async function bulkCreateTasks(clientId: number, titles: string[]): Promise<number> {
  if (titles.length === 0) return 0;
  const rows = titles.map((title) => ({ client_id: clientId, title, source: "upload", status: "open" }));
  const { data, error } = await supabase.from("tasks").insert(rows).select("id");
  if (error) throw error;
  return data?.length || 0;
}

export async function suggestTasks(clientId: number): Promise<{ created: number; tasks: Task[] }> {
  return await invokeFn("tasks-suggest", { client_id: clientId });
}

/** Build the strategic 3-month plan (pillars + subtasks) from all the system's data. */
export async function generateWorkPlan(clientId: number): Promise<{ created: number; pillars: number; note?: string }> {
  return await invokeFn("work-plan", { client_id: clientId });
}

/** Generate step-by-step guidance for a manual subtask (stores it + marks done). */
export async function guideTask(taskId: number): Promise<{ note: string }> {
  return await invokeFn("task-guide", { task_id: taskId });
}

/** Preview (read-only): a draft text to review, or detailed how-to steps. Changes nothing. */
export async function previewTask(taskId: number): Promise<{ mode: "draft" | "guidance"; text: string }> {
  return await invokeFn("task-preview", { task_id: taskId });
}

export async function setTaskStatus(id: number, status: TaskStatus, note?: string): Promise<void> {
  const patch: any = { status, done_at: status === "done" ? new Date().toISOString() : null };
  if (note !== undefined) patch.note = note;
  const { error } = await supabase.from("tasks").update(patch).eq("id", id);
  if (error) throw error;
}

// ===== Suggestions (הצעות ייעול) — a single shared board across the whole team =====
export async function listSuggestions(): Promise<Suggestion[]> {
  const { data, error } = await supabase
    .from("suggestions")
    .select("*, comments:suggestion_comments(id, suggestion_id, author, body, created_at)")
    .order("created_at", { ascending: false });
  if (error) throw error;
  // Sort each suggestion's comments oldest-first for a natural thread order.
  return (data || []).map((s: any) => ({
    ...s,
    comments: (s.comments || []).sort((a: SuggestionComment, b: SuggestionComment) =>
      a.created_at.localeCompare(b.created_at),
    ),
  }));
}

/** Edit a suggestion's body text. */
export async function updateSuggestion(id: number, body: string): Promise<void> {
  const { error } = await supabase.from("suggestions").update({ body: body.trim() || null }).eq("id", id);
  if (error) throw error;
}

/** Set workflow status (open / in_progress / done). Stamps done_at on 'done'. */
export async function setSuggestionStatus(id: number, status: SuggestionStatus): Promise<void> {
  const { error } = await supabase
    .from("suggestions")
    .update({ status, done_at: status === "done" ? new Date().toISOString() : null })
    .eq("id", id);
  if (error) throw error;
}

// --- Comments ---
export async function addSuggestionComment(
  suggestionId: number,
  author: "moshe" | "mordechai",
  body: string,
): Promise<SuggestionComment> {
  const { data, error } = await supabase
    .from("suggestion_comments")
    .insert({ suggestion_id: suggestionId, author, body: body.trim() })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function updateSuggestionComment(id: number, body: string): Promise<void> {
  const { error } = await supabase.from("suggestion_comments").update({ body: body.trim() }).eq("id", id);
  if (error) throw error;
}

export async function deleteSuggestionComment(id: number): Promise<void> {
  const { error } = await supabase.from("suggestion_comments").delete().eq("id", id);
  if (error) throw error;
}

export async function createSuggestion(
  author: "moshe" | "mordechai",
  body: string | null,
  files: File[],
): Promise<Suggestion> {
  const attachments: SuggestionAttachment[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const path = `global/${Date.now()}_${i}_${file.name.replace(/[^\w.\-]+/g, "_")}`;
    const { error: upErr } = await supabase.storage.from("suggestions").upload(path, file);
    if (upErr) throw upErr;
    attachments.push({ name: file.name, path, type: file.type, size: file.size });
  }
  const trimmed = (body ?? "").trim();
  const { data, error } = await supabase
    .from("suggestions")
    .insert({ author, body: trimmed || null, attachments })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function deleteSuggestion(s: Suggestion): Promise<void> {
  if (s.attachments && s.attachments.length > 0) {
    await supabase.storage.from("suggestions").remove(s.attachments.map((a) => a.path));
  }
  const { error } = await supabase.from("suggestions").delete().eq("id", s.id);
  if (error) throw error;
}

export async function suggestionFileUrl(path: string): Promise<string> {
  const { data, error } = await supabase.storage.from("suggestions").createSignedUrl(path, 3600);
  if (error) throw error;
  return data.signedUrl;
}

// ===== Dashboard KPIs =====
export interface DashboardData {
  client: Client;
  stats: {
    keyword_count: number;
    page_count: number;
    pages_with_faq: number;
    gsc_clicks: number;
    gsc_impressions: number;
    avg_position: number;
  };
  top_keywords: { id: number; term: string; monthly_searches: number; competition: string | null }[];
  top_pages: { url: string; clicks: number }[];
  top_zefo_keywords: { zefo_keyword_id: number; keyword: string; ranking: number | null; previous_ranking: number | null }[];
  conversions: {
    total: number;
    total_sessions: number;
    by_source: { label: string; conversions: number; sessions: number }[];
  };
}

export async function getDashboard(clientId: number): Promise<DashboardData> {
  const [{ data: client }, { data: stats }, { data: topKw }, { data: gscRows }, { data: zefoRows }, { data: convRows }] = await Promise.all([
    supabase.from("clients").select("*").eq("id", clientId).maybeSingle(),
    supabase.from("client_stats").select("*").eq("client_id", clientId).maybeSingle(),
    supabase
      .from("keywords")
      .select("id, term, monthly_searches, competition")
      .eq("client_id", clientId)
      .order("monthly_searches", { ascending: false })
      .limit(10),
    supabase
      .from("gsc_metrics")
      .select("page, clicks")
      .eq("client_id", clientId)
      .not("page", "is", null),
    supabase
      .from("zefo_keywords")
      .select("zefo_keyword_id, keyword, ranking, previous_ranking")
      .eq("client_id", clientId)
      .gt("ranking", 0) // exclude -1 / null (= not ranked in the first pages), which sort first
      .order("ranking", { ascending: true, nullsFirst: false })
      .limit(10),
    supabase
      .from("ga4_conversions")
      .select("channel, source, conversions, sessions")
      .eq("client_id", clientId),
  ]);

  // Aggregate top pages client-side
  const agg = new Map<string, number>();
  for (const r of gscRows || []) agg.set(r.page!, (agg.get(r.page!) || 0) + (r.clicks || 0));
  const topPages = [...agg.entries()]
    .map(([url, clicks]) => ({ url, clicks }))
    .sort((a, b) => b.clicks - a.clicks)
    .slice(0, 10);

  // Aggregate conversions by source client-side
  const conv = (convRows || []) as Ga4ConversionRow[];
  const total = conv.reduce((s, r) => s + (r.conversions || 0), 0);
  const totalSessions = conv.reduce((s, r) => s + (r.sessions || 0), 0);
  const bySrc = new Map<string, { conversions: number; sessions: number }>();
  for (const r of conv) {
    const label = r.source || r.channel || "לא ידוע";
    const cur = bySrc.get(label) || { conversions: 0, sessions: 0 };
    cur.conversions += r.conversions || 0;
    cur.sessions += r.sessions || 0;
    bySrc.set(label, cur);
  }
  const bySource = [...bySrc.entries()]
    .map(([label, v]) => ({ label, ...v }))
    .sort((a, b) => b.conversions - a.conversions)
    .slice(0, 6);

  return {
    client: client as Client,
    stats: {
      keyword_count: stats?.keyword_count || 0,
      page_count: stats?.page_count || 0,
      pages_with_faq: stats?.pages_with_faq || 0,
      gsc_clicks: stats?.gsc_clicks || 0,
      gsc_impressions: stats?.gsc_impressions || 0,
      avg_position: stats?.avg_position || 0,
    },
    top_keywords: topKw || [],
    top_pages: topPages,
    top_zefo_keywords: zefoRows || [],
    conversions: {
      total,
      total_sessions: totalSessions,
      by_source: bySource,
    },
  };
}

// ===== Reports (דוח קידום חודשי) =====
export interface ReportLink {
  id: number;
  client_id: number;
  link_type: string;
  url: string;
  notes: string | null;
  done_on: string;
  created_at: string;
}

export interface Report {
  id: number;
  client_id: number;
  title: string | null;
  period_from: string;
  period_to: string;
  summary_text: string | null;
  recommendations_text: string | null;
  created_at: string;
  updated_at: string;
}

// --- Manual link-building log ---
export async function listReportLinks(clientId: number, from?: string, to?: string): Promise<ReportLink[]> {
  let q = supabase.from("report_links").select("*").eq("client_id", clientId).order("done_on", { ascending: false });
  if (from) q = q.gte("done_on", from);
  if (to) q = q.lte("done_on", to);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

export async function createReportLink(
  clientId: number,
  link: { link_type: string; url: string; notes?: string | null; done_on?: string },
): Promise<ReportLink> {
  const { data, error } = await supabase
    .from("report_links")
    .insert({ client_id: clientId, link_type: link.link_type, url: link.url, notes: link.notes || null, done_on: link.done_on || undefined })
    .select()
    .single();
  if (error) throw error;
  return data;
}

/** Bulk add pasted links. Each item is "type<TAB or comma>url" or just a url. */
export async function bulkCreateReportLinks(
  clientId: number,
  rows: { link_type: string; url: string; done_on?: string }[],
): Promise<number> {
  if (rows.length === 0) return 0;
  const payload = rows.map((r) => ({ client_id: clientId, link_type: r.link_type, url: r.url, done_on: r.done_on || undefined }));
  const { data, error } = await supabase.from("report_links").insert(payload).select("id");
  if (error) throw error;
  return (data || []).length;
}

export async function deleteReportLink(id: number): Promise<void> {
  const { error } = await supabase.from("report_links").delete().eq("id", id);
  if (error) throw error;
}

// --- Custom link-type presets (team-wide) ---
export interface LinkTypePreset { id: number; name: string }
export async function listLinkTypePresets(): Promise<LinkTypePreset[]> {
  const { data, error } = await supabase.from("link_type_presets").select("id, name").order("name");
  if (error) throw error;
  return data || [];
}
export async function addLinkTypePreset(name: string): Promise<void> {
  const { error } = await supabase.from("link_type_presets").insert({ name: name.trim() });
  if (error && !String(error.message).includes("duplicate")) throw error;
}
export async function deleteLinkTypePreset(id: number): Promise<void> {
  const { error } = await supabase.from("link_type_presets").delete().eq("id", id);
  if (error) throw error;
}

// --- Saved reports ---
export async function listReports(clientId: number): Promise<Report[]> {
  const { data, error } = await supabase
    .from("reports")
    .select("*")
    .eq("client_id", clientId)
    .order("period_to", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function getReport(id: number): Promise<Report | null> {
  const { data, error } = await supabase.from("reports").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  return data;
}

export async function createReport(body: {
  client_id: number;
  title?: string | null;
  period_from: string;
  period_to: string;
  summary_text?: string | null;
  recommendations_text?: string | null;
}): Promise<Report> {
  const { data, error } = await supabase.from("reports").insert(body).select().single();
  if (error) throw error;
  return data;
}

export async function updateReport(id: number, body: Partial<Report>): Promise<Report> {
  const { data, error } = await supabase.from("reports").update(body).eq("id", id).select().single();
  if (error) throw error;
  return data;
}

export async function deleteReport(id: number): Promise<void> {
  const { error } = await supabase.from("reports").delete().eq("id", id);
  if (error) throw error;
}

// --- Per-client report branding (logo + accent color) ---
export interface ClientBranding { client_id: number; logo_url: string | null; brand_color: string | null }
export async function getBranding(clientId: number): Promise<ClientBranding | null> {
  const { data, error } = await supabase.from("client_branding").select("client_id, logo_url, brand_color").eq("client_id", clientId).maybeSingle();
  if (error) throw error;
  return data;
}
export async function saveBranding(clientId: number, body: { logo_url?: string | null; brand_color?: string | null }): Promise<void> {
  const { error } = await supabase.from("client_branding").upsert({ client_id: clientId, ...body, updated_at: new Date().toISOString() }, { onConflict: "client_id" });
  if (error) throw error;
}

// --- Customizable sidebar menu layout ---
// Global layout lives under app_settings key "client_nav" (applies to every client).
// A per-client override lives under "client_nav:<clientId>" and, when present, wins
// for that client only. This lets you set one global menu and tweak individual clients.
const navKey = (clientId?: number) => (clientId ? `client_nav:${clientId}` : "client_nav");

export async function getGlobalNavConfig(): Promise<NavEntry[] | null> {
  const { data, error } = await supabase.from("app_settings").select("value").eq("key", "client_nav").maybeSingle();
  if (error) throw error;
  return (data?.value as NavEntry[]) || null;
}
/** The raw per-client override, or null if the client uses the global layout. */
export async function getClientNavOverride(clientId: number): Promise<NavEntry[] | null> {
  const { data, error } = await supabase.from("app_settings").select("value").eq("key", navKey(clientId)).maybeSingle();
  if (error) throw error;
  return (data?.value as NavEntry[]) || null;
}
/** Effective layout for a client: its override if any, else the global layout. */
export async function getNavConfig(clientId?: number): Promise<NavEntry[] | null> {
  if (clientId) {
    const override = await getClientNavOverride(clientId);
    if (override && override.length) return override;
  }
  return await getGlobalNavConfig();
}
export async function saveNavConfig(value: NavEntry[], clientId?: number): Promise<void> {
  const { error } = await supabase.from("app_settings").upsert({ key: navKey(clientId), value, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw error;
}
/** Remove a client's override so it falls back to the global layout. */
export async function resetClientNavOverride(clientId: number): Promise<void> {
  const { error } = await supabase.from("app_settings").delete().eq("key", navKey(clientId));
  if (error) throw error;
}

// --- Report items (blocks inside a report: action items, headings, free-text) ---
export type ReportBlockType = "action" | "heading" | "text";
export interface ReportItem {
  id: number; report_id: number; client_id: number;
  title: string; why: string | null; page_url: string | null; category: string | null; custom_group: string | null;
  source_type: string | null; source_ref: string | null; sort_order: number; created_at: string;
  block_type: ReportBlockType; heading_kind: string | null; text_size: string | null;
}
/** Merge several items under one custom heading (or pass null to un-merge). */
export async function setReportItemsGroup(ids: number[], label: string | null): Promise<void> {
  if (ids.length === 0) return;
  const { error } = await supabase.from("report_items").update({ custom_group: label }).in("id", ids);
  if (error) throw error;
}
export async function listReportItems(reportId: number): Promise<ReportItem[]> {
  const { data, error } = await supabase.from("report_items").select("*").eq("report_id", reportId).order("sort_order", { ascending: true }).order("id", { ascending: true });
  if (error) throw error;
  return data || [];
}
export async function createReportItem(reportId: number, clientId: number, body: { title: string; why?: string | null; page_url?: string | null }): Promise<ReportItem> {
  const { data, error } = await supabase.from("report_items")
    .insert({ report_id: reportId, client_id: clientId, title: body.title, why: body.why || null, page_url: body.page_url || null, source_type: "manual", block_type: "action", sort_order: await nextReportSort(reportId) })
    .select().single();
  if (error) throw error;
  return data;
}
/** Create a heading or free-text block (or action) at the end of the report. */
export async function createReportBlock(reportId: number, clientId: number, body: { block_type: ReportBlockType; title?: string; why?: string | null; heading_kind?: string | null; text_size?: string | null }): Promise<ReportItem> {
  const { data, error } = await supabase.from("report_items")
    .insert({ report_id: reportId, client_id: clientId, source_type: "manual",
      block_type: body.block_type, title: body.title ?? "", why: body.why ?? null,
      heading_kind: body.heading_kind ?? null, text_size: body.text_size ?? null, sort_order: await nextReportSort(reportId) })
    .select().single();
  if (error) throw error;
  return data;
}
async function nextReportSort(reportId: number): Promise<number> {
  const { data } = await supabase.from("report_items").select("sort_order").eq("report_id", reportId).order("sort_order", { ascending: false }).limit(1).maybeSingle();
  return ((data?.sort_order as number) ?? 0) + 1;
}
export async function updateReportItem(id: number, body: Partial<Pick<ReportItem, "title" | "why" | "page_url" | "heading_kind" | "text_size">>): Promise<void> {
  const { error } = await supabase.from("report_items").update(body).eq("id", id);
  if (error) throw error;
}
/** Persist a new order (drag-reorder): writes sort_order = position for each id. */
export async function reorderReportItems(orderedIds: number[]): Promise<void> {
  await Promise.all(orderedIds.map((id, idx) => supabase.from("report_items").update({ sort_order: idx }).eq("id", id)));
}
/** Add a single completed action (from the activity log) to a report, deduped (#2b). */
export async function addActivityToReport(reportId: number, clientId: number, e: ActivityEntry): Promise<void> {
  const rawId = e.id.split(":")[1] || e.id;
  const { error } = await supabase.from("report_items").upsert({
    report_id: reportId, client_id: clientId, title: e.title, why: null, page_url: e.page || null,
    source_type: e.kind, source_ref: rawId, block_type: "action", sort_order: await nextReportSort(reportId),
  }, { onConflict: "report_id,source_type,source_ref", ignoreDuplicates: true });
  if (error) throw error;
}
export async function deleteReportItem(id: number): Promise<void> {
  const { error } = await supabase.from("report_items").delete().eq("id", id);
  if (error) throw error;
}
/** Pull all completed actions (any tab) into the report with client-facing explanations. */
export async function syncReportItems(reportId: number): Promise<{ added: number; note?: string }> {
  return await invokeFn("report-items-sync", { report_id: reportId });
}
/** AI redraft of one item's title + explanation (returns a draft; not saved). */
export async function improveReportItem(itemId: number, instructions?: string): Promise<{ title: string; why: string }> {
  return await invokeFn("report-item-improve", { item_id: itemId, instructions });
}
/** Add all new completed actions to the client's most recent report. */
export async function addToLatestReport(clientId: number): Promise<{ report_id: number; added: number } | null> {
  const reps = await listReports(clientId);
  if (!reps.length) return null;
  const res = await syncReportItems(reps[0].id);
  return { report_id: reps[0].id, added: res.added };
}

/**
 * Ask Claude to draft the narrative for a period. Pass `opts.instructions` (plus the
 * current text) to revise an existing draft instead of writing from scratch.
 */
export async function generateReportNarrative(
  clientId: number,
  from: string,
  to: string,
  opts?: { instructions?: string; current_summary?: string; current_recommendations?: string },
): Promise<{ summary: string; recommendations: string }> {
  return await invokeFn("report-generate", {
    client_id: clientId,
    from,
    to,
    instructions: opts?.instructions,
    current_summary: opts?.current_summary,
    current_recommendations: opts?.current_recommendations,
  });
}

// ===== "מילים ללא עמוד" — keywords without a dedicated page =====
export interface KwNoPagePageHit { url: string; name: string; position: number | null; source: string; metric: string }
export type KwMatch = "no_page" | "to_improve" | "needs_check";
export interface KwNoPageRow {
  keyword: string;
  key: string;
  impressions: number | null;
  impr_by_source: Record<string, number>;
  sources: string[];
  pages: KwNoPagePageHit[];
  pages_missing: boolean;
  match: KwMatch;
  detail: { page?: string; name?: string; title?: string | null; meta?: string | null; h1?: string | null; reason: string } | null;
  written: boolean;
  written_url: string | null;
}
export interface KwNoPageSummary { files: number; file_rows: number; keywords: number; pages_data_available: boolean; sources: string[] }
export async function getKeywordsNoPage(clientId: number): Promise<{ rows: KwNoPageRow[]; summary: KwNoPageSummary }> {
  return await invokeFn("keywords-no-page", { client_id: clientId, action: "data" });
}

export interface KwNoPageRec {
  keywords: string[];
  action: "new_page" | "improve_page" | "combine" | "needs_check";
  title: string;
  explanation: string;
  target_page: string | null;
  content_direction: string;
  priority: "high" | "medium" | "low";
  priority_reason: string;
  uncertainty: string | null;
}
export async function analyzeKeywordsNoPage(clientId: number, rows: KwNoPageRow[]): Promise<{ recommendations: KwNoPageRec[]; analyzed: number }> {
  return await invokeFn("keywords-no-page", { client_id: clientId, action: "analyze", rows });
}

/** Set / clear the manual "נכתב" mark for a keyword (optionally recording the written page). */
export async function setKwWritten(clientId: number, keyword: string, writtenUrl: string | null): Promise<void> {
  const { error } = await supabase.from("kw_written").upsert(
    { client_id: clientId, keyword, written_url: writtenUrl },
    { onConflict: "client_id,keyword" },
  );
  if (error) throw error;
}
export async function clearKwWritten(clientId: number, keyword: string): Promise<void> {
  const { error } = await supabase.from("kw_written").delete().eq("client_id", clientId).eq("keyword", keyword);
  if (error) throw error;
}

// --- AI consultant on the structure tab ("ביטויי יעד ועמודי יעד") ---
export interface StructureChatMsg { role: "user" | "assistant"; content: string }
export async function structureChat(clientId: number, from: string, to: string, messages: StructureChatMsg[]): Promise<{ reply: string; proposed?: string[]; stats: { keywords: number; pages: number } }> {
  return await invokeFn("structure-chat", { client_id: clientId, from, to, messages });
}

// --- Structure tab: combined AI analysis + accepted decisions ---
export type StructureRecType = "same_intent" | "cannibalization" | "relocate" | "unassigned" | "new_page" | "site_strategy";
export interface StructureAction { keyword: string; page_url: string | null; intent: "strengthen" | "new_page" }
export interface StructureRec {
  key: string; type: StructureRecType; title: string; explanation: string; extra_steps: string; new_page_title: string;
  priority: "high" | "medium" | "low"; keywords: string[]; pages: string[]; actions: StructureAction[];
  intent_analysis?: string;
  hub?: string;
  considerations?: StructureConsiderations;
  details?: RecDetails;
  /** "אזכור וקישור": the paragraph + link to add on a service page (built by the system from the team's choice). */
  bridge?: boolean; mention_keywords?: string[];
}
export interface RecLink { reason: string; from_url: string | null; from_label: string; to_url: string | null; to_label: string; anchor: string; existing_text: string; new_text: string; to_service?: boolean }
export interface RecMeta { page_url: string | null; page_label: string; current_title: string; current_meta: string; new_title: string; new_meta: string; why: string }
export interface RecOutline { page_url: string | null; page_label: string; h1: string; sections: { h2: string; h3: string[] }[]; must_include: string[] }
export interface RecDetails { links: RecLink[]; meta: RecMeta[]; outlines: RecOutline[]; at: string }
/** A link's identity is its page pair — rewording the anchor doesn't make it a new link. */
export const linkKey = (l: RecLink) => `${svcKey(l.from_url || "")}|${l.to_url ? svcKey(l.to_url) : "new"}`;
/** "איפוס" (tasks): all content jobs, work-plan tasks, SEO-tools audit issues and structure approvals of a client.
 *  One transaction; every deleted row is copied to reset_archive first. */
export async function resetClientTasks(clientId: number): Promise<{ recommendations: number; tasks: number; audit_issues: number; decisions: number }> {
  const { data, error } = await supabase.rpc("reset_client_tasks", { p_client_id: clientId });
  if (error) throw error;
  return data as any;
}
/** "איפוס" (blog): all blog posts/proposals and folders of a client (backed up first). WordPress is not touched. */
export async function resetClientBlog(clientId: number): Promise<{ posts: number; folders: number }> {
  const { data, error } = await supabase.rpc("reset_client_blog", { p_client_id: clientId });
  if (error) throw error;
  return data as any;
}
/** Internal links + title/meta + heading outlines for one recommendation (generated once, saved on it). */
export async function structureRecDetails(clientId: number, from: string, to: string, rec: StructureRec): Promise<RecDetails> {
  // Can take a few minutes; the server keeps the connection alive while it works.
  const r = await invokeLongFn("structure-chat", { client_id: clientId, from, to, action: "rec_details", rec_key: rec.key, rec });
  return r.details as RecDetails;
}
export interface StructureConsiderations {
  facts: string[]; intent: string; options: { option: string; pros: string; cons: string; chosen: boolean }[]; risks: string; why: string;
}
export interface StructureCluster { id: string; name: string; intent: string; stage: string; keywords: string[] }
export interface StructureHub {
  id: string; name: string; page_url: string | null; new_title: string; clusters: string[]; why: string; service?: boolean; unplaced?: boolean;
  children: { name: string; page_url: string | null; new_title: string; clusters: string[]; why: string }[];
  alternatives: { option: string; pros: string; cons: string; recommended: boolean }[];
}
export interface StructureAnalysis {
  recs: StructureRec[]; date_from: string; date_to: string; created_at: string; stage: string | null;
  map: { clusters: StructureCluster[]; total: number; mapped: number; missing: number; scan_date: string | null } | null;
  hierarchy: { hubs: StructureHub[]; notes: string } | null;
  /** Stage 2: which keywords compete on each main service page (recommended by the system, decided by the team). */
  service_kws?: ServiceKws | null;
  debug?: { diag?: { part: string; error?: string; stop?: string; parsed?: number; sample?: string }[]; dropped?: number; done_units?: string[]; failed?: Record<string, string> } | null;
}
export interface ServiceKwItem {
  keyword: string; impressions: number;
  /** Average position of THIS service page on the keyword (null = the page doesn't rank for it). */
  position: number | null; page_impressions: number;
  best_page: string | null; best_position: number | null;
  /** The system's recommendation + why. The team's own choice lives in ServiceKws.assigned. */
  keep: boolean; reason: string; source: "ranking" | "target" | "suggested" | "manual";
  /** assign = competes on the service page · mention = the page only mentions it and links to its own page · none. Missing on older analyses (then: keep). */
  mode?: ServiceKwMode;
  /** The intent could be either the service or information — the system cannot tell without seeing Google's results. */
  unsure?: boolean;
  /** The keyword's intent group in the keyword map, for the explanation. */
  group?: string; group_size?: number; group_impressions?: number;
}
export type ServiceKwMode = "assign" | "mention" | "none";
export const serviceKwMode = (it: ServiceKwItem): ServiceKwMode => it.mode ?? (it.keep ? "assign" : "none");
export interface ServiceKwPage { url: string; title: string; items: ServiceKwItem[]; error?: string }
export interface ServiceKws {
  pages: ServiceKwPage[];
  /** keyword → the service page it competes on. */
  assigned: Record<string, string>;
  /** keyword → the service page that only mentions it and links to the page that owns it ("אזכור וקישור"). */
  mentions?: Record<string, string>;
  confirmed_at: string | null;
}
/** One stage of the combined analysis (map → service keywords per service page → hierarchy → recs per hub). */
export async function runStructureStage(clientId: number, from: string, to: string, stage: "map" | "service_kws" | "hierarchy" | "recs", hubId?: string, existing?: string[], page?: string): Promise<any> {
  return await invokeFn("structure-chat", { client_id: clientId, from, to, action: "analyze", stage, hub_id: hubId, existing, page });
}
/** Saves the service-page keyword choices. `restart` also clears the site map and the open recommendations,
 *  because they were built on the previous choices (approved decisions are kept — they live elsewhere). */
export async function saveServiceKws(clientId: number, value: ServiceKws, restart = false): Promise<void> {
  const { error } = await supabase.from("structure_ai_analysis")
    .update(restart ? { service_kws: value, hierarchy: null, recs: [], debug: null } : { service_kws: value }).eq("client_id", clientId);
  if (error) throw error;
}
/** "סרוק עמודי שירות ראשיים": reads just these pages from the live site now and stores their text. */
export async function scanServicePages(clientId: number, urls: string[]): Promise<{ pages: { url: string; ok: boolean; words?: number; title?: string; issue?: string | null }[] }> {
  return await invokeFn("site-scan", { client_id: clientId, urls });
}
export interface StructureDecision {
  id: number; client_id: number; rec_key: string | null; rec_type: StructureRecType | null; title: string; explanation: string | null;
  keywords: string[]; pages: string[]; actions: StructureAction[]; accept_mode: "full" | "partial" | "note"; note: string | null;
  color: number; prev_targets: any[]; task_ids: number[]; created_at: string;
  intent_analysis: string | null; extra_steps: string | null; new_page_title: string | null;
  considerations: StructureConsiderations | null; hub: string | null;
  internal_links: RecLink[] | null; meta_suggestions: RecMeta[] | null; outlines: RecOutline[] | null; rec_snapshot: any;
}
export async function getStructureAnalysis(clientId: number): Promise<StructureAnalysis | null> {
  const { data, error } = await supabase.from("structure_ai_analysis").select("*").eq("client_id", clientId).maybeSingle();
  if (error) throw error;
  return data;
}
export async function runStructureAnalysis(clientId: number, from: string, to: string): Promise<{ recs: StructureRec[] }> {
  return await invokeFn("structure-chat", { client_id: clientId, from, to, action: "analyze" });
}
export async function listStructureDecisions(clientId: number): Promise<StructureDecision[]> {
  const { data, error } = await supabase.from("structure_decisions").select("*").eq("client_id", clientId).order("created_at");
  if (error) throw error;
  return (data || []) as StructureDecision[];
}
const pathOf = (u: string) => { try { return decodeURIComponent(u.replace(/^https?:\/\/[^/]+/, "")) || u; } catch { return u; } };
export type KwStatFn = (keyword: string) => { impressions: number; position: number | null };
/** Same page whether the Hebrew path is percent-encoded or not, with or without a trailing slash. */
const normUrl = (u: string | null | undefined) => (u ? svcKey(u) : "");
/** Split an approved recommendation into concrete jobs, by department ("הצעות שיפור תוכן"). */
function recJobs(clientId: number, rec: StructureRec, actions: StructureAction[], d: RecDetails | undefined, note: string | null, kwStat: KwStatFn, skipLinks: Set<string>) {
  const now = new Date().toISOString();
  const pri = rec.priority || "medium";
  const c = rec.considerations;
  const links = d?.links || [], metas = d?.meta || [], outlines = d?.outlines || [];
  const kwList = (kws: string[]) => kws.map((k) => ({ term: k, impressions: kwStat(k).impressions || 0, position: kwStat(k).position ?? null })).sort((a, b) => b.impressions - a.impressions);
  const base = (kind: WritingGuide["kind"], target: string | null, label: string, kws: string[]): WritingGuide => ({
    kind, rec_title: rec.title, approved_at: now, target_url: target, page_label: label, main_keyword: kwList(kws)[0]?.term || null,
    summary: rec.explanation || "", why: c?.why || "", intent: c?.intent || "", intent_detail: rec.intent_analysis || "", extra_steps: rec.extra_steps || "",
    facts: c?.facts || [], risks: c?.risks || "", keywords: kwList(kws), outline: null, links_out: [], links_in: [], meta: null, note,
  });
  const rows: any[] = [];
  const row = (type: RecType, title: string, page: string | null, kws: string[], action: string, brief: WritingGuide, effort: string) => rows.push({
    client_id: clientId, type, source: "structure", page, keyword: brief.main_keyword, keywords: kws, title: title.slice(0, 300),
    opportunity: c?.why || rec.explanation || null, whats_missing: null, action, potential: pri, est_visits: 0, effort, confidence: "high",
    score: (pri === "high" ? 3 : pri === "medium" ? 2 : 1) * 1000 + brief.keywords.reduce((n, k) => n + k.impressions, 0) / 100,
    status: "pending", rec_key: rec.key, brief, approved_at: now, dedupe_key: `${rec.key}|${type}|${page || ""}|${title}`.slice(0, 500),
  });
  const kwLine = (b: WritingGuide) => b.keywords.map((k) => `${k.term} (${k.impressions} חשיפות${k.position ? `, מיקום ${k.position}` : ""})`).join(", ");
  // Content pages: one job per page that gets keywords (new page / existing page to strengthen)
  const groups = new Map<string, string[]>();
  for (const a of actions) { const g = a.page_url || "__new__"; groups.set(g, [...(groups.get(g) || []), a.keyword]); }
  for (const [g, kws] of groups) {
    const isNew = g === "__new__";
    const url = isNew ? null : g;
    const label = isNew ? `עמוד חדש: ${rec.new_page_title || kws[0]}` : pathOf(g);
    const b = base(isNew ? "new_page" : "rewrite", url, label, kws);
    b.outline = outlines.find((o) => (isNew ? !o.page_url : normUrl(o.page_url) === normUrl(url))) || null;
    b.links_out = links.filter((l) => !isNew && normUrl(l.from_url) === normUrl(url));
    b.links_in = links.filter((l) => (isNew ? !l.to_url : normUrl(l.to_url) === normUrl(url)));
    b.meta = metas.find((m) => (isNew ? !m.page_url : normUrl(m.page_url) === normUrl(url))) || null;
    const action = isNew
      ? `לכתוב עמוד חדש "${rec.new_page_title || kws[0]}" שמרכז את המילים: ${kwLine(b)}.${b.outline?.h1 ? ` H1: ${b.outline.h1}.` : ""}`
      : `לחזק את העמוד ${label} כך שיענה במלואו על המילים: ${kwLine(b)}.${rec.extra_steps ? `\n${rec.extra_steps}` : ""}`;
    row(isNew ? "new_content" : "improve_page", isNew ? `ליצור עמוד חדש: ${rec.new_page_title || kws[0]}` : `לחזק את העמוד ${label}`, url, kws, action, b, isNew ? "high" : "medium");
  }
  // Merge / move keywords between competing pages
  if (rec.type === "cannibalization" || rec.type === "relocate") {
    const b = base("merge", rec.pages[0] || null, rec.pages.map(pathOf).join(" + "), rec.keywords);
    row("cannibalization", rec.type === "cannibalization" ? `למנוע תחרות בין עמודים: ${rec.title}` : `להעביר מילים לעמוד המתאים: ${rec.title}`, rec.pages[0] || null, rec.keywords,
      [rec.explanation, rec.extra_steps].filter(Boolean).join("\n"), b, "medium");
  }
  // Site structure / navigation (nothing page-specific to write)
  if (rec.type === "site_strategy" || (!actions.length && rec.type !== "cannibalization" && rec.type !== "relocate")) {
    const b = base("structure", rec.pages[0] || null, rec.pages.length ? rec.pages.map(pathOf).join(" + ") : "האתר כולו", rec.keywords);
    row("site_structure", rec.title, rec.pages[0] || null, rec.keywords, [rec.explanation, rec.extra_steps].filter(Boolean).join("\n"), b, "medium");
  }
  // Titles and meta descriptions of existing pages (a new page carries its own in its writing guide)
  const targets = new Set(actions.filter((a) => a.page_url).map((a) => normUrl(a.page_url)));
  const hasNewPage = actions.some((a) => !a.page_url);
  const merging = rec.type === "cannibalization" || rec.type === "relocate";
  // Not for a page that loses its keywords in a merge, and not for pages left out of a partial approval.
  const metaOk = (u: string | null) => !!u && (targets.size ? targets.has(normUrl(u)) : !merging);
  for (const m of metas.filter((m) => metaOk(m.page_url))) {
    const b = base("meta", m.page_url, m.page_label, rec.keywords.filter((k) => actions.some((a) => a.keyword === k && normUrl(a.page_url) === normUrl(m.page_url))));
    b.meta = m;
    row("title_meta", `לעדכן כותרת ותיאור META: ${m.page_label}`, m.page_url, b.keywords.map((k) => k.term),
      `כותרת (title) חדשה: ${m.new_title}\nתיאור מטא חדש: ${m.new_meta}${m.current_title ? `\n(היום: ${m.current_title} | ${m.current_meta || "אין תיאור"})` : ""}\nלמה: ${m.why}`, b, "low");
  }
  // Internal links (each its own job)
  for (const l of links) {
    if (skipLinks.has(linkKey(l))) continue;
    if (!l.to_url && !hasNewPage) continue; // the new page it pointed to was dropped from the approval
    rows.push(linkRow(clientId, rec, l, now, note));
  }
  return rows;
}
function linkRow(clientId: number, rec: StructureRec, l: RecLink, now: string, note: string | null) {
  const brief: WritingGuide = {
    kind: "link", rec_title: rec.title, approved_at: now, target_url: l.to_url, page_label: l.from_label, main_keyword: l.anchor, summary: l.reason, why: rec.considerations?.why || "",
    intent: "", intent_detail: "", extra_steps: "", facts: [], risks: "", keywords: [], outline: null, links_out: [l], links_in: [], meta: null, link: l, note,
  };
  return {
    client_id: clientId, type: "internal_link", source: "structure", page: l.from_url, keyword: l.anchor, keywords: [l.anchor],
    title: `קישור פנימי: ${l.from_label} ← ${l.to_label}`.slice(0, 300), opportunity: l.reason, whats_missing: null,
    action: `בעמוד ${l.from_label} להוסיף קישור אל ${l.to_label} על טקסט העוגן "${l.anchor}".\n${l.existing_text ? `במשפט הקיים: "${l.existing_text}"` : `להוסיף את המשפט: "${l.new_text}"`}`,
    potential: rec.priority || "medium", est_visits: 0, effort: "low", confidence: "high", score: 500, status: "pending",
    rec_key: rec.key, brief, approved_at: now, dedupe_key: `${rec.key}|link|${linkKey(l)}`.slice(0, 500),
  };
}
/** Approve one internal link from a recommendation's table (before / without approving the whole recommendation). */
export async function approveInternalLink(clientId: number, rec: StructureRec, l: RecLink): Promise<void> {
  const { error } = await supabase.from("recommendations").insert(linkRow(clientId, rec, l, new Date().toISOString(), null));
  if (error && error.code !== "23505") throw error; // 23505 = already approved (another tab / team member)
}
/** Accept an AI recommendation: snapshot the current targets, apply the chosen keyword→page actions, keep the
 *  full recommendation with the decision, and split it into jobs in "הצעות שיפור תוכן" (by department).
 *  The work plan is built from those jobs. Undo restores the snapshot and removes the open jobs. */
export async function acceptStructureDecision(clientId: number, rec: StructureRec, p: { actions: StructureAction[]; mode: "full" | "partial" | "note"; note: string | null; color: number; kwStat?: KwStatFn }): Promise<void> {
  const kws = p.actions.map((a) => a.keyword);
  const { data: prev, error: e1 } = kws.length ? await supabase.from("keyword_targets").select("*").eq("client_id", clientId).in("keyword", kws) : { data: [], error: null };
  if (e1) throw e1;
  const prevBy = new Map((prev || []).map((r: any) => [r.keyword, r]));
  const prev_targets = kws.map((k) => prevBy.get(k) || { keyword: k, missing: true });
  if (rec.actions.length && !p.actions.length) throw new Error("לא נבחרה אף פעולה. כדי לאשר צריך להשאיר לפחות מילה אחת עם עמוד יעד.");
  const d = rec.details;
  const decision = {
    client_id: clientId, rec_key: rec.key, rec_type: rec.type, title: rec.title, explanation: rec.explanation,
    keywords: rec.keywords, pages: rec.pages, actions: p.actions, accept_mode: p.mode, note: p.note, color: p.color, prev_targets,
    intent_analysis: rec.intent_analysis || null, extra_steps: rec.extra_steps || null, new_page_title: rec.new_page_title || null,
    considerations: rec.considerations || null, hub: rec.hub || null,
    internal_links: d?.links || null, meta_suggestions: d?.meta || null, outlines: d?.outlines || null, rec_snapshot: rec,
  };
  // Links approved one by one earlier stay as they are (the database links them to the decision).
  const { data: done, error: e3 } = await supabase.from("recommendations").select("id, brief").eq("client_id", clientId).eq("rec_key", rec.key).eq("type", "internal_link");
  if (e3) throw e3;
  const skip = new Set(((done || []) as any[]).map((r) => (r.brief?.link ? linkKey(r.brief.link) : "")));
  const jobs = recJobs(clientId, rec, p.actions, d, p.note, p.kwStat || (() => ({ impressions: 0, position: null })), skip);
  // One transaction in the database: decision + keyword targets + jobs, or nothing at all.
  const { error } = await supabase.rpc("approve_structure_decision", { p_decision: decision, p_jobs: jobs });
  if (error) throw error;
}
/** Undo a decision: restore each keyword's previous target (only where the decision's value is
 *  still in place), remove its jobs that weren't done yet (and their open tasks), and remove the decision. */
export async function undoStructureDecision(d: StructureDecision): Promise<void> {
  const kws = (d.actions || []).map((a) => a.keyword);
  const { data: cur } = kws.length ? await supabase.from("keyword_targets").select("*").eq("client_id", d.client_id).in("keyword", kws) : { data: [] };
  const curBy = new Map((cur || []).map((r: any) => [r.keyword, r]));
  for (const a of d.actions || []) {
    const c: any = curBy.get(a.keyword);
    if (!c || (c.page_url || null) !== (a.page_url || null) || c.intent !== a.intent) continue; // changed since — leave it
    const p: any = (d.prev_targets || []).find((x: any) => x.keyword === a.keyword);
    if (!p || p.missing) {
      if (c.notes) await supabase.from("keyword_targets").update({ page_url: null, intent: "strengthen", updated_at: new Date().toISOString() }).eq("id", c.id);
      else await supabase.from("keyword_targets").delete().eq("id", c.id);
    } else {
      await supabase.from("keyword_targets").update({ page_url: p.page_url, intent: p.intent, status: p.status, notes: c.notes ?? p.notes, is_primary: p.is_primary, updated_at: new Date().toISOString() }).eq("id", c.id);
    }
  }
  const { data: jobs } = await supabase.from("recommendations").select("id, status").eq("decision_id", d.id);
  const open = ((jobs || []) as any[]).filter((j) => j.status === "pending").map((j) => String(j.id));
  if (open.length) await supabase.from("tasks").delete().eq("source_type", "recommendation").in("source_ref", open).neq("status", "done");
  if (d.task_ids?.length) await supabase.from("tasks").delete().in("id", d.task_ids).neq("status", "done");
  // Jobs already done stay (history); they just lose the link to the decision.
  // (the database closes their open blog proposals and removes their open tasks)
  { const { error } = await supabase.from("recommendations").delete().eq("decision_id", d.id).in("status", ["pending", "ignored"]); if (error) throw error; }
  await supabase.from("recommendations").update({ decision_id: null }).eq("decision_id", d.id);
  const { error } = await supabase.from("structure_decisions").delete().eq("id", d.id);
  if (error) throw error;
}
/** "שלח לבלוג האוטומטי": a blog proposal carrying the job's full writing guide. */
export async function sendRecToBlog(stale: Recommendation, wordCount?: number): Promise<number> {
  // Always from the current row — the screen may be showing a cached copy.
  const rec = await getRecommendation(stale.id);
  if (!rec) throw new Error("ההצעה כבר לא קיימת (ייתכן שההמלצה בוטלה).");
  if (rec.status !== "pending") throw new Error("ההצעה הזו כבר טופלה.");
  if (rec.blog_post_id) throw new Error("כבר נשלח לבלוג האוטומטי.");
  const b = rec.brief;
  const kw = b?.main_keyword || rec.keyword || rec.keywords?.[0] || rec.title;
  const rewrite = b?.kind === "rewrite" ? (b.target_url || rec.page) : null;
  const { data, error } = await supabase.from("blog_posts").insert({
    client_id: rec.client_id, keyword: kw, status: "proposed", rec_id: rec.id, brief: b, word_count: wordCount || null, target_url: rewrite,
    title: rewrite ? `שכתוב העמוד ${b?.page_label || rec.page}` : (b?.outline?.h1 || rec.title.replace(/^ליצור עמוד חדש:\s*/, "")),
    reason: `מתוך ההמלצה שאושרה${b?.approved_at ? ` ב-${new Date(b.approved_at).toLocaleDateString("he-IL")}` : ""}: ${b?.rec_title || rec.title}\n${rec.action || ""}`,
  }).select("id").single();
  if (error) throw error.code === "23505" ? new Error("כבר נשלח לבלוג האוטומטי.") : error;
  const { error: e2 } = await supabase.from("recommendations").update({ blog_post_id: data.id }).eq("id", rec.id);
  if (e2) throw e2;
  return data.id;
}
export async function getRecommendation(id: number): Promise<Recommendation | null> {
  const { data, error } = await supabase.from("recommendations").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  return data as Recommendation | null;
}
export async function setBlogWordCount(id: number, words: number | null): Promise<void> {
  const { error } = await supabase.from("blog_posts").update({ word_count: words }).eq("id", id);
  if (error) throw error;
}

/** Detailed user intent for one recommendation's keyword group (lines = "keyword | impressions | pages"). */
export async function structureRecIntent(clientId: number, rec: StructureRec, lines: string[]): Promise<{ intent_analysis: string }> {
  return await invokeFn("structure-chat", { client_id: clientId, action: "rec_intent", rec: { title: rec.title, explanation: rec.explanation, keywords: rec.keywords }, lines });
}
export async function saveStructureRecs(clientId: number, recs: StructureRec[], progress?: { done_units: string[]; failed: Record<string, string> }): Promise<void> {
  const { error } = await supabase.from("structure_ai_analysis").update(progress ? { recs, debug: progress } : { recs }).eq("client_id", clientId);
  if (error) throw error;
}

// --- Full site scan ("סרוק את כל דפי האתר") ---
export interface SiteScan {
  id: number; client_id: number; status: "running" | "done" | "failed"; method: string | null;
  started_at: string; finished_at: string | null; pages_total: number; pages_ok: number; pages_failed: number;
  pages: { url: string; title: string; words: number; ok: boolean; issue: string | null }[]; error: string | null;
  new_pages: { url: string; title: string }[] | null; removed_pages: { url: string; title: string }[] | null;
}
export async function startSiteScan(clientId: number): Promise<{ scan_id: number }> {
  return await invokeFn("site-scan", { client_id: clientId });
}
export async function getLatestSiteScan(clientId: number): Promise<SiteScan | null> {
  const { data, error } = await supabase.from("site_scans").select("*").eq("client_id", clientId).order("started_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data as SiteScan | null;
}

// ===== Keyword classification before the full structure analysis =====
export interface SkipKeyword { id: number; keyword: string; reason: "low_impr" | "irrelevant"; impressions: number | null; note: string | null; created_at: string }
/** AI: which of these keywords are irrelevant to the client's business (max 400 per call). */
export async function classifyKeywords(clientId: number, keywords: { term: string; impressions: number }[]): Promise<{ irrelevant: { term: string; reason: string }[] }> {
  return await invokeFn("keyword-classify", { client_id: clientId, keywords });
}
export async function listSkipKeywords(clientId: number): Promise<SkipKeyword[]> {
  const out: SkipKeyword[] = [];
  for (let off = 0; off < 100000; off += 1000) {
    const { data, error } = await supabase.from("analysis_skip_keywords").select("id, keyword, reason, impressions, note, created_at").eq("client_id", clientId).order("impressions", { ascending: false, nullsFirst: false }).range(off, off + 999);
    if (error) throw error;
    out.push(...((data || []) as SkipKeyword[]));
    if (!data || data.length < 1000) break;
  }
  return out;
}
export async function addSkipKeywords(clientId: number, rows: { keyword: string; reason: "low_impr" | "irrelevant"; impressions: number | null; note?: string | null }[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from("analysis_skip_keywords").upsert(
      rows.slice(i, i + 500).map((r) => ({ client_id: clientId, keyword: r.keyword.trim().toLowerCase(), reason: r.reason, impressions: r.impressions, note: r.note || null })),
      { onConflict: "client_id,keyword" });
    if (error) throw error;
  }
}
export async function removeSkipKeywords(ids: number[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 200) {
    const { error } = await supabase.from("analysis_skip_keywords").delete().in("id", ids.slice(i, i + 200));
    if (error) throw error;
  }
}
