// The SQL that copies the demo company's sample data ('org_demo', loaded by
// migration 0003) into another company. Used by scripts/seed-my-company.ts
// and by the tests, so both run exactly the same statements, in ONE
// transaction.
//
// Every table has FORCE ROW LEVEL SECURITY, so even the owner running this
// sees only the company set in app.tenant_id. One statement can't read
// org_demo and write another company, so the copy is done in two halves:
//   1. as org_demo: copy the demo rows into temporary tables (no policies on
//      those; they vanish at COMMIT),
//   2. as the target company: insert from the temporary tables.
// Rows are matched by natural keys (supplier names, SKUs, PO numbers), so the
// new company gets its own ids. Dates are moved forward by the time since the
// demo data was loaded, so a new company's history ends today. Running it
// twice adds nothing: stock history is copied only into a company that has none.

export interface SeedStep {
  /** Printed with the row count for steps that add rows; null for setup steps. */
  label: string | null;
  sql: string;
  /** True when the statement takes $1, the company to copy into. */
  usesTarget: boolean;
}

const setup = (sql: string, usesTarget = false): SeedStep => ({ label: null, sql, usesTarget });
const insert = (label: string, sql: string): SeedStep => ({ label, sql, usesTarget: true });

export const SEED_STEPS: ReadonlyArray<SeedStep> = [
  // 1. Read the demo company.
  setup(`select set_config('app.tenant_id', 'org_demo', true)`),
  setup(`create temp table seed_shift on commit drop as select now() - max(created_at) as by from suppliers where org_id = 'org_demo'`),
  setup(`create temp table seed_suppliers on commit drop as select supplier_id, name, email, lead_time_days, terms from suppliers where org_id = 'org_demo'`),
  setup(
    `create temp table seed_products on commit drop as
     select p.product_id, p.sku, p.name, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty, s.name as supplier
     from products p left join suppliers s on s.org_id = p.org_id and s.supplier_id = p.supplier_id
     where p.org_id = 'org_demo'`,
  ),
  setup(
    `create temp table seed_pos on commit drop as
     select po.po_id, po.po_number, s.name as supplier, po.status, po.request_key, po.created_at, po.decided_at, po.sent_at, po.expected_on, po.received_at
     from purchase_orders po join suppliers s on s.org_id = po.org_id and s.supplier_id = po.supplier_id
     where po.org_id = 'org_demo'`,
  ),
  setup(
    `create temp table seed_lines on commit drop as
     select po.po_number, l.line_no, p.sku, l.quantity, l.unit_cost
     from purchase_order_lines l
     join purchase_orders po on po.org_id = l.org_id and po.po_id = l.po_id
     join products p on p.org_id = l.org_id and p.product_id = l.product_id
     where l.org_id = 'org_demo'`,
  ),
  setup(
    `create temp table seed_moves on commit drop as
     select m.movement_id, p.sku, m.quantity, m.kind, m.note, po.po_number, m.recorded_at
     from stock_movements m
     join products p on p.org_id = m.org_id and p.product_id = m.product_id
     left join purchase_orders po on po.org_id = m.org_id and po.po_id = m.po_id
     where m.org_id = 'org_demo'`,
  ),

  // 2. Write the target company. From here the policies refuse any row whose
  //    org_id isn't $1, so a mistake can't write into another company.
  setup(`select set_config('app.tenant_id', $1, true)`, true),
  insert(
    "suppliers",
    `insert into suppliers (org_id, name, email, lead_time_days, terms)
     select $1, name, email, lead_time_days, terms from seed_suppliers order by supplier_id
     on conflict do nothing`,
  ),
  insert(
    "products",
    `insert into products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id)
     select $1, s.sku, s.name, s.unit, s.unit_cost, s.reorder_point, s.reorder_qty, mine.supplier_id
     from seed_products s left join suppliers mine on mine.org_id = $1 and mine.name = s.supplier
     order by s.product_id
     on conflict do nothing`,
  ),
  insert(
    "purchase_orders",
    `insert into purchase_orders (org_id, po_number, supplier_id, status, request_key, created_by, created_at, decided_by, decided_at, sent_at, expected_on, received_by, received_at)
     select $1, s.po_number, mine.supplier_id, s.status, s.request_key, 'demo', s.created_at + sh.by,
            case when s.decided_at is null then null else 'demo' end, s.decided_at + sh.by, s.sent_at + sh.by,
            (s.expected_on + sh.by)::date, case when s.received_at is null then null else 'demo' end, s.received_at + sh.by
     from seed_pos s cross join seed_shift sh
     join suppliers mine on mine.org_id = $1 and mine.name = s.supplier
     order by s.po_id
     on conflict do nothing`,
  ),
  insert(
    "purchase_order_lines",
    `insert into purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost)
     select $1, po.po_id, s.line_no, p.product_id, s.quantity, s.unit_cost
     from seed_lines s
     join purchase_orders po on po.org_id = $1 and po.po_number = s.po_number
     join products p on p.org_id = $1 and p.sku = s.sku
     on conflict do nothing`,
  ),
  insert(
    "stock_movements",
    `insert into stock_movements (org_id, product_id, quantity, kind, note, po_id, recorded_by, recorded_at)
     select $1, p.product_id, s.quantity, s.kind, s.note, po.po_id, 'demo', s.recorded_at + sh.by
     from seed_moves s cross join seed_shift sh
     join products p on p.org_id = $1 and p.sku = s.sku
     left join purchase_orders po on po.org_id = $1 and po.po_number = s.po_number
     where not exists (select 1 from stock_movements existing where existing.org_id = $1)
     order by s.movement_id`,
  ),
];
