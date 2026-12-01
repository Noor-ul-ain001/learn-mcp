-- 0002: FIRST NORMAL FORM (1NF)
-- Rule: har cell mein sirf ek value, koi repeating group nahi ("product1, product2" nahi).
-- flat_sales mein product_name, category, unit_price aur quantity kabhi kabhi
-- "Basmati Rice 5kg, Cooking Oil 1L" jaisi lists hain. Har item ko apni row milti hai,
-- aur ek order ki har line ka number (line_no) hota hai. Ab key (order_no, line_no) hai.
-- Saath hi text ko sahi types mil gaye: price numeric, quantity integer.

CREATE TABLE staging.sales_1nf (
  order_no       text          NOT NULL,
  line_no        integer       NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(10,2) NOT NULL,
  quantity       integer       NOT NULL,
  PRIMARY KEY (order_no, line_no)
);

INSERT INTO staging.sales_1nf
SELECT f.order_no,
       row_number() OVER (PARTITION BY f.order_no ORDER BY f.row_no, item.n),
       f.order_date,
       f.customer_name,
       f.customer_email,
       f.customer_city,
       trim(item.product),
       -- "Essentials" jaisi ek category do products par lagi ho to wahi dono ko milti hai.
       trim(coalesce(item.category, split_part(f.category, ',', 1))),
       trim(item.price)::numeric(10,2),
       trim(item.qty)::integer
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ','),
  string_to_array(f.category, ','),
  string_to_array(f.unit_price, ','),
  string_to_array(f.quantity, ',')
) WITH ORDINALITY AS item(product, category, price, qty, n);
