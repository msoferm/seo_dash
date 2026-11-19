-- Full query × page data for one exact date range (no per-day split).
-- Why: gsc_metrics is stored per query × page × DAY, and at that detail Search Console leaves out a large part of the
-- rows (for one client: 41 detailed clicks against 223 in the daily totals). The same request without the day split
-- returns what the Search Console screen shows. The structure tab fetches the range it is looking at and
-- gsc_page_query_map prefers it; without a fetched range everything works as before.
create table if not exists gsc_range_rows (
  client_id bigint not null references clients on delete cascade,
  date_from text not null,
  date_to text not null,
  page text not null,
  term text not null,
  clicks bigint not null default 0,
  impressions bigint not null default 0,
  position numeric not null default 0
);
create index if not exists gsc_range_rows_range_idx on gsc_range_rows (client_id, date_from, date_to);
create table if not exists gsc_range_fetches (
  client_id bigint not null references clients on delete cascade,
  date_from text not null,
  date_to text not null,
  fetched_at timestamptz not null default now(),
  row_count int not null default 0,
  primary key (client_id, date_from, date_to)
);
alter table gsc_range_rows enable row level security;
alter table gsc_range_fetches enable row level security;
drop policy if exists "gsc_range_rows team access" on gsc_range_rows;
create policy "gsc_range_rows team access" on gsc_range_rows for all using (is_team_member()) with check (is_team_member());
drop policy if exists "gsc_range_fetches team access" on gsc_range_fetches;
create policy "gsc_range_fetches team access" on gsc_range_fetches for all using (is_team_member()) with check (is_team_member());

create or replace function public.gsc_page_query_map(p_client_id bigint, p_from text, p_to text, p_min_impr int default 10)
returns table (page text, term text, clicks bigint, impressions bigint, ctr numeric, "position" numeric)
language sql stable set search_path = '' as $$
  with full_range as (
    select exists (select 1 from public.gsc_range_fetches f where f.client_id = p_client_id and f.date_from = p_from and f.date_to = p_to) as ok
  ), ranged as (
    select r.page, r.term, sum(r.clicks)::bigint as clicks, sum(r.impressions)::bigint as impressions,
      case when sum(r.impressions) > 0 then round(sum(r.clicks)::numeric / sum(r.impressions), 4) else 0 end as ctr,
      case when sum(r.impressions) > 0 then round((sum(r.position * r.impressions) / sum(r.impressions))::numeric, 1) else round(avg(r.position)::numeric, 1) end as "position"
    from public.gsc_range_rows r
    where (select ok from full_range) and r.client_id = p_client_id and r.date_from = p_from and r.date_to = p_to
    group by r.page, r.term
    having sum(r.impressions) >= p_min_impr
  ), daily as (
    select m.page, m.term, sum(m.clicks)::bigint as clicks, sum(m.impressions)::bigint as impressions,
      case when sum(m.impressions) > 0 then round(sum(m.clicks)::numeric / sum(m.impressions), 4) else 0 end as ctr,
      case when sum(m.impressions) > 0 then round((sum(m.position * m.impressions) / sum(m.impressions))::numeric, 1) else round(avg(m.position)::numeric, 1) end as "position"
    from public.gsc_metrics m
    where not (select ok from full_range) and m.client_id = p_client_id
      and m.page is not null and m.page <> '' and m.term is not null and m.term <> ''
      and m.date >= p_from and m.date <= p_to
    group by m.page, m.term
    having sum(m.impressions) >= p_min_impr
  )
  select * from (select * from ranged union all select * from daily) x
  order by x.impressions desc, x.term, x.page
  limit 5000;
$$;
grant execute on function public.gsc_page_query_map(bigint, text, text, int) to authenticated;
