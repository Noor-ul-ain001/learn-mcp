-- 0008: each company's own settings (book lesson 19.11): per-company rules
-- as data, not per-company code.
--
-- One row per company, under the same row-level security as every business
-- table, so a company can read and change only its own row. A company with no
-- row yet uses the defaults in src/settings.ts. The Worker caches the row in
-- Workers KV under org:<orgId>:settings and clears that key on every update.
--
-- Runs on every tenant database (npm run db:migrate -- --all), like every
-- other migration, so the shared and dedicated databases never drift.

create table if not exists company_settings (
  org_id                  text primary key,
  -- ISO 4217 code: the currency the company's prices and totals are in.
  currency                text not null check (currency ~ '^[A-Z]{3}$'),
  -- The month the company's financial year starts (1 = January, 7 = July).
  fiscal_year_start_month smallint not null check (fiscal_year_start_month between 1 and 12),
  -- Orders at or above this total count as large orders.
  sales_threshold         numeric(14, 2) not null check (sales_threshold >= 0),
  updated_at              timestamptz not null default now(),
  -- The user who last changed them (from the verified token).
  updated_by              text not null
);

alter table company_settings enable row level security;
alter table company_settings force row level security;
drop policy if exists tenant_isolation on company_settings;
create policy tenant_isolation on company_settings
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Read and upsert only; a company never deletes its settings row, and
-- TRUNCATE is never granted (row-level security doesn't apply to it).
revoke all on company_settings from stockroom_app;
grant select, insert, update on company_settings to stockroom_app;
revoke truncate on company_settings from current_user;
