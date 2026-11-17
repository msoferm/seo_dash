-- 1) The business's main service pages ("money pages") per client. Auto-detected from the URL
--    (pages under /שירותים/, /services/ …); this column holds the team's manual corrections:
--      { "include": [url, …], "exclude": [url, …] }
--    The structure analysis makes every service page a parent page (hub) and aims recommendations at strengthening it.
alter table public.clients add column if not exists key_pages jsonb not null default '{}'::jsonb;

-- 2) Hardening of the approved-recommendations flow (0068).

-- Removing a decision never deletes its jobs by cascade (done jobs are history).
alter table public.recommendations drop constraint if exists recommendations_decision_id_fkey;
alter table public.recommendations add constraint recommendations_decision_id_fkey
  foreign key (decision_id) references public.structure_decisions(id) on delete set null;

-- One job per approved item, one decision per recommendation, one open blog proposal per job — no duplicates
-- from double clicks, two tabs or two team members.
create unique index if not exists recommendations_job_uniq on public.recommendations(client_id, dedupe_key) where rec_key is not null;
create unique index if not exists structure_decisions_rec_uniq on public.structure_decisions(client_id, rec_key) where rec_key is not null;
create unique index if not exists blog_posts_rec_open_uniq on public.blog_posts(rec_id) where status = 'proposed';

-- A proposal being written is claimed, so a second click (or a retry after a timeout) can't write it twice.
alter table public.blog_posts add column if not exists writing_started_at timestamptz;

-- Approve a recommendation in ONE transaction: the decision, the keyword targets and all its jobs — or nothing.
create or replace function public.approve_structure_decision(p_decision jsonb, p_jobs jsonb)
returns bigint
language plpgsql
set search_path = public
as $$
declare
  v_client bigint := (p_decision->>'client_id')::bigint;
  v_key text := p_decision->>'rec_key';
  v_id bigint;
begin
  if v_key is not null and exists (select 1 from structure_decisions where client_id = v_client and rec_key = v_key) then
    raise exception 'ההמלצה הזו כבר אושרה';
  end if;
  insert into structure_decisions (client_id, rec_key, rec_type, title, explanation, keywords, pages, actions, accept_mode, note, color, prev_targets,
    intent_analysis, extra_steps, new_page_title, considerations, hub, internal_links, meta_suggestions, outlines, rec_snapshot)
  select v_client, d.rec_key, d.rec_type, d.title, d.explanation, coalesce(d.keywords, '{}'), coalesce(d.pages, '{}'), coalesce(d.actions, '[]'::jsonb),
    coalesce(d.accept_mode, 'full'), d.note, coalesce(d.color, 0), coalesce(d.prev_targets, '[]'::jsonb),
    d.intent_analysis, d.extra_steps, d.new_page_title, d.considerations, d.hub, d.internal_links, d.meta_suggestions, d.outlines, d.rec_snapshot
  from jsonb_populate_record(null::structure_decisions, p_decision) d
  returning id into v_id;

  insert into keyword_targets (client_id, keyword, page_url, intent, is_primary, status, updated_at)
  select v_client, a->>'keyword', nullif(a->>'page_url', ''), coalesce(a->>'intent', 'strengthen'), true, 'active', now()
  from jsonb_array_elements(coalesce(p_decision->'actions', '[]'::jsonb)) a
  where coalesce(a->>'keyword', '') <> ''
  on conflict (client_id, keyword) do update
    set page_url = excluded.page_url, intent = excluded.intent, is_primary = true, status = 'active', updated_at = now();

  insert into recommendations (client_id, type, source, page, keyword, keywords, title, opportunity, whats_missing, action, potential, est_visits,
    effort, confidence, score, status, rec_key, brief, approved_at, dedupe_key, decision_id)
  select v_client, r.type, r.source, r.page, r.keyword, coalesce(r.keywords, '{}'), r.title, r.opportunity, r.whats_missing, r.action,
    coalesce(r.potential, 'medium'), coalesce(r.est_visits, 0), coalesce(r.effort, 'medium'), coalesce(r.confidence, 'high'), coalesce(r.score, 0),
    'pending', r.rec_key, r.brief, coalesce(r.approved_at, now()), r.dedupe_key, v_id
  from jsonb_populate_recordset(null::recommendations, coalesce(p_jobs, '[]'::jsonb)) r
  on conflict (client_id, dedupe_key) where rec_key is not null do nothing;

  -- Links approved one by one before the full approval join the decision.
  update recommendations set decision_id = v_id where client_id = v_client and rec_key = v_key and decision_id is null;
  return v_id;
