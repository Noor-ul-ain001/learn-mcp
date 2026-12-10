-- The tenant registry: which isolation tier each company is on, and for a
-- dedicated company, which Hyperdrive binding reaches its own database.
--
-- Why here, in the sign-in database, and not in Neon: the router has to know
-- which database to open BEFORE it opens one, and the /mcp guard already reads
-- the membership row here on every request. One joined query gives it the
-- role and the tier together (src/tenant.ts, currentMembership). It holds no
-- business data, only routing facts about an organization.
--
-- A company with no row is on the shared tier. Moving a company to its own
-- database is an operator's job (`npm run tenant:tier`), never a tool's: the
-- server has no tool that writes this table.

create table "tenant" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null check ("tier" in ('shared', 'dedicated')),
  -- TENANT_DB_<NAME>, a Hyperdrive binding in wrangler.jsonc. Required for
  -- dedicated, forbidden for shared.
  "database_binding" text check (
    ("tier" = 'shared' and "database_binding" is null) or
    ("tier" = 'dedicated' and "database_binding" glob 'TENANT_DB_[A-Z0-9]*')
  ),
  "updated_at" date not null default (datetime('now'))
);
