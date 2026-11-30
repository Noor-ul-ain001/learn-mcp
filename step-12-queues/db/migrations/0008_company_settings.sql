-- 0008: har company ki apni settings (book lesson 19.11: per-company rules without per-company code).
-- Ek company = ek row. Business data jaisi hi hifazat: org_id, RLS forced, connector role sirf row ke kaam.
-- Tools inhein Workers KV mein cache karte hain (org:<orgId>:settings), update par cache saaf hota hai.

CREATE TABLE company_settings (
  org_id                  text PRIMARY KEY,
  -- Amounts kis currency mein dikhein. Abhi sab data PKR mein hai; yeh sirf dikhane ki setting hai.
  currency                text NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'AED', 'SAR', 'GBP', 'EUR')),
  -- Financial year kis mahine se shuru (Pakistan mein July = 7).
  fiscal_year_start_month smallint NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- Is se bara order "large order" gina jata hai (PKR). 0 = koi had nahi.
  sales_threshold         numeric(12, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- Kis user ne aakhri dafa badla (D1 user id). Sirf record ke liye.
  updated_by              text
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_settings
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Settings mitai nahi jaatin, is liye DELETE nahi.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
