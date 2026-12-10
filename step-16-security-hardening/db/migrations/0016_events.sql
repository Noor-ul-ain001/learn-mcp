-- 0016: business events (step 15), with the transactional outbox pattern.
--
-- An event is written to event_outbox in the SAME transaction as the change
-- that caused it (create_order, a draft submitted, an imported row). So:
--   - an order that rolls back leaves no event behind;
--   - an order that commits always has its event, even if the queue send
--     after the commit fails (the consumer and the sweeper find it later);
--   - polling clients read this table directly, so they never miss one.
-- The queue consumer delivers new rows to webhook subscribers and then sets
-- published_at.

-- The monthly sales target that sales.threshold_reached watches, per company
-- (book lesson 19.11: per-company rules as data). Separate from
-- sales_threshold, which is the large-ORDER threshold.
alter table company_settings
  add column if not exists monthly_sales_target numeric(14, 2) not null default 1000000
  check (monthly_sales_target >= 0);

create table if not exists event_outbox (
  org_id       text not null,
  -- Ordering and the poll cursor: strictly increasing within a database.
  seq          bigint generated always as identity,
  -- The event's stable id, the same in every delivery and every retry, so a
  -- client that receives it twice can ignore the copy.
  event_id     uuid not null default gen_random_uuid(),
  name         text not null check (name in ('order.created', 'sales.threshold_reached')),
  -- What makes the event unique in the business: the order number for
  -- order.created, "<month>:<target>" for sales.threshold_reached. The unique
  -- index below makes a repeated write (a retried import row) a no-op.
  dedupe_key   text not null check (length(dedupe_key) <= 100),
  -- The payload: small, actionable, no personal data (see src/events/contracts.ts).
  data         jsonb not null,
  -- The tenant envelope of the request that caused it (who and which request).
  caused_by    text not null,
  request_id   text not null,
  created_at   timestamptz not null default now(),
  published_at timestamptz,
  primary key (org_id, seq),
  unique (org_id, event_id),
  unique (org_id, name, dedupe_key)
);
create index if not exists event_outbox_unpublished on event_outbox (org_id, seq) where published_at is null;

-- Which users of a company hold webhook subscriptions. The subscriptions
-- themselves (URL, secret, expiry) live in each user's UserState Durable
-- Object; this index is how a company-wide event finds those users.
create table if not exists event_subscribers (
  org_id     text not null,
  user_id    text not null,
  updated_at timestamptz not null default now(),
  primary key (org_id, user_id)
);

do $$
declare t text;
begin
  foreach t in array array['event_outbox', 'event_subscribers'] loop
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

-- Events are facts: the connector may add them and mark them published, never
-- change what happened or delete them.
grant select, insert on event_outbox to stockroom_app;
grant update (published_at) on event_outbox to stockroom_app;
grant select, insert, update, delete on event_subscribers to stockroom_app;
