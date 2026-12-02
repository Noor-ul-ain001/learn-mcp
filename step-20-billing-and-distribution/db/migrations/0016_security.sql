-- 0016: security hardening (step 16).
--   1. orders.note: customer ki taraf se chhota note (zyada se zyada 500 characters). Yeh "untrusted" text hai:
--      tools ise data ke taur par lautate hain, kabhi hidayat ke taur par nahi (prompt injection test isi par).
--      Nullable, taake purane steps jo isi table ko istemal karte hain bina note ke chalte rahein.
--   2. audit_log: kis user ne kaun sa tool kab chalaya aur nateeja kya tha. Arguments, personal data aur secrets
--      kabhi nahi. Sirf likha jata hai (insert + select), badla ya mitaya nahi jata; RLS har company ko alag rakhti hai.

ALTER TABLE orders ADD COLUMN note text CHECK (note IS NULL OR length(note) <= 500);

CREATE TABLE audit_log (
  org_id     text        NOT NULL CHECK (org_id <> ''),
  id         bigint      GENERATED ALWAYS AS IDENTITY,
  user_id    text        NOT NULL,
  method     text        NOT NULL CHECK (length(method) BETWEEN 1 AND 100),
  tool       text        CHECK (tool IS NULL OR length(tool) <= 100),
  outcome    text        NOT NULL CHECK (outcome IN ('ok', 'error', 'refused', 'confirmation_requested')),
  request_id text        NOT NULL CHECK (length(request_id) <= 200),
  at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE INDEX audit_log_recent_idx ON audit_log (org_id, at DESC);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON audit_log FROM PUBLIC, stockroom_app, neondb_owner;
GRANT SELECT, INSERT ON audit_log TO stockroom_app;
