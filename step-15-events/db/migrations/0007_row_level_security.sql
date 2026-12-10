-- 0007: row-level security on every business table (book lessons 19.8, 19.9).
--
-- Until now each tool kept companies apart with its own "where org_id = $1".
-- One forgotten filter would leak. From here the database keeps them apart
-- too: every row of every business table is visible, and writable, only
-- inside a transaction whose company setting (app.tenant_id) matches its
-- org_id. src/db.ts's forTenant() sets it from the verified token.
--
-- ENABLE turns the policies on. FORCE applies them to the table's owner as
-- well (an owner skips them otherwise), so the migration and seed scripts,
-- which run as the owner, must set the company the same way the Worker does.
--
-- One policy per table, for every role (no TO clause means PUBLIC), not only
-- for stockroom_app: a policy for one role would leave every other role
-- seeing nothing at all under FORCE, or everything without it.
--
-- current_setting('app.tenant_id', true): the "true" means a missing setting
-- gives NULL instead of an error, and "org_id = NULL" is never true, so a
-- query outside forTenant() sees no rows and can write none.
--
-- WITH CHECK is the same rule for new and changed rows, so no one can insert
-- a row for another company or move a row into one. (Without a WITH CHECK
-- PostgreSQL would reuse USING, which is also safe. "WITH CHECK (true)" is the
-- dangerous one: it lets a company write rows it can't read back.)

do $$
declare
  t text;
begin
  foreach t in array array['categories', 'products', 'customers', 'orders', 'order_items'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists tenant_isolation on %I', t);
    execute format(
      $p$create policy tenant_isolation on %I
           using (org_id = current_setting('app.tenant_id', true))
           with check (org_id = current_setting('app.tenant_id', true))$p$,
      t);
  end loop;
end
$$;

-- Row-level security doesn't apply to TRUNCATE: it empties the table for every
-- company at once. The connector role was never granted it (0006). The owner
-- has it by default, so take it away too; a migration that really needs it
-- must grant it back to itself, on purpose, in its own file.
revoke truncate on categories, products, customers, orders, order_items from current_user;
