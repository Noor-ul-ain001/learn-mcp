-- Step 7: each company's isolation tier (TENANCY.md).
-- It lives in D1 next to the organization table because the server must know the tier
-- BEFORE it can pick which Neon database to connect to (the tenant router, step 7 part 4).
-- No row = "shared", so every existing company keeps working without a backfill.
create table "tenant" (
  "orgId" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  -- Name of the Hyperdrive binding for an enterprise company's own database (e.g. "TENANT_DB_ENTERPRISE").
  -- Shared companies use the shared HYPERDRIVE binding, so this must be empty for them.
  "databaseBinding" text,
  "createdAt" date not null default current_timestamp,
  check (("tier" = 'shared' and "databaseBinding" is null) or ("tier" = 'enterprise' and "databaseBinding" is not null))
);
