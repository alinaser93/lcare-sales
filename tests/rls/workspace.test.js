// All fixtures use an ephemeral, in-memory PostgreSQL engine. No service credentials or network.
import { PGlite } from '@electric-sql/pglite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const load = name => readFile(new URL('../../' + name, import.meta.url), 'utf8');
const migration = await load('supabase/migrations/20261219183752_protect_sales_workspace.sql');
const owner = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
const session = '20000000-0000-4000-8000-000000000001';
const another = '20000000-0000-4000-8000-000000000002';

test('lockdown of existing sales table', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const rows = async q => (await db.query(q)).rows;
  const value = async q => Object.values((await rows(q))[0])[0];
  const asUser = async (sub, sid) => {
    await db.exec('reset role; set role authenticated');
    await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({sub, session_id:sid})]);
  };
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create publication supabase_realtime;
    create schema auth;
    create table auth.users(id uuid primary key, email_confirmed_at timestamptz default now(),
      deleted_at timestamptz, banned_until timestamptz, is_anonymous boolean default false);
    create table auth.identities(user_id uuid, provider text);
    create table auth.sessions(id uuid primary key, user_id uuid, not_after timestamptz);
    create function auth.jwt() returns jsonb language sql stable as $$select nullif(current_setting('request.jwt.claims',true),'')::jsonb$$;
    create function auth.uid() returns uuid language sql stable as $$select (auth.jwt()->>'sub')::uuid$$;
    insert into auth.users(id) values ('${owner}'), ('${other}');
    insert into auth.identities values ('${owner}', 'email'), ('${other}', 'email');
    insert into auth.sessions values ('${session}','${owner}',null), ('${another}','${other}',null);
  `);
  await db.exec(await load('supabase-setup.sql'));
  await db.exec(`
    update public.app_state set data='{"sales":[{"test":true}]}', updated_at='2025-01-01Z';
    insert into public.app_state (id) values ('another');
    grant all on public.app_state to public, anon, authenticated, service_role;
    create policy "allow read app_state" on public.app_state for select using(true);
    create policy "allow write app_state" on public.app_state for insert with check(true);
    create policy "allow update app_state" on public.app_state for update using(true) with check(true);
  `);
  await t.test('aborts cleanly if owner is absent', async () => {
    await assert.rejects(db.exec(migration), /Confirmed sales owner/);
    await db.exec('rollback');
  });
  await db.exec(migration.replace('begin;', `begin; set local lcare.sales_owner='${owner}';`));
  await t.test('anonymous permissions removed, service access unaffected', async () => {
    assert.equal(await value("select has_table_privilege('service_role','public.app_state','SELECT')"),true);
    await db.exec('set role anon');
    for (const q of ['select data from public.app_state','update public.app_state set data=data',
      'delete from public.app_state', 'select public.lcare_sales_access()']) {
      await assert.rejects(db.query(q), /permission denied/);
    }
  });
  await t.test('other verified user, absent or mismatched session cannot access records', async () => {
    for (const ids of [[other,another],[owner,another],[owner,undefined]]) {
      await asUser(...ids);
      assert.equal(await value('select public.lcare_sales_access()'),false);
      assert.deepEqual(await rows('select data from public.app_state'),[]);
      assert.deepEqual(await rows('update public.app_state set data=data returning id'),[]);
      await assert.rejects(db.query('select * from lcare_sales_private.owner'), /permission denied/);
    }
  });
  await t.test('original data intact, owner can only edit data for one workspace', async () => {
    await asUser(owner, session);
    assert.equal(await value('select public.lcare_sales_access()'),true);
    assert.deepEqual(await rows('select id, data from public.app_state'),[{id:'lcare-main',data:{sales:[{test:true}]}}]);
    for (const q of ["insert into public.app_state(id) values ('oops')", 'delete from public.app_state',
      "update public.app_state set id='oops'",'update public.app_state set updated_at=now()',
      'truncate public.app_state']) await assert.rejects(db.query(q), /permission denied/);
    await assert.rejects(db.query("update public.app_state set data='{}'"), /Invalid sales data/);
  });
  await t.test('server changes version and rejects stale edits', async () => {
    const write = "update public.app_state set data='{ \"sales\":[1,2] }' where id='lcare-main' and updated_at='2025-01-01Z' returning updated_at";
    assert.equal((await rows(write)).length,1);
    assert.equal((await rows(write)).length,0);
  });
  await t.test('revoked or expired session cannot read or write', async () => {
    for (const op of ["update auth.sessions set not_after = now() - interval '1 day'",'delete from auth.sessions']) {
      await db.exec('reset role; ' + op);
      await asUser(owner,session);
      assert.equal(await value('select public.lcare_sales_access()'),false);
      assert.deepEqual(await rows('select data from public.app_state'),[]);
      assert.deepEqual(await rows('update public.app_state set data=data returning id'),[]);
    }
  });
});
