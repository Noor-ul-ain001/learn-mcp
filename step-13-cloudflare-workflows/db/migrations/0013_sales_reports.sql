-- 0013: saal ki sales report (step 13). Cloudflare Workflow "generate_sales_report" ise banata hai:
-- orders pages mein parhta hai, totals nikaalta hai, report yahan save karta hai, phir admin ki approval ka
-- intezar karta hai aur publish karta hai. Har run ki ek row, report_id = Workflow instance ka id.
-- Baaqi business tables jaisi hifazat: org_id har key mein, RLS forced, connector role sirf apni company.

CREATE TABLE sales_reports (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  report_id     uuid        NOT NULL,                      -- Workflow instance id (run ID)
  created_by    text        NOT NULL,                      -- jis user ne start kiya (verified token se)
  year          integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- running -> awaiting_approval -> published. refused: kisi ka haq chala gaya. expired: approval waqt par nahi aayi.
  -- failed: koi step retries ke baad bhi na chala.
  status        text        NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  step          text        NOT NULL DEFAULT 'starting' CHECK (length(step) <= 100),  -- model ke liye "abhi kya ho raha hai"
  summary       jsonb,                                     -- mukammal report (chhoti: mahine, top products, top customers)
  reason        text        CHECK (length(reason) <= 500), -- refused/expired/failed ki wajah
  approved_by   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  PRIMARY KEY (org_id, report_id)
);

CREATE INDEX sales_reports_recent_idx ON sales_reports (org_id, created_at DESC);

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, stockroom_app, neondb_owner;

-- Report mitai nahi jaati (history); Workflow sirf status, step aur summary badalta hai.
GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;
