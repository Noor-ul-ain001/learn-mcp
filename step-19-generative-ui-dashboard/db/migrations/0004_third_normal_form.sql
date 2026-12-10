-- 0004: third normal form (3NF), and the real business tables.
--
-- Rule: be in 2NF, and no non-key column depends on another non-key column.
-- Broken by:
-- * orders_2nf: customer_email and customer_city depend on the customer, not
--   on the order. That is how Karachi Foods ended up in two cities.
-- * order_lines_2nf: category depends on product_name, not on the line.
--
-- Fix: give customers, categories and products their own tables, and let
-- orders and order lines point at them by key. Every row belongs to a company
-- (org_id, the tenant from step 4), and the company is part of every primary
-- and foreign key (book lesson 19.7). So a product can only point at a
-- category of the same company, and no row can reach another company's row.
--
-- The sample data is loaded into a demo company, 'org_demo'. The seed script
-- (npm run db:seed) copies it into your own company.

create table categories (
  org_id      text not null check (org_id <> ''),
  category_id integer generated always as identity,
  name        text not null check (length(name) >= 1 and length(name) <= 100),
  primary key (org_id, category_id),
  unique (org_id, name)
);

create table products (
  org_id      text not null,
  product_id  integer generated always as identity,
  category_id integer not null,
  name        text not null check (length(name) >= 1 and length(name) <= 200),
  list_price  numeric(10,2) not null check (list_price > 0),  -- today's price
  primary key (org_id, product_id),
  unique (org_id, name),
  foreign key (org_id, category_id) references categories (org_id, category_id)
);
create index products_category_idx on products (org_id, category_id);

create table customers (
  org_id      text not null,
  customer_id integer generated always as identity,
  name        text not null check (length(name) >= 1 and length(name) <= 200),
  email       text not null check (email like '%_@_%'),
  city        text not null check (length(city) >= 1 and length(city) <= 100),
  primary key (org_id, customer_id),
  unique (org_id, email),
  unique (org_id, name)
);

create table orders (
  org_id      text not null,
  order_id    integer generated always as identity,
  order_no    text not null,
  customer_id integer not null,
  order_date  date not null check (order_date >= date '2000-01-01'),
  primary key (org_id, order_id),
  unique (org_id, order_no),
  foreign key (org_id, customer_id) references customers (org_id, customer_id)
);
create index orders_customer_idx on orders (org_id, customer_id);
create index orders_date_idx on orders (org_id, order_date);

create table order_items (
  org_id     text not null,
  order_id   integer not null,
  line_no    integer not null check (line_no > 0),
  product_id integer not null,
  quantity   integer not null check (quantity > 0),
  -- A copy of the price on purpose: this is what the customer paid on the
  -- day. products.list_price changes over time (Cooking Oil went from 520 to
  -- 560 in July); old orders must keep their old price.
  unit_price numeric(10,2) not null check (unit_price >= 0),
  primary key (org_id, order_id, line_no),
  foreign key (org_id, order_id) references orders (org_id, order_id) on delete cascade,
  foreign key (org_id, product_id) references products (org_id, product_id)
);
create index order_items_product_idx on order_items (org_id, product_id);

-- Load the demo company from the 2NF tables.

insert into categories (org_id, name)
select distinct 'org_demo', category
from staging.order_lines_2nf
order by 2;

-- A product's list price is the price of its most recent sale.
insert into products (org_id, category_id, name, list_price)
select 'org_demo', c.category_id, p.product_name, p.list_price
from (
  select
    l.product_name,
    min(l.category) as category,
    (array_agg(l.unit_price order by o.order_date desc, l.order_no desc, l.line_no desc))[1] as list_price
  from staging.order_lines_2nf l
  join staging.orders_2nf o using (order_no)
  group by l.product_name
) p
join categories c on c.org_id = 'org_demo' and c.name = p.category
order by p.product_name;

-- One row per customer name. Where the sheet disagrees with itself (Karachi
-- Foods in two cities, Islamabad Grocers with a mistyped email), keep the
-- value used on most of that customer's orders.
insert into customers (org_id, name, email, city)
select
  'org_demo',
  customer_name,
  mode() within group (order by customer_email),
  mode() within group (order by customer_city)
from staging.orders_2nf
group by customer_name
order by customer_name;

insert into orders (org_id, order_no, customer_id, order_date)
select 'org_demo', o.order_no, c.customer_id, o.order_date
from staging.orders_2nf o
join customers c on c.org_id = 'org_demo' and c.name = o.customer_name
order by o.order_no;

insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
select 'org_demo', o.order_id, l.line_no, p.product_id, l.quantity, l.unit_price
from staging.order_lines_2nf l
join orders o on o.org_id = 'org_demo' and o.order_no = l.order_no
join products p on p.org_id = 'org_demo' and p.name = l.product_name
order by o.order_id, l.line_no;
