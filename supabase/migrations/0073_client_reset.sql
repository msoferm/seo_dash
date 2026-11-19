-- "איפוס" buttons: the team can clear a client's tasks (content jobs, work plan, SEO-tools audit, structure
-- approvals) or the client's automatic blog, in one click. Nothing is lost: every deleted row is copied first into
-- reset_archive (one batch per click), so a reset can be restored by hand if it was a mistake.
-- Nothing on the client's live site is touched (published WordPress posts stay where they are).

create table if not exists public.reset_archive (
  id bigserial primary key,
  batch_id uuid not null,
  client_id bigint not null,
  scope text not null,          -- tasks | blog
  table_name text not null,
  row_data jsonb not null,
  archived_at timestamptz not null default now(),
  archived_by uuid
);
create index if not exists reset_archive_batch_idx on public.reset_archive(batch_id);
create index if not exists reset_archive_client_idx on public.reset_archive(client_id, archived_at desc);
alter table public.reset_archive enable row level security;
drop policy if exists "reset_archive team read" on public.reset_archive;
create policy "reset_archive team read" on public.reset_archive for select using (public.is_team_member());

-- All tasks of a client: the content jobs (/engine), the work plan (/tasks), the SEO-tools audit issues (/seo-tools)
-- and the structure-tab approvals they came from (so the recommendations can be approved again).
-- Keyword targets set by approvals are kept. Open blog proposals made from a job are marked rejected by the
-- existing cleanup trigger; written articles are not touched.
create or replace function public.reset_client_tasks(p_client_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_batch uuid := gen_random_uuid();
  v_recs int; v_tasks int; v_audit int; v_dec int;
begin
  if not public.is_team_member() then raise exception 'אין הרשאה'; end if;

  insert into reset_archive (batch_id, client_id, scope, table_name, row_data, archived_by)
  select v_batch, p_client_id, 'tasks', 'recommendations', to_jsonb(r), auth.uid() from recommendations r where r.client_id = p_client_id;
  insert into reset_archive (batch_id, client_id, scope, table_name, row_data, archived_by)
  select v_batch, p_client_id, 'tasks', 'tasks', to_jsonb(t), auth.uid() from tasks t where t.client_id = p_client_id;
  insert into reset_archive (batch_id, client_id, scope, table_name, row_data, archived_by)
  select v_batch, p_client_id, 'tasks', 'audit_issues', to_jsonb(a), auth.uid() from audit_issues a where a.client_id = p_client_id;
  insert into reset_archive (batch_id, client_id, scope, table_name, row_data, archived_by)
  select v_batch, p_client_id, 'tasks', 'structure_decisions', to_jsonb(d), auth.uid() from structure_decisions d where d.client_id = p_client_id;
  insert into reset_archive (batch_id, client_id, scope, table_name, row_data, archived_by)
  select v_batch, p_client_id, 'tasks', 'blog_posts', to_jsonb(b), auth.uid() from blog_posts b
  where b.client_id = p_client_id and b.status = 'proposed' and b.rec_id is not null;

  delete from recommendations where client_id = p_client_id; get diagnostics v_recs = row_count;
  delete from tasks where client_id = p_client_id; get diagnostics v_tasks = row_count;
  delete from audit_issues where client_id = p_client_id; get diagnostics v_audit = row_count;
  delete from structure_decisions where client_id = p_client_id; get diagnostics v_dec = row_count;

  return jsonb_build_object('batch_id', v_batch, 'recommendations', v_recs, 'tasks', v_tasks, 'audit_issues', v_audit, 'decisions', v_dec);
end $$;
revoke all on function public.reset_client_tasks(bigint) from public;
grant execute on function public.reset_client_tasks(bigint) to authenticated;

-- The automatic blog of a client: all its articles/proposals and month folders. The WordPress connection and
-- schedule stay. Posts already published on WordPress stay on the site.
create or replace function public.reset_client_blog(p_client_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_batch uuid := gen_random_uuid();
  v_posts int; v_folders int;
begin
  if not public.is_team_member() then raise exception 'אין הרשאה'; end if;

  insert into reset_archive (batch_id, client_id, scope, table_name, row_data, archived_by)
  select v_batch, p_client_id, 'blog', 'blog_posts', to_jsonb(b), auth.uid() from blog_posts b where b.client_id = p_client_id;
  insert into reset_archive (batch_id, client_id, scope, table_name, row_data, archived_by)
  select v_batch, p_client_id, 'blog', 'blog_folders', to_jsonb(f), auth.uid() from blog_folders f where f.client_id = p_client_id;

  delete from blog_posts where client_id = p_client_id; get diagnostics v_posts = row_count;
  delete from blog_folders where client_id = p_client_id; get diagnostics v_folders = row_count;

  return jsonb_build_object('batch_id', v_batch, 'posts', v_posts, 'folders', v_folders);
end $$;
revoke all on function public.reset_client_blog(bigint) from public;
grant execute on function public.reset_client_blog(bigint) to authenticated;

-- Structure tab: the details of ONE recommendation (internal links, titles, outlines) are written in a single
-- statement, so several recommendations prepared in parallel ("סרוק קישורים פנימיים לכל ההמלצות") don't
-- overwrite each other's results.
create or replace function public.set_structure_rec_details(p_client_id bigint, p_key text, p_details jsonb)
returns void
language sql
set search_path = public
as $$
  update structure_ai_analysis s
  set recs = (
    select coalesce(jsonb_agg(case when e.r->>'key' = p_key then e.r || jsonb_build_object('details', p_details) else e.r end order by e.n), '[]'::jsonb)
    from jsonb_array_elements(s.recs) with ordinality as e(r, n)
  )
  where s.client_id = p_client_id;
$$;
grant execute on function public.set_structure_rec_details(bigint, text, jsonb) to authenticated, service_role;
