-- 0002: Stockroom Inventory's business data, in third normal form.
--
--   suppliers              who a company buys from, with their lead time and terms
--   products               what it stocks: SKU, unit cost, reorder rule, usual supplier
--   stock_movements        every change to stock, signed (+ in, - out). Stock on
--                          hand is NOT stored: it is the sum of a product's
--                          movements, so it can never disagree with its history
--   purchase_orders        an order to a supplier, and where it is in the approval
--                          and delivery process (the PO approval Workflow moves it)
--   purchase_order_lines   what a purchase order asks for, at the unit cost when it
--                          was raised
--
-- Every table carries org_id, every key starts with it (so a foreign key can
-- never point into another company), and every table has row-level security
-- FORCED with the same policy as the sales server: the company set per
-- transaction by src/db.ts (set_config('app.tenant_id', ..., true)).
--
-- Free text a person typed (supplier terms, notes) is limited in length and
-- treated as untrusted data by the server (SECURITY.md).

create table suppliers (
  org_id          text not null,
  supplier_id     integer generated always as identity,
  name            text not null check (length(name) between 1 and 200),
  email           text check (email is null or (length(email) <= 254 and email like '%@%')),
  lead_time_days  integer not null default 7 check (lead_time_days between 0 and 365),
  terms           text check (terms is null or length(terms) <= 2000),
  created_at      timestamptz not null default now(),
  primary key (org_id, supplier_id)
);
-- Names are unique per company whatever their case: "Punjab Oil Mills" and
-- "punjab oil mills" are one supplier (the tools look names up case-blind).
create unique index suppliers_name_per_company on suppliers (org_id, lower(name));

create table products (
  org_id         text not null,
  product_id     integer generated always as identity,
  sku            text not null check (sku ~ '^[A-Z0-9][A-Z0-9-]{1,31}$'),
  name           text not null check (length(name) between 1 and 200),
  unit           text not null default 'each' check (length(unit) between 1 and 20),
  unit_cost      numeric(12, 2) not null check (unit_cost >= 0),
  reorder_point  integer not null default 0 check (reorder_point between 0 and 1000000),
  reorder_qty    integer not null default 0 check (reorder_qty between 0 and 1000000),
  supplier_id    integer,
  created_at     timestamptz not null default now(),
  primary key (org_id, product_id),
  unique (org_id, sku),
  foreign key (org_id, supplier_id) references suppliers (org_id, supplier_id)
);
create unique index products_name_per_company on products (org_id, lower(name));

create table purchase_orders (
  org_id        text not null,
  po_id         integer generated always as identity,
  po_number     text not null check (po_number ~ '^PO-[0-9]{4,8}$'),
  supplier_id   integer not null,
  status        text not null default 'pending_approval'
                check (status in ('pending_approval', 'sent', 'received', 'rejected', 'cancelled', 'expired')),
  -- The idempotency key of whatever created it (a draft, or one form submit):
  -- the same key twice creates one purchase order.
  request_key   uuid not null,
  workflow_id   text check (workflow_id is null or length(workflow_id) <= 100),
  note          text check (note is null or length(note) <= 500),
  created_by    text not null,
  created_at    timestamptz not null default now(),
  decided_by    text,
  decided_at    timestamptz,
  sent_at       timestamptz,
  expected_on   date,
  received_by   text,
  received_at   timestamptz,
  reminders     integer not null default 0 check (reminders between 0 and 100),
  reason        text check (reason is null or length(reason) <= 300),
  updated_at    timestamptz not null default now(),
  primary key (org_id, po_id),
  unique (org_id, po_number),
  unique (org_id, request_key),
  foreign key (org_id, supplier_id) references suppliers (org_id, supplier_id)
);
create index purchase_orders_by_status on purchase_orders (org_id, status, created_at desc);

create table purchase_order_lines (
  org_id      text not null,
  po_id       integer not null,
  line_no     integer not null check (line_no between 1 and 50),
  product_id  integer not null,
  quantity    integer not null check (quantity between 1 and 100000),
  unit_cost   numeric(12, 2) not null check (unit_cost >= 0),
  primary key (org_id, po_id, line_no),
  unique (org_id, po_id, product_id),
  foreign key (org_id, po_id) references purchase_orders (org_id, po_id),
  foreign key (org_id, product_id) references products (org_id, product_id)
);

create table stock_movements (
  org_id        text not null,
  movement_id   bigint generated always as identity,
  product_id    integer not null,
  quantity      integer not null check (quantity <> 0 and quantity between -1000000 and 1000000),
  kind          text not null check (kind in ('receipt', 'sale', 'adjustment', 'count')),
  note          text check (note is null or length(note) <= 500),
  -- Set only for a receipt against a purchase order. One receipt per PO line
  -- (the unique key below), so receiving the same delivery twice adds nothing.
  po_id         integer,
  recorded_by   text not null,
  recorded_at   timestamptz not null default now(),
  primary key (org_id, movement_id),
  unique (org_id, po_id, product_id),
  check (po_id is null or kind = 'receipt'),
  foreign key (org_id, product_id) references products (org_id, product_id),
  foreign key (org_id, po_id) references purchase_orders (org_id, po_id)
);
create index stock_movements_by_product on stock_movements (org_id, product_id, recorded_at desc);

-- Each company's own settings (cached in Workers KV by src/settings.ts).
create table company_settings (
  org_id                  text primary key,
  currency                text not null check (currency ~ '^[A-Z]{3}$'),
  delivery_reminder_days  smallint not null check (delivery_reminder_days between 1 and 14),
  updated_at              timestamptz not null default now(),
  updated_by              text not null
);

-- Who called which tool, with what outcome (SECURITY.md). Never arguments.
create table tool_audit (
  org_id      text not null,
  id          bigint generated always as identity,
  at          timestamptz not null default now(),
  user_id     text not null check (length(user_id) <= 100),
  request_id  text not null check (length(request_id) <= 100),
  tool        text not null check (tool ~ '^[a-z_]{1,64}$'),
  outcome     text not null check (outcome in ('ok', 'error', 'refused', 'confirmation_required')),
  detail      text check (detail is null or detail ~ '^[a-z_]{1,64}$'),
  duration_ms integer not null check (duration_ms >= 0),
  primary key (org_id, id)
);
create index tool_audit_recent on tool_audit (org_id, at desc);

-- Row-level security, forced, on every table above; and the connector's rights.
do $$
declare
  t text;
begin
  foreach t in array array['suppliers', 'products', 'purchase_orders', 'purchase_order_lines', 'stock_movements', 'company_settings', 'tool_audit'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      $p$create policy tenant_isolation on %I
           using (org_id = current_setting('app.tenant_id', true))
           with check (org_id = current_setting('app.tenant_id', true))$p$,
      t);
    execute format('revoke all on %I from stockroom_app', t);
    -- Row-level security doesn't apply to TRUNCATE: nobody gets it.
    execute format('revoke truncate on %I from current_user', t);
  end loop;
end
$$;

-- Least privilege: no DELETE anywhere. Stock history is append-only (a
-- mistake is corrected by another movement), and a purchase order is
-- cancelled, never deleted. The audit log can only grow.
grant select, insert, update on suppliers, products, purchase_orders, company_settings to stockroom_app;
grant select, insert on purchase_order_lines, stock_movements, tool_audit to stockroom_app;
