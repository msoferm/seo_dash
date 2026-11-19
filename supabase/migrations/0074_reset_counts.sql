-- reset_client_tasks: report how many rows the team saw, counted before deleting (0073 counted after the
-- cleanup trigger had already removed the tasks of deleted jobs).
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

  -- Counted before deleting: removing a job also removes its open tasks (cleanup trigger).
  select count(*) into v_recs from recommendations where client_id = p_client_id;
  select count(*) into v_tasks from tasks where client_id = p_client_id;
  select count(*) into v_audit from audit_issues where client_id = p_client_id;
  select count(*) into v_dec from structure_decisions where client_id = p_client_id;

  delete from recommendations where client_id = p_client_id;
  delete from tasks where client_id = p_client_id;
  delete from audit_issues where client_id = p_client_id;
  delete from structure_decisions where client_id = p_client_id;

  return jsonb_build_object('batch_id', v_batch, 'recommendations', v_recs, 'tasks', v_tasks, 'audit_issues', v_audit, 'decisions', v_dec);
end $$;
revoke all on function public.reset_client_tasks(bigint) from public;
grant execute on function public.reset_client_tasks(bigint) to authenticated;
