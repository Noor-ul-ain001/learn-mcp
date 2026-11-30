-- 0011: har company ki apni sales playbook (step 10). Server isi se company-playbook skill banata hai.
-- Yeh sirf DATA hai (targets, terms, sign-off steps), model ke liye instructions nahi: skill ise
-- quote karke "company ka data" ke heading ke neeche dikhati hai. Admin update_company_playbook se badalta hai.
-- Baaqi business tables jaisi hifazat: org_id, RLS forced, connector role sirf apni company ki row.

CREATE TABLE company_playbooks (
  org_id          text PRIMARY KEY,
  -- Lambai ki hadd database mein bhi (tool bhi check karta hai): lambi text skill ko phula deti.
  sales_targets   text NOT NULL DEFAULT '' CHECK (length(sales_targets) <= 1000),
  product_terms   text NOT NULL DEFAULT '' CHECK (length(product_terms) <= 1000),
  sign_off_steps  text NOT NULL DEFAULT '' CHECK (length(sign_off_steps) <= 1000),
  -- Har update par +1. Skill ka version isi se banta hai, taake client dobara approval maange.
  version         integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      text
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_playbooks
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Playbook mitai nahi jaati (khali text se saaf hoti hai), is liye DELETE nahi.
GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
