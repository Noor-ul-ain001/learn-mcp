-- SupplyLoop: purchase → shipment → stock → installation, ek hi data chain mein.
-- 3NF: har fact ek jagah. Stock on hand STORE nahi hota (stock_movements ka jor), request ka total STORE nahi hota
-- (request_lines ka jor), taake koi do jagah alag number na ho. Har business table mein org_id, aur FORCE row-level
-- security: company sirf transaction ki setting app.tenant_id se (db.ts ka forTenant, set_config(..., true)).

-- ───────────── Connector role: least privilege, RLS ke neeche ─────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'supplyloop_app') THEN
    CREATE ROLE supplyloop_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
  END IF;
END
$$;
GRANT USAGE ON SCHEMA public TO supplyloop_app;
REVOKE CREATE ON SCHEMA public FROM supplyloop_app, PUBLIC;

-- Technician ki do bookings ek waqt par na takrayein (EXCLUDE ... WITH &&) ke liye.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ───────────── Company settings ─────────────
CREATE TABLE company_settings (
  org_id             text        PRIMARY KEY CHECK (org_id <> ''),
  currency           text        NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'AED', 'SAR', 'GBP', 'EUR')),
  -- Is raqam se upar request ko manager ke baad finance ki approval bhi chahiye.
  finance_threshold  numeric(14, 2) NOT NULL DEFAULT 100000 CHECK (finance_threshold >= 0),
  -- Har approval step itne ghante intezar karta hai, phir reminder (event) aur ek dafa aur intezar, phir expire.
  approval_hours     int         NOT NULL DEFAULT 48 CHECK (approval_hours BETWEEN 1 AND 336),
  -- Installation job ka SLA: banne se itne ghante mein mukammal.
  sla_hours          int         NOT NULL DEFAULT 48 CHECK (sla_hours BETWEEN 1 AND 720),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- ───────────── Reference data ─────────────
CREATE TABLE departments (
  org_id         text NOT NULL CHECK (org_id <> ''),
  department_id  int  GENERATED ALWAYS AS IDENTITY,
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  monthly_budget numeric(14, 2) NOT NULL CHECK (monthly_budget >= 0),
  PRIMARY KEY (org_id, department_id),
  UNIQUE (org_id, name)
);

CREATE TABLE vendors (
  org_id         text NOT NULL CHECK (org_id <> ''),
  vendor_id      int  GENERATED ALWAYS AS IDENTITY,
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  email          text CHECK (email IS NULL OR length(email) <= 320),
  country        text NOT NULL DEFAULT 'Pakistan' CHECK (length(country) <= 100),
  lead_time_days int  NOT NULL DEFAULT 14 CHECK (lead_time_days BETWEEN 0 AND 365),
  -- Vendor ka apna likha note: UNTRUSTED text (injection test isi par). Tools ise data ke taur par lautate hain.
  notes          text CHECK (notes IS NULL OR length(notes) <= 500),
  PRIMARY KEY (org_id, vendor_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id        text NOT NULL CHECK (org_id <> ''),
  product_id    int  GENERATED ALWAYS AS IDENTITY,
  sku           text NOT NULL CHECK (length(sku) BETWEEN 1 AND 50),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  category      text NOT NULL CHECK (category IN ('solar_panel', 'inverter', 'battery', 'ac_unit', 'accessory')),
  unit_cost     numeric(14, 2) NOT NULL CHECK (unit_cost >= 0),
  reorder_point int  NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  UNIQUE (org_id, name)
);

CREATE TABLE technicians (
  org_id        text    NOT NULL CHECK (org_id <> ''),
  technician_id int     GENERATED ALWAYS AS IDENTITY,
  name          text    NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  skill         text    NOT NULL CHECK (skill IN ('solar', 'ac', 'both')),
  active        boolean NOT NULL DEFAULT true,
  PRIMARY KEY (org_id, technician_id),
  UNIQUE (org_id, name)
);

-- ───────────── 1. Buy: purchase requests aur approvals ─────────────
CREATE TABLE purchase_requests (
  org_id        text NOT NULL CHECK (org_id <> ''),
  request_id    uuid NOT NULL,
  request_no    text NOT NULL CHECK (request_no ~ '^PR-[0-9]{4,}$'),
  department_id int  NOT NULL,
  vendor_id     int  NOT NULL,
  requested_by  text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'refused')),
  reason        text CHECK (reason IS NULL OR length(reason) <= 500),
  note          text CHECK (note IS NULL OR length(note) <= 500), -- untrusted
  needed_by     date,
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz,
  PRIMARY KEY (org_id, request_id),
  UNIQUE (org_id, request_no),
  FOREIGN KEY (org_id, department_id) REFERENCES departments (org_id, department_id),
  FOREIGN KEY (org_id, vendor_id) REFERENCES vendors (org_id, vendor_id)
);
CREATE INDEX purchase_requests_recent_idx ON purchase_requests (org_id, created_at DESC);

