-- Approved structure recommendations drive the content tabs:
--   "ביטויי יעד ועמודי יעד" (approve) → "הצעות שיפור תוכן" (recommendations, one row per job, by department)
--   → "תכנית עבודה" (tasks, built from them) → "בלוג אוטומטי" (blog_posts, with a full writing guide).
-- Status flows back: a blog post written/published/marked done → its recommendation → its plan task.

-- Recommendations that come from an approved structure recommendation
alter table recommendations add column if not exists decision_id bigint references structure_decisions(id) on delete cascade;
alter table recommendations add column if not exists rec_key text;          -- the structure recommendation it came from
alter table recommendations add column if not exists keywords text[] not null default '{}';
alter table recommendations add column if not exists brief jsonb;            -- everything needed to do the job (writing guide, link, meta…)
alter table recommendations add column if not exists approved_at timestamptz;
alter table recommendations add column if not exists blog_post_id bigint;
create index if not exists recommendations_decision_idx on recommendations(decision_id);
create index if not exists recommendations_rec_key_idx on recommendations(client_id, rec_key);

-- The full approved recommendation is kept with the decision
alter table structure_decisions add column if not exists internal_links jsonb;
alter table structure_decisions add column if not exists meta_suggestions jsonb;
alter table structure_decisions add column if not exists outlines jsonb;
alter table structure_decisions add column if not exists rec_snapshot jsonb;

-- Blog proposals made from a recommendation carry its writing guide
alter table blog_posts add column if not exists rec_id bigint references recommendations(id) on delete set null;
alter table blog_posts add column if not exists brief jsonb;
alter table blog_posts add column if not exists word_count int;
alter table blog_posts add column if not exists target_url text;            -- rewrite of an existing page (written as a draft, never a second page)

-- blog → recommendation (→ task, through the existing sync_tasks_from_source trigger)
create or replace function sync_rec_from_blog()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.rec_id is null or new.status is not distinct from old.status then return new; end if;
  if new.status in ('publish', 'draft', 'done') then
    update recommendations set
      status = case when new.status = 'done' then 'done' else 'applied' end,
      applied_note = case
        when new.status = 'done' then 'סומן כבוצע בבלוג האוטומטי'
        when new.status = 'publish' then 'פורסם דרך הבלוג האוטומטי: ' || coalesce(new.url, '')
        else 'נכתב כטיוטה בוורדפרס דרך הבלוג האוטומטי: ' || coalesce(new.url, '') end,
      applied_at = now()
    where id = new.rec_id and status not in ('applied', 'done');
  end if;
  return new;
end $$;

drop trigger if exists trg_sync_rec_blog on blog_posts;
create trigger trg_sync_rec_blog after update of status on blog_posts
  for each row execute function sync_rec_from_blog();

-- recommendation done elsewhere (tasks / content tab) → its pending blog proposal is closed too
create or replace function sync_blog_from_rec()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status in ('applied', 'done') and new.status is distinct from old.status then
    update blog_posts set status = 'done' where rec_id = new.id and status = 'proposed';
  end if;
  return new;
end $$;

drop trigger if exists trg_sync_blog_rec on recommendations;
create trigger trg_sync_blog_rec after update of status on recommendations
  for each row execute function sync_blog_from_rec();
