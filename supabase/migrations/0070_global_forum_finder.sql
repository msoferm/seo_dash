-- "איתור קישורים גלובאלי": one shared bank of forums, scanned once for ALL clients.
--   forum_folders  — a main forum (a folder)
--   forum_subs     — its sub-forums (the pages that are actually scanned)
--   forum_scan_notes — the team's explanations/examples, reloaded before every scan
--   forum_scan_runs  — one manual scan (queue + progress)
--   forum_thread_checks — threads already read in depth for a client and found unsuitable (not re-read every scan)
-- The opportunities themselves stay in forum_leads (same card / same reply mechanism as the per-client tab),
-- marked by folder_name. Deleting a folder or a sub-forum only removes it from future scans: its leads keep
-- their folder/sub names and their status, and report_links rows are never touched.

create table if not exists forum_folders (
  id bigserial primary key,
  name text not null,
  url text not null,
  active boolean not null default true,
  last_discovered_at timestamptz,
  created_at timestamptz default now()
);

create table if not exists forum_subs (
  id bigserial primary key,
  folder_id bigint not null references forum_folders on delete cascade,
  name text not null,
  url text not null,
  active boolean not null default true,
  last_scanned_at timestamptz,
  last_scan_threads int,
  last_scan_found int,
  last_scan_note text,
  created_at timestamptz default now()
);
create index if not exists forum_subs_folder_idx on forum_subs(folder_id);

create table if not exists forum_scan_notes (
  id bigserial primary key,
  body text not null,
  created_at timestamptz default now()
);

create table if not exists forum_scan_runs (
  id bigserial primary key,
  status text not null default 'running' check (status in ('running', 'done', 'stopped', 'error')),
  pages_per_sub int not null default 3,
  queue bigint[] not null default '{}',     -- sub-forum ids still waiting
  current_sub_id bigint,
  total int not null default 0,
  done_count int not null default 0,
  found int not null default 0,
  note text,
  started_at timestamptz not null default now(),
  heartbeat_at timestamptz not null default now(),
  finished_at timestamptz
);

create table if not exists forum_thread_checks (
  client_id bigint not null references clients on delete cascade,
  thread_key text not null,
  checked_at timestamptz not null default now(),
  primary key (client_id, thread_key)
);

alter table forum_leads add column if not exists folder_id bigint references forum_folders on delete set null;
alter table forum_leads add column if not exists sub_id bigint references forum_subs on delete set null;
alter table forum_leads add column if not exists folder_name text;     -- kept after the folder is deleted
alter table forum_leads add column if not exists sub_name text;        -- kept after the sub-forum is deleted
alter table forum_leads add column if not exists run_id bigint references forum_scan_runs on delete set null;
alter table forum_leads add column if not exists match_reason text;
alter table forum_leads add column if not exists done_at timestamptz;
alter table forum_leads add column if not exists report_link_id bigint references report_links on delete set null;
create index if not exists forum_leads_global_idx on forum_leads(client_id, folder_id) where folder_name is not null;

alter table forum_folders enable row level security;
alter table forum_subs enable row level security;
alter table forum_scan_notes enable row level security;
alter table forum_scan_runs enable row level security;
alter table forum_thread_checks enable row level security;
drop policy if exists "forum_folders team access" on forum_folders;
create policy "forum_folders team access" on forum_folders for all using (is_team_member()) with check (is_team_member());
drop policy if exists "forum_subs team access" on forum_subs;
create policy "forum_subs team access" on forum_subs for all using (is_team_member()) with check (is_team_member());
drop policy if exists "forum_scan_notes team access" on forum_scan_notes;
create policy "forum_scan_notes team access" on forum_scan_notes for all using (is_team_member()) with check (is_team_member());
drop policy if exists "forum_scan_runs team access" on forum_scan_runs;
create policy "forum_scan_runs team access" on forum_scan_runs for all using (is_team_member()) with check (is_team_member());
drop policy if exists "forum_thread_checks team access" on forum_thread_checks;
create policy "forum_thread_checks team access" on forum_thread_checks for all using (is_team_member()) with check (is_team_member());

