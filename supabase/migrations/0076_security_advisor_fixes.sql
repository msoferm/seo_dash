-- Supabase Security Advisor warnings (2026-12-09).

-- 1) Fixed search_path on functions that had none (lint 0011). public + extensions keeps every unqualified name
--    they use resolving exactly as today.
alter function public.url_decode(text) set search_path = public, extensions;
alter function public.page_norm(text) set search_path = public, extensions;
alter function public.forum_names_to_leads() set search_path = public, extensions;
alter function public.forum_global_counts() set search_path = public, extensions;
alter function public.forum_lead_mark_done(bigint) set search_path = public, extensions;
alter function public.forum_run_pop(bigint) set search_path = public, extensions;
alter function public.forum_run_step_done(bigint, integer) set search_path = public, extensions;

-- 2) Trigger functions are not an API (lints 0028/0029). Triggers keep firing: EXECUTE is checked only when a
--    trigger is created, not when it fires.
revoke execute on function public.autolog_report_item() from public, anon, authenticated;
revoke execute on function public.cleanup_removed_rec() from public, anon, authenticated;
revoke execute on function public.sync_blog_from_rec() from public, anon, authenticated;
revoke execute on function public.sync_rec_from_blog() from public, anon, authenticated;
revoke execute on function public.sync_tasks_from_source() from public, anon, authenticated;
revoke execute on function public.unlink_rec_on_blog_delete() from public, anon, authenticated;
revoke execute on function public.forum_names_to_leads() from public, anon, authenticated;

-- 3) Nothing is called before signing in, so signed-out visitors get no functions at all.
--    Signed-in team members still need these (the reset buttons, RLS policies, the forum screens); the reset
--    functions check team membership themselves.
revoke execute on function public.reset_client_tasks(bigint) from public, anon;
revoke execute on function public.reset_client_blog(bigint) from public, anon;
revoke execute on function public.is_team_member() from public, anon;
revoke execute on function public.forum_global_counts() from public, anon;
revoke execute on function public.forum_lead_mark_done(bigint) from public, anon;
revoke execute on function public.forum_run_pop(bigint) from public, anon;
revoke execute on function public.forum_run_step_done(bigint, integer) from public, anon;
revoke execute on function public.url_decode(text) from public, anon;
revoke execute on function public.page_norm(text) from public, anon;
