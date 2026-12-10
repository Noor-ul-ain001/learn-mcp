-- 0011: each company's sales playbook (step 10), the data behind the
-- per-company company-playbook skill.
--
-- An admin sets it with update_company_playbook; the server renders it into
-- the skill for that company's users only. It is stored as plain DATA (a
-- number and short lists of text), never as instructions: the skill quotes it
-- under a heading that says so (src/skills/playbook.ts).
--
-- version goes up by one on every change. It is part of the skill's text, so
-- the skill's digest changes with it and a client that approved the old
-- content sees new content and can ask the user again.
--
-- Same row-level security as every business table; runs on every tenant
-- database (npm run db:migrate -- --all).

create table if not exists company_playbook (
  org_id               text primary key,
  -- The company's monthly revenue target, in its own currency; null = none set.
  monthly_sales_target numeric(14, 2) check (monthly_sales_target >= 0),
  -- Short product terms ("Rice is sold in 5 kg bags only"); at most 10, each at most 200 characters.
  product_terms        text[] not null default '{}'
                       check (cardinality(product_terms) <= 10 and coalesce(length(array_to_string(product_terms, '')), 0) <= 2000),
  -- Sign-off steps, in order ("Orders over 500,000 need the sales manager"); at most 8.
  sign_off_steps       text[] not null default '{}'
                       check (cardinality(sign_off_steps) <= 8 and coalesce(length(array_to_string(sign_off_steps, '')), 0) <= 1280),
  version              integer not null default 1 check (version >= 1),
  updated_at           timestamptz not null default now(),
  -- The admin who last changed it (from the verified token).
  updated_by           text not null
);

alter table company_playbook enable row level security;
alter table company_playbook force row level security;
drop policy if exists tenant_isolation on company_playbook;
create policy tenant_isolation on company_playbook
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on company_playbook from stockroom_app;
grant select, insert, update on company_playbook to stockroom_app;
revoke truncate on company_playbook from current_user;