-- A renamed folder / sub-forum shows its new name on the opportunities it already has.
create or replace function forum_names_to_leads() returns trigger language plpgsql as $$
begin
  if tg_table_name = 'forum_folders' then
    update forum_leads set folder_name = new.name where folder_id = new.id and folder_name is distinct from new.name;
  else
    update forum_leads set sub_name = new.name where sub_id = new.id and sub_name is distinct from new.name;
  end if;
  return new;
end $$;
drop trigger if exists forum_folders_name_sync on forum_folders;
create trigger forum_folders_name_sync after update of name on forum_folders for each row execute function forum_names_to_leads();
drop trigger if exists forum_subs_name_sync on forum_subs;
create trigger forum_subs_name_sync after update of name on forum_subs for each row execute function forum_names_to_leads();

-- Counts for the screen (per client × folder × status), without loading every lead.
-- A deleted folder keeps its group through the saved name.
create or replace function forum_global_counts()
returns table (client_id bigint, folder_id bigint, folder_name text, status text, n bigint)
language sql stable as $$
  select l.client_id, l.folder_id, l.folder_name, l.status, count(*)
  from forum_leads l
  where l.folder_name is not null
  group by 1, 2, 3, 4
$$;

-- "בוצע": one transaction — the lead is closed and the link is written to the client's manual links
-- (report_links → "קישורים גלובאלי" and the monthly report of the month it was marked in).
-- Marking the same lead again never writes a second link.
create or replace function forum_lead_mark_done(p_id bigint) returns bigint
language plpgsql as $$
declare
  l forum_leads%rowtype;
  v_link bigint;
begin
  select * into l from forum_leads where id = p_id for update;
  if not found then raise exception 'ההזדמנות לא נמצאה'; end if;
  if l.report_link_id is not null then
    select id into v_link from report_links where id = l.report_link_id;
  end if;
  if v_link is null then
    select id into v_link from report_links
      where client_id = l.client_id and link_type = 'פורום' and url = l.thread_url order by id limit 1;
  end if;
  if v_link is null then
    insert into report_links (client_id, link_type, url, done_on)
    values (l.client_id, 'פורום', l.thread_url, (now() at time zone 'Asia/Jerusalem')::date)
    returning id into v_link;
  end if;
  update forum_leads set status = 'done', done_at = coalesce(done_at, now()), report_link_id = v_link where id = p_id;
  return v_link;
end $$;

-- The scan chain takes the next sub-forum atomically, so two overlapping invocations never scan the same one.
create or replace function forum_run_pop(p_run bigint) returns bigint
language plpgsql as $$
declare
  r forum_scan_runs%rowtype;
begin
  select * into r from forum_scan_runs where id = p_run for update;
  if not found or r.status <> 'running' or coalesce(array_length(r.queue, 1), 0) = 0 then return null; end if;
  update forum_scan_runs
    set queue = r.queue[2:], current_sub_id = r.queue[1], heartbeat_at = now()
    where id = p_run;
  return r.queue[1];
end $$;

-- A finished sub-forum: progress + how many opportunities it added. Closes the run when the queue is empty.
create or replace function forum_run_step_done(p_run bigint, p_found int) returns text
language plpgsql as $$
declare
  r forum_scan_runs%rowtype;
begin
  select * into r from forum_scan_runs where id = p_run for update;
  if not found then return 'missing'; end if;
  update forum_scan_runs set
    done_count = r.done_count + 1,
    found = r.found + greatest(coalesce(p_found, 0), 0),
    current_sub_id = null,
    heartbeat_at = now(),
    status = case when r.status = 'running' and coalesce(array_length(r.queue, 1), 0) = 0 then 'done' else r.status end,
    finished_at = case when r.status = 'running' and coalesce(array_length(r.queue, 1), 0) = 0 then now() else r.finished_at end
    where id = p_run;
  return (select status from forum_scan_runs where id = p_run);
end $$;

-- The link type used for forum replies must exist in the shared list.
insert into link_type_presets (name) values ('פורום') on conflict (name) do nothing;
