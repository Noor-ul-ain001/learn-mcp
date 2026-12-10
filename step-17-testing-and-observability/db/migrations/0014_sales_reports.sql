-- 0014: year-end sales reports built by a Cloudflare Workflow (step 13).
--
-- start_sales_report writes the row (stage 'queued') and starts a Workflow
-- run whose instance id is report_id. Each Workflow step moves the stage on,
-- saves the finished summary, then waits for an admin's approval before
-- 'published'. Every write is an UPDATE of this one row to a fixed value, so
-- a step that is retried after a crash leaves the same row behind.
--
-- Under the same row-level security as every business table; runs on every
-- tenant database.

create table if not exists sales_reports (
  org_id       text not null,
  report_id    uuid not null,
  -- The user who started it (from the verified token).
  started_by   text not null,
  year         integer not null check (year between 2000 and 2100),
  stage        text not null default 'queued'
               check (stage in ('queued', 'reading', 'computing', 'waiting_for_approval', 'published', 'refused', 'expired', 'failed')),
  -- The finished report: totals by month, top products and customers (a few KB).
  summary      jsonb,
  approved_by  text,
  -- Why it was refused, expired or failed, written for the user.
  reason       text check (length(reason) <= 300),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  published_at timestamptz,
  primary key (org_id, report_id)
);
create index if not exists sales_reports_recent_idx on sales_reports (org_id, created_at desc);

alter table sales_reports enable row level security;
alter table sales_reports force row level security;
drop policy if exists tenant_isolation on sales_reports;
create policy tenant_isolation on sales_reports
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

revoke all on sales_reports from stockroom_app;
grant select, insert, update on sales_reports to stockroom_app;
revoke truncate on sales_reports from current_user;
