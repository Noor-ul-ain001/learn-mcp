-- 0017: the audit log of consequential tool calls (step 16).
--
-- One row per call of a tool that can change something (readOnlyHint: false),
-- whatever the outcome: done, refused, needs confirmation or failed. Read
-- tools are logged to the Workers logs only (src/security/audit.ts).
--
-- What a row holds, and what it never holds:
--   - who (user_id), in which company (org_id), which tool, when, the outcome
--     and how long it took, and the request id that ties it to the logs;
--   - NEVER the arguments, a token, a secret or any customer's personal data.
--     `detail` is a short reason chosen by the server (for example
--     "confirmation_mismatch"), never text from the caller.
--
-- The connector role may add rows and read its own company's rows; it may
-- never change or delete one, so a compromised tool can't cover its tracks.

create table if not exists tool_audit (
  org_id      text not null,
  id          bigint generated always as identity,
  at          timestamptz not null default now(),
  user_id     text not null check (length(user_id) <= 100),
  request_id  text not null check (length(request_id) <= 100),
  tool        text not null check (tool ~ '^[a-z_]{1,64}$'),
  outcome     text not null check (outcome in ('ok', 'error', 'refused', 'confirmation_required')),
  detail      text check (detail is null or detail ~ '^[a-z_]{1,64}$'),
  duration_ms integer not null check (duration_ms >= 0),
  primary key (org_id, id)
);
create index if not exists tool_audit_recent on tool_audit (org_id, at desc);

alter table tool_audit enable row level security;
alter table tool_audit force row level security;
drop policy if exists tenant_isolation on tool_audit;
create policy tenant_isolation on tool_audit
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
revoke all on tool_audit from stockroom_app;
revoke truncate on tool_audit from current_user;
grant select, insert on tool_audit to stockroom_app;
