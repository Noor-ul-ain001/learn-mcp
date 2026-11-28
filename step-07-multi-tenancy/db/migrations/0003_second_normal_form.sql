-- 0003: SECOND NORMAL FORM (2NF)
-- Rule: composite key wali table mein har non-key column POORI key par depend kare, us ke hisse par nahi.
-- sales_1nf ki key (order_no, line_no) hai. Lekin order_date, customer_name, customer_email
-- aur customer_city sirf order_no par depend karte hain (key ka hissa): ek order ki har line
-- par yeh dobara likhe hain. Inhein orders_2nf mein le jate hain (ek row per order), aur lines
-- mein sirf woh rehta hai jo poori key par depend karta hai: product, price, quantity.

CREATE TABLE staging.orders_2nf (
  order_no       text PRIMARY KEY,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL
);

CREATE TABLE staging.order_lines_2nf (
  order_no     text          NOT NULL REFERENCES staging.orders_2nf (order_no),
  line_no      integer       NOT NULL,
  product_name text          NOT NULL,
  category     text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL,
  quantity     integer       NOT NULL,
  PRIMARY KEY (order_no, line_no)
);

-- Ek order ki sab lines par yeh values ek jaisi hain, is liye DISTINCT ON pehli line le leta hai.
INSERT INTO staging.orders_2nf
SELECT DISTINCT ON (order_no) order_no, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY order_no, line_no;

INSERT INTO staging.order_lines_2nf
SELECT order_no, line_no, product_name, category, unit_price, quantity
FROM staging.sales_1nf;
