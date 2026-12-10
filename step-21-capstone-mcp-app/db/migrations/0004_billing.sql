-- 0004: plans, billing and Stripe events (the self-serve billing extra, as in step 20).
--
-- What each table is for:
--   billing_plan      the three plans (free, pro, team): monthly units, price,
--                     features, and the Stripe price lookup key. A catalogue,
--                     the same for every company, so it has no org_id; the
--                     connector role may only read it.
--   company_plan      each company's plan, kept in step with Stripe by the
--                     webhook. No row = the server's DEFAULT_PLAN (free).
--   checkout_session  every Stripe Checkout session the server created, recorded
--                     against the company that asked for it. The webhook finds
--                     the company HERE, never from Stripe metadata.
--   stripe_event      every Stripe event processed, so a repeated delivery
--                     changes nothing, plus what was done with it.
--   billing_lookup    a narrow index from a Stripe id (a Checkout session or a
--                     subscription) to the company it belongs to. See below.
--
-- Payment details never reach this database: Stripe holds the card; we keep
-- only Stripe's ids (cus_, sub_, cs_test_, evt_).

create table if not exists billing_plan (
  plan_id           text primary key check (plan_id in ('free', 'pro', 'team')),
  name              text not null,
  monthly_units     integer not null check (monthly_units > 0),
  price_usd_cents   integer not null check (price_usd_cents >= 0),
  features          text[] not null default '{}',
  -- The Stripe price is found by this key, so no Stripe id is hard-coded here.
  stripe_lookup_key text unique check (stripe_lookup_key is null or stripe_lookup_key ~ '^[a-z0-9_]{1,64}$')
);

-- Units: one tool call is 1 unit; submitting a purchase order (which starts
-- an approval Workflow) costs more (src/billing/plans.ts). Sized in NOTES.md.
insert into billing_plan (plan_id, name, monthly_units, price_usd_cents, features, stripe_lookup_key) values
  ('free', 'Free',    300,     0, '{}',                  null),
  ('pro',  'Pro',   4000,  2900, '{purchasing}',         'inventory_pro_monthly'),
  ('team', 'Team', 20000,  7900, '{purchasing}',         'inventory_team_monthly')
on conflict (plan_id) do update set
  name = excluded.name, monthly_units = excluded.monthly_units, price_usd_cents = excluded.price_usd_cents,
  features = excluded.features, stripe_lookup_key = excluded.stripe_lookup_key;

revoke all on billing_plan from stockroom_app;
grant select on billing_plan to stockroom_app;

create table if not exists company_plan (
  org_id                 text primary key check (length(org_id) <= 128),
  plan_id                text not null references billing_plan (plan_id),
  status                 text not null check (status in ('active', 'past_due', 'canceled')),
  stripe_customer_id     text check (stripe_customer_id is null or stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  stripe_subscription_id text unique check (stripe_subscription_id is null or stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),
  current_period_end     timestamptz,
  -- The `created` time (Unix seconds) of the newest Stripe event applied. An
  -- older event that arrives late is recorded as stale and changes nothing.
  last_event_at          bigint not null default 0,
  updated_at             timestamptz not null default now()
);

create table if not exists checkout_session (
  org_id       text not null check (length(org_id) <= 128),
  -- Test mode only: a live session id (cs_live_) can't even be stored.
  session_id   text primary key check (session_id ~ '^cs_test_[A-Za-z0-9]{1,250}$'),
  plan_id      text not null references billing_plan (plan_id) check (plan_id <> 'free'),
  created_by   text not null check (length(created_by) <= 128),
  created_at   timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists checkout_session_org on checkout_session (org_id, created_at desc);

create table if not exists stripe_event (
  event_id    text primary key check (event_id ~ '^evt_[A-Za-z0-9_]{1,250}$'),
  org_id      text not null check (length(org_id) <= 128),
  type        text not null check (type ~ '^[a-z_.]{1,100}$'),
  created     bigint not null,
  outcome     text not null check (outcome in ('applied', 'stale', 'ignored')),
  received_at timestamptz not null default now()
);

-- Row-level security, forced, on every company table: the connector role
-- sees and writes only the company set for the transaction.
do $$
declare t text;
begin
  foreach t in array array['company_plan', 'checkout_session', 'stripe_event'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists tenant_isolation on %I', t);
    execute format($p$create policy tenant_isolation on %I
      using (org_id = current_setting('app.tenant_id', true))
      with check (org_id = current_setting('app.tenant_id', true))$p$, t);
    execute format('revoke all on %I from stockroom_app', t);
    -- Row-level security doesn't apply to TRUNCATE: nobody gets it (as in 0017).
    execute format('revoke truncate on %I from current_user', t);
  end loop;
end $$;
grant select, insert, update on company_plan, checkout_session to stockroom_app;
grant select, insert, update on stripe_event to stockroom_app;

-- The webhook's one narrow lookup.
--
-- A Stripe webhook arrives with no signed-in user, so no company is set, and
-- forced row-level security rightly hides every row above. To find which
-- company an event is for, the webhook may ask exactly one question: "which
-- company does this Checkout session (or subscription) belong to?", and get
-- back only the company id.
--
-- billing_lookup holds just that mapping. RLS is ENABLED but not forced, so:
--   - the connector role may INSERT only rows for its own company (the
--     policy's WITH CHECK) and may not SELECT, UPDATE or DELETE at all;
--   - the table's owner, who owns the function below, is exempt from RLS,
--     so the SECURITY DEFINER function can read it.
-- The function takes one exact id and returns one company id: no listing, no
-- other columns, no pattern search.
create table if not exists billing_lookup (
  kind      text not null check (kind in ('checkout_session', 'subscription')),
  stripe_id text not null check (stripe_id ~ '^(cs_test|sub)_[A-Za-z0-9]{1,250}$'),
  org_id    text not null check (length(org_id) <= 128),
  primary key (kind, stripe_id)
);
alter table billing_lookup enable row level security;
alter table billing_lookup no force row level security;
drop policy if exists insert_own_company on billing_lookup;
create policy insert_own_company on billing_lookup for insert
  with check (org_id = current_setting('app.tenant_id', true));
revoke all on billing_lookup from stockroom_app;
revoke truncate on billing_lookup from current_user;
grant insert on billing_lookup to stockroom_app;

create or replace function billing_company_for(p_kind text, p_stripe_id text) returns text
  language sql stable security definer
  set search_path = public, pg_temp
as $$
  select org_id from billing_lookup where kind = p_kind and stripe_id = p_stripe_id
$$;
revoke all on function billing_company_for(text, text) from public;
grant execute on function billing_company_for(text, text) to stockroom_app;
