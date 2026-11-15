-- Keywords kept OUT of the full AI structure analysis (low impressions / irrelevant), chosen by the team
-- after "סיווג המילים". Unlike excluded_keywords they still show in the keyword list. Restorable.
create table if not exists analysis_skip_keywords (
  id bigserial primary key,
  client_id bigint not null references clients on delete cascade,
  keyword text not null,
  reason text not null check (reason in ('low_impr', 'irrelevant')),
  impressions int,
  note text,
  created_at timestamptz not null default now(),
  unique (client_id, keyword)
);
alter table analysis_skip_keywords enable row level security;
drop policy if exists "analysis_skip_keywords team access" on analysis_skip_keywords;
create policy "analysis_skip_keywords team access" on analysis_skip_keywords for all using (is_team_member()) with check (is_team_member());

-- "New" in an upload = what is still new for the team: never seen before OR seen but not yet reviewed
-- (still light purple in the structure tab). Recompute existing datasets with that definition.
update public.uploaded_datasets d set new_keywords = coalesce((
  select array_agg(distinct k.kw order by k.kw)
  from (select trim(public.uploaded_row_kw(r.query, r.keyword, d.source)) kw from public.uploaded_rows r where r.dataset_id = d.id) k
  join public.kw_seen s on s.client_id = d.client_id and s.keyword = lower(k.kw)
  where k.kw <> '' and (s.acknowledged_at is null or s.acknowledged_at > d.created_at)
    and s.first_seen <= d.created_at + interval '10 minutes'
), '{}')
where d.new_keywords is not null
  and d.id in (select max(id) filter (where kw_count > 0) from public.uploaded_datasets group by client_id);
