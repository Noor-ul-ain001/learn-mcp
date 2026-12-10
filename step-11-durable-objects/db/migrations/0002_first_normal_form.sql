-- 0002: first normal form (1NF).
--
-- Rule: every cell holds one value, and every row can be told apart by a key.
-- Broken by: rows 601 to 603 of staging.flat_sales, where product_name,
-- unit_price and quantity hold two values each ("Basmati Rice 5kg, Cooking
-- Oil 1L" / "2450, 560" / "2, 6"). unit_price and quantity are also text.
--
-- Fix: split each multi-value cell into one row per product, give each line a
-- number inside its order, and store price and quantity as real numbers. The
-- key becomes (order_no, line_no). Customer and product details are still
-- repeated on every line; 2NF and 3NF deal with that.

create table staging.sales_1nf (
  order_no       text not null,
  line_no        integer not null,
  order_date     date not null,
  customer_name  text not null,
  customer_email text not null,
  customer_city  text not null,
  product_name   text not null,
  category       text not null,
  unit_price     numeric(10,2) not null,
  quantity       integer not null,
  primary key (order_no, line_no)
);

insert into staging.sales_1nf
  (order_no, line_no, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
select
  f.order_no,
  -- Number the lines of each order in sheet order, then cell order.
  row_number() over (partition by f.order_no order by f.row_no, u.pos)::integer,
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  trim(u.product_name),
  -- A cell may list one category per product ("Grains, Oils") or one category
  -- for all of them ("Essentials"); use the matching one, else the only one.
  trim(coalesce((string_to_array(f.category, ','))[u.pos], f.category)),
  trim(u.unit_price)::numeric(10,2),
  trim(u.quantity)::integer
from staging.flat_sales f
cross join lateral unnest(
  string_to_array(f.product_name, ','),
  string_to_array(f.unit_price, ','),
  string_to_array(f.quantity, ',')
) with ordinality as u(product_name, unit_price, quantity, pos);
