-- 0017: billing (step 20). Plans, har company ka plan, Checkout sessions aur Stripe events.
--
-- Billing "control plane" data hai (jaise D1 ki tenant table): hamesha SHARED database mein, enterprise company ka bhi,
-- kyunke Stripe ka webhook pehle se nahi jaanta kaun si company hai. Migration har database par chalti hai (schema
-- ek jaisa), lekin server sirf shared database ki tables use karta hai (src/billing.ts, forBilling).
--
--   plans              teen plans (free, pro, team): har mahine kitni tool calls, aur background kaam (imports, reports) ki ijazat
--   company_billing    har company ka plan, Stripe customer/subscription, aur aakhri lagaya gaya Stripe event ka waqt
--   checkout_sessions  server ne kis company ke liye kaun sa Checkout session banaya: webhook company YAHIN se dhoondta hai,
--                      Stripe ke metadata se kabhi nahi
--   stripe_events      har Stripe event ek dafa (event id unique): dobara aaya event kuch nahi badalta

CREATE TABLE plans (
  plan_id       text    PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  name          text    NOT NULL,
  rank          int     NOT NULL UNIQUE,
  monthly_calls int     NOT NULL CHECK (monthly_calls > 0),
  background    boolean NOT NULL,           -- bulk imports aur sales reports (Queues, Workflows) chala sakte hain?
  price_usd     int     NOT NULL CHECK (price_usd >= 0),
  lookup_key    text    UNIQUE              -- Stripe price ka lookup_key (free ka koi price nahi)
);

INSERT INTO plans (plan_id, name, rank, monthly_calls, background, price_usd, lookup_key) VALUES
  ('free', 'Free', 0, 300, false, 0, NULL),
  ('pro', 'Pro', 1, 5000, true, 19, 'stockroom_pro_monthly'),
  ('team', 'Team', 2, 25000, true, 49, 'stockroom_team_monthly');

-- Plans sab ke liye ek jaise hain (koi company data nahi): sirf parhne ki ijazat, koi RLS nahi.
GRANT SELECT ON plans TO stockroom_app;

CREATE TABLE company_billing (
  org_id                 text        PRIMARY KEY CHECK (org_id <> ''),
  plan_id                text        NOT NULL DEFAULT 'free' REFERENCES plans (plan_id),
  status                 text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'canceled')),
  stripe_customer_id     text        UNIQUE,
  stripe_subscription_id text        UNIQUE,
  -- Aakhri lagaye gaye Stripe event ka "created" (unix seconds). Is se purana event aaye to nazar-andaz (out of order).
  last_event_at          bigint      NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE checkout_sessions (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  session_id   text        PRIMARY KEY CHECK (session_id LIKE 'cs_%'),
  plan_id      text        NOT NULL REFERENCES plans (plan_id),
  created_by   text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX checkout_sessions_org_idx ON checkout_sessions (org_id, created_at DESC);

CREATE TABLE stripe_events (
  event_id    text        PRIMARY KEY CHECK (event_id LIKE 'evt_%'),
  org_id      text        NOT NULL CHECK (org_id <> ''),
  type        text        NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Row-level security: har company sirf apni billing rows dekhe ya likhe.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_billing', 'checkout_sessions', 'stripe_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO stockroom_app
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$, t);
    EXECUTE format('REVOKE TRUNCATE ON %I FROM PUBLIC, stockroom_app', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON company_billing, checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;

-- Webhook ko company chahiye, lekin RLS company ke baghair kuch nahi dikhati. Yeh do functions SIRF org_id lautate hain
-- (owner ke haq se, SECURITY DEFINER), aur sirf hamare apne record se: Checkout session id ya Stripe subscription id.
-- Phir webhook usi company ke tenant transaction mein (RLS ke neeche) kaam karta hai.
CREATE FUNCTION billing_org_for_session(p_session text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT org_id FROM checkout_sessions WHERE session_id = p_session $$;

CREATE FUNCTION billing_org_for_subscription(p_subscription text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT org_id FROM company_billing WHERE stripe_subscription_id = p_subscription $$;

REVOKE ALL ON FUNCTION billing_org_for_session(text), billing_org_for_subscription(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_org_for_session(text), billing_org_for_subscription(text) TO stockroom_app;