CREATE TABLE request_lines (
  org_id     text NOT NULL CHECK (org_id <> ''),
  request_id uuid NOT NULL,
  line_no    int  NOT NULL CHECK (line_no BETWEEN 1 AND 50),
  product_id int  NOT NULL,
  quantity   int  NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- Request ke waqt ki qeemat: product ki qeemat baad mein badle to bhi purani request ka hisaab wahi rahe.
  unit_cost  numeric(14, 2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, request_id, line_no),
  UNIQUE (org_id, request_id, product_id),
  FOREIGN KEY (org_id, request_id) REFERENCES purchase_requests (org_id, request_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE approvals (
  org_id        text NOT NULL CHECK (org_id <> ''),
  request_id    uuid NOT NULL,
  step_no       int  NOT NULL CHECK (step_no BETWEEN 1 AND 3),
  approver_role text NOT NULL CHECK (approver_role IN ('manager', 'finance')),
  status        text NOT NULL DEFAULT 'waiting' CHECK (status IN ('queued', 'waiting', 'approved', 'rejected', 'expired')),
  reminded      boolean NOT NULL DEFAULT false,
  decided_by    text,
  decided_at    timestamptz,
  comment       text CHECK (comment IS NULL OR length(comment) <= 500),
  PRIMARY KEY (org_id, request_id, step_no),
  FOREIGN KEY (org_id, request_id) REFERENCES purchase_requests (org_id, request_id) ON DELETE CASCADE
);

-- ───────────── 2. Ship: purchase orders aur shipments ─────────────
CREATE TABLE purchase_orders (
  org_id     text NOT NULL CHECK (org_id <> ''),
  po_id      int  GENERATED ALWAYS AS IDENTITY,
  request_id uuid NOT NULL,
  po_no      text NOT NULL CHECK (po_no ~ '^PO-[0-9]{4,}$'),
  status     text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'delivered', 'cancelled')),
  ordered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, request_id),
  UNIQUE (org_id, po_no),
  FOREIGN KEY (org_id, request_id) REFERENCES purchase_requests (org_id, request_id)
);

CREATE TABLE shipments (
  org_id       text NOT NULL CHECK (org_id <> ''),
  shipment_id  int  GENERATED ALWAYS AS IDENTITY,
  po_id        int  NOT NULL,
  carrier      text CHECK (carrier IS NULL OR length(carrier) <= 100),
  container_no text CHECK (container_no IS NULL OR container_no ~ '^[A-Z]{4}[0-9]{7}$'),
  eta          date NOT NULL,
  status       text NOT NULL DEFAULT 'ordered' CHECK (status IN ('ordered', 'in_transit', 'customs', 'delayed', 'delivered')),
  PRIMARY KEY (org_id, shipment_id),
  UNIQUE (org_id, po_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id)
);

CREATE TABLE shipment_updates (
  org_id      text NOT NULL CHECK (org_id <> ''),
  shipment_id int  NOT NULL,
  seq         int  NOT NULL CHECK (seq >= 1),
  status      text NOT NULL CHECK (status IN ('ordered', 'in_transit', 'customs', 'delayed', 'delivered')),
  location    text CHECK (location IS NULL OR length(location) <= 100),
  note        text CHECK (note IS NULL OR length(note) <= 500), -- untrusted
  recorded_by text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, shipment_id, seq),
  FOREIGN KEY (org_id, shipment_id) REFERENCES shipments (org_id, shipment_id)
);

