// The ten business questions answer_business_question can answer.
//
// Each one is a fixed SQL statement written here, never SQL from the model.
// Values reach Postgres only as parameters ($1, $2, ...), so nothing a user
// types can change a query's meaning. $1 is always the caller's company, and
// every table in every query is filtered or joined on org_id, so a company
// only ever sees its own rows.
//
// `params` says which optional inputs a query uses, in order: they become $2,
// $3 after the company. Postgres refuses a parameter a query doesn't mention,
// so each query lists exactly what it uses.

export const QUESTION_IDS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "product_price_changes",
  "slow_products",
  "inactive_customers",
  "recent_orders",
] as const;
export type QuestionId = (typeof QUESTION_IDS)[number];

export interface Question {
  title: string;
  /** One line the model reads to pick the right question. */
  meaning: string;
  params: ReadonlyArray<"year" | "limit">;
  columns: string[];
  sql: string;
}

// The year filter, written once. $2 may be null, meaning "all years".
const YEAR = "($2::int is null or extract(year from o.order_date)::int = $2::int)";

// An order line joined to its order, inside one company. Shared with
// get_sales_summary, which groups the same lines by month, product or customer.
export const LINES = `order_items i
  join orders o on o.org_id = i.org_id and o.order_id = i.order_id`;

export const QUESTIONS: Record<QuestionId, Question> = {
  monthly_revenue: {
    title: "Monthly revenue",
    meaning: "revenue, orders and units for each month (filter by year)",
    params: ["year"],
    columns: ["month", "revenue", "orders", "units"],
    sql: `
      select to_char(date_trunc('month', o.order_date), 'YYYY-MM') as month,
             sum(i.quantity * i.unit_price)::float8 as revenue,
             count(distinct o.order_id)::int as orders,
             sum(i.quantity)::int as units
      from ${LINES}
      where i.org_id = $1 and ${YEAR}
      group by 1
      order by 1`,
  },

  top_products: {
    title: "Top products by revenue",
    meaning: "the best-selling products by revenue, with units sold",
    params: ["year", "limit"],
    columns: ["product", "category", "units", "revenue"],
    sql: `
      select p.name as product, c.name as category,
             sum(i.quantity)::int as units,
             sum(i.quantity * i.unit_price)::float8 as revenue
      from ${LINES}
      join products p on p.org_id = i.org_id and p.product_id = i.product_id
      join categories c on c.org_id = p.org_id and c.category_id = p.category_id
      where i.org_id = $1 and ${YEAR}
      group by p.name, c.name
      order by revenue desc, product
      limit $3`,
  },

  best_customers: {
    title: "Best customers by revenue",
    meaning: "the customers who spent the most, with order count and last order date",
    params: ["year", "limit"],
    columns: ["customer", "city", "revenue", "orders", "last_order"],
    sql: `
      select cu.name as customer, cu.city,
             sum(i.quantity * i.unit_price)::float8 as revenue,
             count(distinct o.order_id)::int as orders,
             to_char(max(o.order_date), 'YYYY-MM-DD') as last_order
      from ${LINES}
      join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      where i.org_id = $1 and ${YEAR}
      group by cu.customer_id, cu.name, cu.city
      order by revenue desc, customer
      limit $3`,
  },

  revenue_by_category: {
    title: "Revenue by category",
    meaning: "revenue and units per product category, with each category's share",
    params: ["year"],
    columns: ["category", "units", "revenue", "share_percent"],
    sql: `
      select c.name as category,
             sum(i.quantity)::int as units,
             sum(i.quantity * i.unit_price)::float8 as revenue,
             round(100 * sum(i.quantity * i.unit_price) / sum(sum(i.quantity * i.unit_price)) over (), 1)::float8 as share_percent
      from ${LINES}
      join products p on p.org_id = i.org_id and p.product_id = i.product_id
      join categories c on c.org_id = p.org_id and c.category_id = p.category_id
      where i.org_id = $1 and ${YEAR}
      group by c.name
      order by revenue desc, category`,
  },

  revenue_by_city: {
    title: "Revenue by city",
    meaning: "revenue, customers and orders per customer city",
    params: ["year"],
    columns: ["city", "customers", "orders", "revenue"],
    sql: `
      select cu.city,
             count(distinct cu.customer_id)::int as customers,
             count(distinct o.order_id)::int as orders,
             sum(i.quantity * i.unit_price)::float8 as revenue
      from ${LINES}
      join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      where i.org_id = $1 and ${YEAR}
      group by cu.city
      order by revenue desc, city`,
  },

  average_order_value: {
    title: "Average order value",
    meaning: "number of orders, total revenue, average and largest order",
    params: ["year"],
    columns: ["orders", "revenue", "average_order_value", "largest_order"],
    sql: `
      with totals as (
        select o.order_id, sum(i.quantity * i.unit_price) as total
        from ${LINES}
        where i.org_id = $1 and ${YEAR}
        group by o.order_id
      )
      select count(*)::int as orders,
             coalesce(sum(total), 0)::float8 as revenue,
             coalesce(round(avg(total), 2), 0)::float8 as average_order_value,
             coalesce(max(total), 0)::float8 as largest_order
      from totals`,
  },

  product_price_changes: {
    title: "Products sold at more than one price",
    meaning: "products whose sale price changed, with today's list price and the lowest and highest sale price",
    params: ["year"],
    columns: ["product", "list_price", "lowest_sale_price", "highest_sale_price", "prices_seen"],
    sql: `
      select p.name as product,
             p.list_price::float8 as list_price,
             min(i.unit_price)::float8 as lowest_sale_price,
             max(i.unit_price)::float8 as highest_sale_price,
             count(distinct i.unit_price)::int as prices_seen
      from ${LINES}
      join products p on p.org_id = i.org_id and p.product_id = i.product_id
      where i.org_id = $1 and ${YEAR}
      group by p.name, p.list_price
      having count(distinct i.unit_price) > 1
      order by product`,
  },

  slow_products: {
    title: "Slowest-selling products",
    meaning: "the products with the fewest units sold, including any that never sold",
    params: ["year", "limit"],
    columns: ["product", "category", "units", "revenue"],
    sql: `
      select p.name as product, c.name as category,
             coalesce(sum(s.quantity), 0)::int as units,
             coalesce(sum(s.quantity * s.unit_price), 0)::float8 as revenue
      from products p
      join categories c on c.org_id = p.org_id and c.category_id = p.category_id
      left join (
        select i.product_id, i.quantity, i.unit_price
        from ${LINES}
        where i.org_id = $1 and ${YEAR}
      ) s on s.product_id = p.product_id
      where p.org_id = $1
      group by p.name, c.name
      order by units, product
      limit $3`,
  },

  inactive_customers: {
    title: "Customers who ordered longest ago",
    meaning: "customers sorted by how long since their last order, to find who to call",
    params: ["limit"],
    columns: ["customer", "city", "last_order", "days_since_last_order", "orders"],
    sql: `
      select cu.name as customer, cu.city,
             to_char(max(o.order_date), 'YYYY-MM-DD') as last_order,
             (current_date - max(o.order_date))::int as days_since_last_order,
             count(o.order_id)::int as orders
      from customers cu
      left join orders o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
      where cu.org_id = $1
      group by cu.customer_id, cu.name, cu.city
      order by max(o.order_date) nulls first, customer
      limit $2`,
  },

  recent_orders: {
    title: "Most recent orders",
    meaning: "the latest orders with customer, number of lines and order total",
    params: ["limit"],
    columns: ["order_no", "order_date", "customer", "lines", "total"],
    sql: `
      select o.order_no,
             to_char(o.order_date, 'YYYY-MM-DD') as order_date,
             cu.name as customer,
             count(i.line_no)::int as lines,
             sum(i.quantity * i.unit_price)::float8 as total
      from orders o
      join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
      group by o.order_id, o.order_no, o.order_date, cu.name
      order by o.order_date desc, o.order_no desc
      limit $2`,
  },
};
