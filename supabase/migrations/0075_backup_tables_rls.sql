-- Supabase security alert "rls_disabled_in_public" (2026-12-06): backup tables created with CREATE TABLE AS
-- had no Row-Level Security, so anyone with the project URL and the public key could read, edit or delete them.
-- RLS on with no policies = closed to the app's users; only the service role / database owner can read them.
-- Nothing in the app reads these tables, and their content is not changed.
alter table if exists public.backup_0065_uploaded_datasets enable row level security;
alter table if exists public.backup_0066_uploaded_datasets enable row level security;
alter table if exists public.backup_20261115_structure_ai_analysis enable row level security;
-- Older backups (2026-11-16), in case they were created outside the migrations.
alter table if exists public.backup_20261116_recommendations enable row level security;
alter table if exists public.backup_20261116_tasks enable row level security;
