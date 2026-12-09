-- Found by scripts/security-check.sql (2026-12-09).
-- 1) No function is callable by signed-out visitors (they run with the caller's permissions, so they returned
--    nothing — closed anyway). Signed-in team members keep them.
revoke execute on function public.approve_structure_decision(jsonb, jsonb) from public, anon;
revoke execute on function public.client_pages(bigint) from public, anon;
revoke execute on function public.gsc_page_query_map(bigint, text, text, integer) from public, anon;
revoke execute on function public.gsc_page_stats(bigint, text, text) from public, anon;
revoke execute on function public.gsc_query_opportunities(bigint, text, text) from public, anon;
revoke execute on function public.impact_diagnostics(bigint) from public, anon;
revoke execute on function public.impact_stats(bigint) from public, anon;
revoke execute on function public.set_structure_rec_details(bigint, text, jsonb) from public, anon;
revoke execute on function public.uploaded_keywords(bigint) from public, anon;
revoke execute on function public.uploaded_row_kw(text, text, text) from public, anon;
revoke execute on function public.trg_set_updated_at() from public, anon, authenticated;

-- 2) The team list: a signed-in user who is not on the team sees only their own row (that's all the app reads,
--    to decide whether to let them in). Team members see the list as before.
drop policy if exists "team_members read authenticated" on public.team_members;
create policy "team_members read own or team" on public.team_members
  for select to authenticated using (user_id = auth.uid() or public.is_team_member());

-- 3) Future functions: not executable by signed-out visitors unless granted on purpose.
alter default privileges in schema public revoke execute on functions from anon, public;