end $$;
grant execute on function public.approve_structure_decision(jsonb, jsonb) to authenticated;

-- blog → recommendation (→ task, through the existing sync_tasks_from_source trigger).
--   published / marked done → the job is done.
--   written as a WordPress DRAFT → the job stays open with a note: nothing is live yet (a rewrite still has to be
--     moved into the existing page; a new page still has to be published).
--   rejected / failed → the job is free to be sent again; restored → linked again.
create or replace function public.sync_rec_from_blog()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.rec_id is null or new.status is not distinct from old.status then return new; end if;
  if new.status in ('publish', 'done') then
    update recommendations set
      status = case when new.status = 'done' then 'done' else 'applied' end,
      applied_note = case when new.status = 'done' then 'סומן כבוצע בבלוג האוטומטי' else 'פורסם דרך הבלוג האוטומטי: ' || coalesce(new.url, '') end,
      applied_at = now()
    where id = new.rec_id and status not in ('applied', 'done');
  elsif new.status = 'draft' then
    update recommendations set applied_note = 'נכתבה טיוטה בוורדפרס' || coalesce(' (' || new.url || ')', '') || '. ' ||
      case when new.target_url is not null then 'העמוד הקיים עוד לא השתנה: צריך להעביר את התוכן מהטיוטה לעמוד ואז לסמן "בוצע".'
           else 'היא עוד לא באוויר: צריך לפרסם אותה בוורדפרס ואז לסמן "בוצע".' end
    where id = new.rec_id and status = 'pending';
  elsif new.status in ('rejected', 'error') then
    update recommendations set blog_post_id = null where id = new.rec_id and blog_post_id = new.id and status = 'pending';
  elsif new.status = 'proposed' then
    update recommendations set blog_post_id = new.id where id = new.rec_id and blog_post_id is null and status = 'pending';
  end if;
  return new;
end $$;

-- A deleted blog post frees its job.
create or replace function public.unlink_rec_on_blog_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update recommendations set blog_post_id = null where blog_post_id = old.id;
  return old;
end $$;
drop trigger if exists trg_unlink_rec_blog_delete on public.blog_posts;
create trigger trg_unlink_rec_blog_delete after delete on public.blog_posts
  for each row execute function public.unlink_rec_on_blog_delete();

-- recommendation → blog: done elsewhere closes its open proposal; returned to "pending" after its article was
-- closed/removed → it can be sent to the blog again.
create or replace function public.sync_blog_from_rec()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status is not distinct from old.status then return new; end if;
  if new.status in ('applied', 'done') then
    update blog_posts set status = 'done' where rec_id = new.id and status = 'proposed';
  elsif new.status = 'pending' and new.blog_post_id is not null
    and not exists (select 1 from blog_posts where id = new.blog_post_id and status in ('proposed', 'draft')) then
    update recommendations set blog_post_id = null where id = new.id;
  end if;
  return new;
end $$;

-- A removed job (decision cancelled) takes its open blog proposal and its open task with it, so a cancelled
-- decision can't still be written and published.
create or replace function public.cleanup_removed_rec()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- rec_id is cleared in the same statement so the blog→recommendation sync doesn't touch the row being deleted.
  update blog_posts set status = 'rejected', rec_id = null,
    error = 'ההמלצה שממנה הגיעה ההצעה בוטלה' where rec_id = old.id and status = 'proposed';
  delete from tasks where source_type = 'recommendation' and source_ref = old.id::text and status <> 'done';
  return old;
end $$;
drop trigger if exists trg_cleanup_removed_rec on public.recommendations;
create trigger trg_cleanup_removed_rec before delete on public.recommendations
  for each row execute function public.cleanup_removed_rec();
