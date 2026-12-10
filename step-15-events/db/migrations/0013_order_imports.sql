-- 0013: background order imports (step 12).
--
-- bulk_import_orders records one row in "imports", then sends the CSV's rows
-- to a queue in batches. The queue consumer writes one "import_rows" row per
-- CSV row, in the SAME transaction as the order it makes, keyed by
-- (org_id, import_id, row_no). Queues deliver at least once, so a batch can
-- arrive twice: the second time every row is already recorded and is skipped,
-- so a retry never makes a second order. get_import_status counts these rows.
--
-- Both tables carry org_id and are under the same row-level security as every
-- business table. Runs on every tenant database.

create table if not exists imports (
  org_id         text not null,
  import_id      uuid not null,
  -- The admin who started it (from the verified token). The consumer
  -- re-checks this user's CURRENT role before every batch.
  started_by     text not null,
  label          text check (length(label) <= 120),
  total_rows     integer not null check (total_rows between 1 and 2000),
  -- queued: waiting or in progress; done: every row recorded;
  -- refused: stopped because the user who started it lost the right.
  status         text not null default 'queued' check (status in ('queued', 'done', 'refused')),
  refused_reason text check (length(refused_reason) <= 300),
  created_at     timestamptz not null default now(),
  finished_at    timestamptz,
  primary key (org_id, import_id)
);

create table if not exists import_rows (
  org_id    text not null,
  import_id uuid not null,
  -- The CSV line number (the header is line 1), so a person can find the row.
  row_no    integer not null check (row_no >= 2),
  ok        boolean not null,
  -- The order the row became; null when it failed.
  order_no  text,
  -- Why it failed, written for the user; null when it worked.
  reason    text check (length(reason) <= 300),
  primary key (org_id, import_id, row_no),
  foreign key (org_id, import_id) references imports (org_id, import_id) on delete cascade
);

do $$
declare t text;
begin
  foreach t in array array['imports', 'import_rows'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists tenant_isolation on %I', t);
    execute format($p$create policy tenant_isolation on %I
      using (org_id = current_setting('app.tenant_id', true))
      with check (org_id = current_setting('app.tenant_id', true))$p$, t);
    execute format('revoke all on %I from stockroom_app', t);
    execute format('revoke truncate on %I from current_user', t);
  end loop;
end $$;

grant select, insert, update on imports to stockroom_app;
grant select, insert on import_rows to stockroom_app;