-- ───────────── 3. Stock: sirf movements (on hand = jor) ─────────────
CREATE TABLE stock_movements (
  org_id      text NOT NULL CHECK (org_id <> ''),
  movement_id bigint GENERATED ALWAYS AS IDENTITY,
  product_id  int  NOT NULL,
  qty_delta   int  NOT NULL CHECK (qty_delta <> 0),
  reason      text NOT NULL CHECK (reason IN ('opening', 'delivery', 'installation', 'adjustment')),
  -- Kis cheez se (PO-0001, JOB-0003): ek delivery dobara likhi na ja sake.
  ref         text CHECK (ref IS NULL OR length(ref) <= 50),
  at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);
CREATE INDEX stock_movements_product_idx ON stock_movements (org_id, product_id);
CREATE UNIQUE INDEX stock_movements_once_idx ON stock_movements (org_id, reason, ref, product_id) WHERE ref IS NOT NULL;

-- ───────────── 4. Install: jobs ─────────────
CREATE TABLE jobs (
  org_id        text NOT NULL CHECK (org_id <> ''),
  job_id        int  GENERATED ALWAYS AS IDENTITY,
  job_no        text NOT NULL CHECK (job_no ~ '^JOB-[0-9]{4,}$'),
  customer_name text NOT NULL CHECK (length(customer_name) BETWEEN 1 AND 200),
  area          text NOT NULL CHECK (length(area) BETWEEN 1 AND 100),
  product_id    int  NOT NULL,
  quantity      int  NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
  technician_id int,
  slot          tstzrange,
  sla_due       timestamptz NOT NULL,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'scheduled', 'done', 'cancelled')),
  note          text CHECK (note IS NULL OR length(note) <= 500), -- untrusted (customer ki baat)
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  PRIMARY KEY (org_id, job_id),
  UNIQUE (org_id, job_no),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, technician_id) REFERENCES technicians (org_id, technician_id),
  CHECK ((status = 'scheduled') = (technician_id IS NOT NULL AND slot IS NOT NULL) OR status IN ('done', 'cancelled')),
  -- Double booking database hi rok deta hai: ek technician ke do scheduled slots kabhi overlap nahi kar sakte,
  -- chahe do managers ek hi second mein book karein. (Durable Object ki zaroorat nahi, NOTES.md dekhein.)
  EXCLUDE USING gist (org_id WITH =, technician_id WITH =, slot WITH &&) WHERE (status = 'scheduled')
);
CREATE INDEX jobs_open_idx ON jobs (org_id, status, sla_due);

-- ───────────── Events aur audit ─────────────
CREATE TABLE events (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  event_id    text        NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200),
  seq         bigint      GENERATED ALWAYS AS IDENTITY,
  name        text        NOT NULL CHECK (name IN ('po.approved', 'shipment.delayed', 'delivery.received', 'job.completed', 'approval.overdue')),
  data        jsonb       NOT NULL,
  occurred_at timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);
CREATE INDEX events_poll_idx ON events (org_id, name, seq);
CREATE INDEX events_recent_idx ON events (org_id, seq DESC);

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

-- ───────────── Row-level security, har business table par ─────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_settings', 'departments', 'vendors', 'products', 'technicians', 'purchase_requests',
    'request_lines', 'approvals', 'purchase_orders', 'shipments', 'shipment_updates', 'stock_movements', 'jobs', 'events', 'audit_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO supplyloop_app
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$, t);
    EXECUTE format('REVOKE TRUNCATE ON %I FROM PUBLIC, supplyloop_app', t);
  END LOOP;
END $$;

-- Sirf jitna chahiye. Movements, events aur audit sirf likhe jaate hain (badle ya mitaye nahi).
GRANT SELECT, INSERT, UPDATE ON company_settings, departments, vendors, products, technicians, purchase_requests,
  approvals, purchase_orders, shipments, jobs TO supplyloop_app;
GRANT SELECT, INSERT, DELETE ON request_lines TO supplyloop_app;
GRANT SELECT, INSERT ON shipment_updates, stock_movements, events, audit_log TO supplyloop_app;

-- Stock on hand: movements ka jor. security_invoker = RLS caller ki (connector ki) chalti hai, view owner ki nahi.
CREATE VIEW stock_levels WITH (security_invoker = true) AS
  SELECT p.org_id, p.product_id, p.sku, p.name, p.category, p.unit_cost, p.reorder_point,
         coalesce(sum(m.qty_delta), 0)::int AS on_hand
    FROM products p
    LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.product_id
   GROUP BY p.org_id, p.product_id;
GRANT SELECT ON stock_levels TO supplyloop_app;
