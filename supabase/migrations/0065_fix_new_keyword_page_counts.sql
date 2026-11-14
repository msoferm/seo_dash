-- Fix "what's new" counts of uploaded files:
--  * the upload function looked up known keywords with a too-long IN list whose error was ignored
--    → every keyword of a file was reported as new;
--  * pages were compared without URL-decoding (Hebrew vs %D7%..) → almost every page was "new".
-- Adds page_count, URL-normalizing helpers, and recomputes new_keywords / new_pages / page_count
-- for existing datasets (old values are kept in a backup table first).

alter table public.uploaded_datasets add column if not exists page_count int;

-- Percent-decode a URL (UTF-8). Returns the input unchanged if it is not valid.
create or replace function public.url_decode(t text) returns text
language plpgsql immutable as $$
declare b bytea := ''::bytea; i int := 1; n int := coalesce(length(t), 0); c text;
begin
  if t is null then return null; end if;
  if position('%' in t) = 0 then return t; end if;
  while i <= n loop
    c := substr(t, i, 1);
    if c = '%' and i + 2 <= n and substr(t, i + 1, 2) ~ '^[0-9A-Fa-f]{2}$' then
      b := b || decode(substr(t, i + 1, 2), 'hex'); i := i + 3;
    else
      b := b || convert_to(c, 'UTF8'); i := i + 1;
    end if;
  end loop;
  return convert_from(b, 'UTF8');
exception when others then return t;
end $$;

-- Page identity used for comparisons: decoded path, no host / query / trailing slash, lower-case.
create or replace function public.page_norm(u text) returns text
language sql immutable as $$
  select lower(regexp_replace(regexp_replace(regexp_replace(public.url_decode(trim(u)), '^https?://[^/]+', '', 'i'), '[?#].*$', ''), '/+$', ''))
$$;

-- Backup of the values being recomputed
create table if not exists public.backup_0065_uploaded_datasets as
  select id, client_id, kw_count, new_keywords, new_pages, now() as backed_up_at from public.uploaded_datasets;

-- page_count: distinct pages per file
update public.uploaded_datasets d set page_count = s.n
from (select dataset_id, count(distinct public.page_norm(page)) n from public.uploaded_rows where page is not null and page <> '' group by dataset_id) s
where s.dataset_id = d.id;
update public.uploaded_datasets set page_count = 0 where page_count is null;

-- new_keywords: only keywords that were first seen for the client by this upload
-- (kw_seen keeps the original first_seen of known keywords, so re-uploads never count as new).
update public.uploaded_datasets d set new_keywords = coalesce((
  select array_agg(distinct k.kw order by k.kw)
  from (
    select trim(public.uploaded_row_kw(r.query, r.keyword, d.source)) kw
    from public.uploaded_rows r where r.dataset_id = d.id
  ) k
  join public.kw_seen s on s.client_id = d.client_id and s.keyword = lower(k.kw)
  where k.kw <> '' and s.first_seen >= d.created_at - interval '1 minute' and s.first_seen <= d.created_at + interval '10 minutes'
), '{}')
where d.new_keywords is not null;

-- new_pages: pages of the file that are not in the site's pages and not in an earlier file
update public.uploaded_datasets d set new_pages = coalesce((
  select array_agg(p.page order by p.page) from (
    select distinct on (public.page_norm(r.page)) r.page
    from public.uploaded_rows r
    where r.dataset_id = d.id and r.page is not null and r.page <> ''
      and not exists (select 1 from public.pages pg where pg.client_id = d.client_id and public.page_norm(pg.url) = public.page_norm(r.page))
      and not exists (select 1 from public.uploaded_rows r2 where r2.client_id = d.client_id and r2.dataset_id < d.id and r2.page is not null and public.page_norm(r2.page) = public.page_norm(r.page))
    order by public.page_norm(r.page)
  ) p
), '{}')
where d.new_pages is not null;
