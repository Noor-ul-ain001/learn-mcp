-- 0003: second normal form (2NF).
--
-- Rule: be in 1NF, and every non-key column depends on the whole key, not
-- just part of it.
-- Broken by: in staging.sales_1nf the key is (order_no, line_no), but
-- order_date, customer_name, customer_email and customer_city depend on
-- order_no alone. They are copied onto every line of the order.
--
-- Fix: move the order-level columns into orders_2nf (key: order_no) and keep
-- only line-level columns in order_lines_2nf (key: order_no, line_no), linked
-- back by a foreign key. product_name still drags category along; that is a
-- 3NF problem.

create table staging.orders_2nf (
  order_no       text primary key,
  order_date     date not null,
  customer_name  text not null,
  customer_email text not null,
  customer_city  text not null
);

create table staging.order_lines_2nf (
  order_no     text not null references staging.orders_2nf (order_no),
  line_no      integer not null,
  product_name text not null,
  category     text not null,
  unit_price   numeric(10,2) not null,
  quantity     integer not null,
  primary key (order_no, line_no)
);

-- One row per order, taken from its first line (every line of an order
-- carries the same order-level values).
insert into staging.orders_2nf (order_no, order_date, customer_name, customer_email, customer_city)
select distinct on (order_no)
  order_no, order_date, customer_name, customer_email, customer_city
from staging.sales_1nf
order by order_no, line_no;

insert into staging.order_lines_2nf (order_no, line_no, product_name, category, unit_price, quantity)
select order_no, line_no, product_name, category, unit_price, quantity
from staging.sales_1nf
order by order_no, line_no;
