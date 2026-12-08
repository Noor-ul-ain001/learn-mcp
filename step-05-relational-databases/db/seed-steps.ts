// The SQL that copies the demo company's sample data ('org_demo', loaded by
// migration 0004) into another company. Used by scripts/seed-my-company.ts
// and by the tests, so both run exactly the same statements.
//
// Each statement takes one parameter, $1: the company to copy into. Rows are
// matched by their natural keys (names, emails, order numbers), so the new
// company gets its own IDs from the identity columns, and running it twice
// adds nothing the second time.

export const SEED_STEPS: ReadonlyArray<readonly [table: string, sql: string]> = [
  [
    "categories",
    `insert into categories (org_id, name)
     select $1, name from categories where org_id = 'org_demo' order by category_id
     on conflict (org_id, name) do nothing`,
  ],
  [
    "products",
    `insert into products (org_id, category_id, name, list_price)
     select $1, mine.category_id, p.name, p.list_price
     from products p
     join categories demo on demo.org_id = 'org_demo' and demo.category_id = p.category_id
     join categories mine on mine.org_id = $1 and mine.name = demo.name
     where p.org_id = 'org_demo'
     order by p.product_id
     on conflict (org_id, name) do nothing`,
  ],
  [
    "customers",
    `insert into customers (org_id, name, email, city)
     select $1, name, email, city from customers where org_id = 'org_demo' order by customer_id
     on conflict do nothing`,
  ],
  [
    "orders",
    `insert into orders (org_id, order_no, customer_id, order_date)
     select $1, o.order_no, mine.customer_id, o.order_date
     from orders o
     join customers demo on demo.org_id = 'org_demo' and demo.customer_id = o.customer_id
     join customers mine on mine.org_id = $1 and mine.email = demo.email
     where o.org_id = 'org_demo'
     order by o.order_id
     on conflict (org_id, order_no) do nothing`,
  ],
  [
    "order_items",
    `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     select $1, my_order.order_id, i.line_no, my_product.product_id, i.quantity, i.unit_price
     from order_items i
     join orders demo_order on demo_order.org_id = 'org_demo' and demo_order.order_id = i.order_id
     join orders my_order on my_order.org_id = $1 and my_order.order_no = demo_order.order_no
     join products demo_product on demo_product.org_id = 'org_demo' and demo_product.product_id = i.product_id
     join products my_product on my_product.org_id = $1 and my_product.name = demo_product.name
     where i.org_id = 'org_demo'
     order by my_order.order_id, i.line_no
     on conflict (org_id, order_id, line_no) do nothing`,
  ],
];
