-- 0015: events (step 15, MCP Events extension). Har event (order.created, sales.threshold_reached) yahan ek dafa:
--   - seq: company ke andar barhta number. events/poll ka cursor isi par hai ("is ke baad wale events").
--   - event_id: event ki pakki pehchaan. Queue ek message do dafa de sakti hai; (org_id, event_id) primary key
--     ki wajah se doosri copy chup chaap chhoot jaati hai, aur client bhi isi ID se duplicate pehchanta hai.
--   - data: chhota payload (order number, total, customer ka naam), kabhi poora personal data nahi.
-- Baaqi business tables jaisi hifazat: org_id har key mein, RLS forced, connector role sirf apni company.

CREATE TABLE events (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  event_id    text        NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200),
  seq         bigint      GENERATED ALWAYS AS IDENTITY,
  name        text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data        jsonb       NOT NULL,
  occurred_at timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX events_poll_idx ON events (org_id, name, seq);
CREATE INDEX events_recent_idx ON events (org_id, seq DESC);

ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON events FROM PUBLIC, stockroom_app, neondb_owner;

-- Event ek dafa likha jata hai aur kabhi badalta nahi (history).
GRANT SELECT, INSERT ON events TO stockroom_app;
