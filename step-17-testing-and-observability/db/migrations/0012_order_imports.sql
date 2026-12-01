-- 0012: bulk order imports (step 12). bulk_import_orders ek import record karta hai aur rows ko queue par bhejta hai;
-- Worker ka queue consumer har row ko order banata hai. Queue "at least once" deliver karti hai (ek message do dafa
-- bhi aa sakta hai), is liye har row ka natija import_rows mein (import_id, row_no) key par likha jata hai:
-- wahi row dobara aaye to INSERT ... ON CONFLICT DO NOTHING kuch nahi karta, aur order dobara nahi banta.
-- Dono tables baaqi business tables jaisi: org_id har key mein, RLS forced, connector role sirf apni company.

CREATE TABLE imports (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  import_id      uuid        NOT NULL,
  created_by     text        NOT NULL,                 -- user jis ne import shuru kiya (verified token se)
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  -- queued: rows queue par hain. refused: consumer ne rok diya (user hata/demote hua), reason mein wajah.
  -- failed: rows queue par bheji hi nahi ja sakin. "Mukammal" hona import_rows ki ginti se nikalta hai.
  status         text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'refused', 'failed')),
  reason         text        CHECK (length(reason) <= 500),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
  org_id     text    NOT NULL,
  import_id  uuid    NOT NULL,
  row_no     integer NOT NULL CHECK (row_no > 0),      -- CSV mein data row ka number (header ke baad 1 se)
  ok         boolean NOT NULL,
  order_no   text,                                     -- ok = true: bana hua order
  error      text    CHECK (length(error) <= 300),     -- ok = false: model aur user ke liye wajah
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE,
  CHECK ((ok AND order_no IS NOT NULL) OR (NOT ok AND error IS NOT NULL))
);

CREATE INDEX imports_user_idx ON imports (org_id, created_by, created_at DESC);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['imports', 'import_rows'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL TO stockroom_app
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON %I FROM PUBLIC, stockroom_app, neondb_owner', t);
  END LOOP;
END
$$;

-- Import record mitaya nahi jata (history), sirf status badalta hai. Row ka natija ek dafa likha jata hai.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;
