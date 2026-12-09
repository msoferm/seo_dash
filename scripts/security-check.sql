-- Security check, run after every database change:
--   npx supabase db query --linked -f scripts/security-check.sql
-- Every row returned is something to fix (or to explain why it is intentional).
select 'table without RLS' as issue, c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r','p') and not c.relrowsecurity
union all
select 'policy open to everyone (true)', tablename || ' / ' || policyname from pg_policies
  where schemaname = 'public' and (coalesce(qual, '') in ('true', '') and cmd <> 'INSERT' or coalesce(with_check, '') = 'true')
union all
select 'policy for anon/public role', tablename || ' / ' || policyname from pg_policies
  where schemaname = 'public' and (roles && array['anon','public']::name[])
    and coalesce(qual, '') not like '%is_team_member%' and coalesce(with_check, '') not like '%is_team_member%'
union all
select 'function callable by signed-out visitors', p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'execute')
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
union all
select 'function without fixed search_path', p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proconfig is null and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
union all
select 'public storage bucket', id from storage.buckets where public
union all
select 'view without security_invoker', c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'v' and not coalesce(c.reloptions::text[] && array['security_invoker=true','security_invoker=on'], false)
order by 1, 2;
