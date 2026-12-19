-- Run once as the database administrator. Supply lcare.sales_owner in this
-- transaction with the confirmed owner's Auth UUID. No customer rows are copied.
begin;
set local lock_timeout = '5s';

create schema lcare_sales_private;
revoke all on schema lcare_sales_private from public, anon, authenticated;
grant usage on schema lcare_sales_private to authenticated;

create table lcare_sales_private.owner (
  singleton boolean primary key default true check (singleton),
  user_id uuid not null unique references auth.users(id) on delete cascade
);
revoke all on table lcare_sales_private.owner from public, anon, authenticated;
alter table lcare_sales_private.owner enable row level security;

do $pin$
begin
  insert into lcare_sales_private.owner (user_id)
    select u.id from auth.users u
    where u.id = nullif(current_setting('lcare.sales_owner', true), '')::uuid
      and u.email_confirmed_at is not null and u.deleted_at is null and not u.is_anonymous
      and (u.banned_until is null or u.banned_until <= now())
      and exists (select 1 from auth.identities i where i.user_id=u.id and i.provider='email');
  if not found then raise exception 'Confirmed sales owner required'; end if;
end
$pin$;

-- Only this private function reads Auth or the owner mapping. It returns a
-- boolean for the calling session, never a list of users or an arbitrary ID.
create function lcare_sales_private.is_owner()
returns boolean language sql stable security definer set search_path = ''
as $function$
  select exists (
    select 1 from lcare_sales_private.owner o
    join auth.users u on u.id=o.user_id
    join auth.sessions s on s.user_id=u.id
    where u.id=(select auth.uid())
      and u.email_confirmed_at is not null and u.deleted_at is null and not u.is_anonymous
      and (u.banned_until is null or u.banned_until <= now())
      and s.id::text=(select auth.jwt()->>'session_id')
      and (s.not_after is null or s.not_after > now())
  )
$function$;
revoke all on function lcare_sales_private.is_owner() from public, anon, authenticated;
grant execute on function lcare_sales_private.is_owner() to authenticated;

create function public.lcare_sales_access()
returns boolean language sql stable security invoker set search_path = ''
as $function$
  select lcare_sales_private.is_owner()
$function$;
revoke all on function public.lcare_sales_access() from public, anon, authenticated;
grant execute on function public.lcare_sales_access() to authenticated;

create function lcare_sales_private.next_version()
returns trigger language plpgsql security invoker set search_path = ''
as $function$
begin
  if jsonb_typeof(new.data->'sales') is distinct from 'array' then
    raise exception 'Invalid sales data';
  end if;
  new.updated_at := greatest(clock_timestamp(), old.updated_at + interval '1 millisecond');
  return new;
end
$function$;
revoke all on function lcare_sales_private.next_version() from public, anon, authenticated;

lock table public.app_state in access exclusive mode;
alter table public.app_state enable row level security;
drop policy if exists "allow read app_state" on public.app_state;
drop policy if exists "allow write app_state" on public.app_state;
drop policy if exists "allow update app_state" on public.app_state;
do $check$
begin
  if exists (select from pg_policies where schemaname='public' and tablename='app_state') then
    raise exception 'Unexpected app_state policies. Review before migration.';
  end if;
  if not exists (select from public.app_state where id='lcare-main' and updated_at is not null
                 and jsonb_typeof(data->'sales')='array') then
    raise exception 'Sales workspace missing or invalid';
  end if;
end
$check$;

revoke all on table public.app_state from public, anon, authenticated;
revoke all (id, data, updated_at) on public.app_state from public, anon, authenticated;
grant select on table public.app_state to authenticated;
grant update (data) on table public.app_state to authenticated;
create policy sales_owner_read on public.app_state for select to authenticated
  using (id='lcare-main' and (select public.lcare_sales_access()));
create policy sales_owner_update on public.app_state for update to authenticated
  using (id='lcare-main' and (select public.lcare_sales_access()))
  with check (id='lcare-main' and (select public.lcare_sales_access()));
create trigger lcare_sales_next_version before update of data on public.app_state
  for each row when (old.id='lcare-main') execute function lcare_sales_private.next_version();

notify pgrst, 'reload schema';
commit;
