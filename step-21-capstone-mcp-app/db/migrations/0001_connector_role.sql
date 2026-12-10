-- Stockroom Inventory 0001: the connector role every query runs as.
-- The same least-privilege role as the sales server (its step 5 migration
-- 0006): it can log in, has no BYPASSRLS, owns nothing, and gets only the
-- table rights each later migration grants it. Hyperdrive logs in as it.


do $$
begin
  if not exists (select from pg_roles where rolname = 'stockroom_app') then
    create role stockroom_app;
  end if;
end
$$;

alter role stockroom_app login nobypassrls nocreatedb nocreaterole noreplication noinherit;

revoke create on schema public from public;
revoke all on schema public from stockroom_app;
grant usage on schema public to stockroom_app;

revoke all on public.schema_migrations from stockroom_app;
