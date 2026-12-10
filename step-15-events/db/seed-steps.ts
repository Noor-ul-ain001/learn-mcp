// The SQL that copies the demo company's sample data ('org_demo', loaded by
// migration 0004) into another company. Used by scripts/seed-my-company.ts
// and by the tests, so both run exactly the same statements, in ONE
// transaction.
//
// Since migration 0007 every business table has FORCE ROW LEVEL SECURITY, so
// even the owner running this script sees only the company set in
// app.tenant_id. One statement can't read org_demo and write another company,
// so the copy is done in two halves:
//   1. as org_demo: copy the demo rows into temporary tables (no policies on
//      those; they vanish at COMMIT),
//   2. as the target company: insert from the temporary tables.
// Rows are matched by their natural keys (names, emails, order numbers), so
// the new company gets its own IDs, and running it twice adds nothing.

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
  setup(
    `create temp table seed_categories on commit drop as
     select category_id, name from categories where org_id = 'org_demo'`,
  ),
  setup(
    `create temp table seed_products on commit drop as
     select p.product_id, p.name, c.name as category, p.list_price,
            p.sku, p.description, p.description_embedding
     from products p
     join categories c on c.org_id = p.org_id and c.category_id = p.category_id
     where p.org_id = 'org_demo'`,
  ),
  setup(
    `create temp table seed_customers on commit drop as
     select customer_id, name, email, city from customers where org_id = 'org_demo'`,
  ),
  setup(
    `create temp table seed_orders on commit drop as
     select o.order_id, o.order_no, cu.email, o.order_date
     from orders o
     join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
     where o.org_id = 'org_demo'`,
  ),
  setup(
    `create temp table seed_items on commit drop as
     select o.order_no, i.line_no, p.name as product, i.quantity, i.unit_price
     from order_items i
     join orders o on o.org_id = i.org_id and o.order_id = i.order_id
     join products p on p.org_id = i.org_id and p.product_id = i.product_id
     where i.org_id = 'org_demo'`,
  ),

  // 2. Write the target company. From here the policies refuse any row whose
  //    org_id isn't $1, so a mistake can't write into another company.
  setup(`select set_config('app.tenant_id', $1, true)`, true),
  insert(
    "categories",
    `insert into categories (org_id, name)
     select $1, name from seed_categories order by category_id
     on conflict (org_id, name) do nothing`,
  ),
  insert(
    "products",
    `insert into products (org_id, category_id, name, list_price, sku, description, description_embedding)
     select $1, mine.category_id, s.name, s.list_price, s.sku, s.description, s.description_embedding
     from seed_products s
     join categories mine on mine.org_id = $1 and mine.name = s.category
     order by s.product_id
     on conflict (org_id, name) do nothing`,
  ),
  // Products a company already had from an earlier step get the codes,
  // descriptions and embeddings (step 8) the first time they're seeded again.
  insert(
    "product descriptions",
    `update products mine
     set sku = s.sku, description = s.description, description_embedding = s.description_embedding
     from seed_products s
     where mine.org_id = $1 and mine.name = s.name
       and (mine.description is distinct from s.description or mine.description_embedding is null)
       and s.description_embedding is not null`,
  ),
  insert(
    "customers",
    `insert into customers (org_id, name, email, city)
     select $1, name, email, city from seed_customers order by customer_id
     on conflict do nothing`,
  ),
  insert(
    "orders",
    `insert into orders (org_id, order_no, customer_id, order_date)
     select $1, s.order_no, mine.customer_id, s.order_date
     from seed_orders s
     join customers mine on mine.org_id = $1 and mine.email = s.email
     order by s.order_id
     on conflict (org_id, order_no) do nothing`,
  ),
  insert(
    "order_items",
    `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     select $1, my_order.order_id, s.line_no, my_product.product_id, s.quantity, s.unit_price
     from seed_items s
     join orders my_order on my_order.org_id = $1 and my_order.order_no = s.order_no
     join products my_product on my_product.org_id = $1 and my_product.name = s.product
     order by my_order.order_id, s.line_no
     on conflict (org_id, order_id, line_no) do nothing`,
  ),
];
