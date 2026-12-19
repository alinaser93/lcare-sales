-- Initial setup for a NEW project only. Existing deployments use the
-- authenticated access migration directly and never re-seed this table.
begin;
create table public.app_state (
  id text primary key,
  data jsonb not null default '{"sales": []}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.app_state enable row level security;
revoke all on table public.app_state from public, anon, authenticated;
insert into public.app_state (id) values ('lcare-main');
alter publication supabase_realtime add table public.app_state;
commit;
-- No client access until the owner is set in the migration. See README.md.
