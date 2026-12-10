-- The connector role: the only role the Worker uses (through Hyperdrive).
--
-- Two roles, two jobs:
--   neondb_owner   owns the tables and runs these migrations. Only the
--                  migration and seed scripts on your computer use it.
--   stockroom_app  reads and writes business rows. It can't create, alter or
--                  drop anything, can't TRUNCATE, and has NO BYPASSRLS, so the
--                  row-level security policies (migration 0007) apply to it.
--
-- Why in SQL and not the Neon console: a role made in the console, the CLI or
-- the API joins neon_superuser, which has BYPASSRLS and would skip every
-- policy. A role made with CREATE ROLE gets only what is granted here.
--
-- No password here, because this file is committed. Set it with
-- `npm run db:connector`, which keeps it in your git-ignored files only.

do $$
begin
  if not exists (select from pg_roles where rolname = 'stockroom_app') then
    create role stockroom_app;
  end if;
end
$$;

-- Stated in full every time, so a role that already existed is put right too.
-- Not NOSUPERUSER: on Neon the owner isn't a superuser, and Postgres refuses
-- to let a non-superuser name that attribute at all ("permission denied to
-- alter role"). A role made by a non-superuser can never be one, and the
-- tests check rolsuper is false.
alter role stockroom_app login nobypassrls nocreatedb nocreaterole noreplication noinherit;

-- No CREATE on the schema: the role can't add tables, views or functions.
revoke create on schema public from public;
revoke all on schema public from stockroom_app;
grant usage on schema public to stockroom_app;

-- Business rows only. Identity columns fill themselves, so no sequence grant
-- is needed to insert. TRUNCATE is never granted: row-level security doesn't
-- apply to it, so it would empty every company's rows at once.
revoke all on categories, products, customers, orders, order_items from stockroom_app;
grant select, insert, update, delete on categories, products, customers, orders, order_items to stockroom_app;

-- The migration log stays the owner's.
revoke all on public.schema_migrations from stockroom_app;

-- compare_designs reads the old spreadsheet. It is the one shared sample
-- sheet (no org_id, no company's data), so read-only access is enough.
revoke all on schema staging from stockroom_app;
grant usage on schema staging to stockroom_app;
grant select on staging.flat_sales, staging.sales_1nf to stockroom_app;
