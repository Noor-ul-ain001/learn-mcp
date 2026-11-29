-- 0004: THIRD NORMAL FORM (3NF) aur asal business tables
-- Rule: koi non-key column kisi doosre non-key column par depend na kare (transitive dependency nahi).
-- 2NF ke baad bhi:
--   orders_2nf:      customer_email aur customer_city, customer_name par depend karte hain, order_no par nahi.
--   order_lines_2nf: category product_name par depend karti hai, line par nahi.
--                    category ka naam category par hi depend karta hai.
-- Har fact ko uski apni table milti hai: customers, categories, products, orders, order_items.
--
-- Multi-tenancy (book lesson 19.7): har row ek company (org_id, step 4 wali organization) ki hai,
-- aur org_id har primary key aur har foreign key mein hai. Is tarah koi order doosri company ke
-- customer ki taraf ishara kar hi nahi sakta: database khud mana kar deta hai.
--
-- Jaan boojh kar copy: order_items.unit_price product ki list_price ki copy hai, jo 3NF todti hai.
-- Wajah: bechne ke waqt ki price kabhi nahi badalni chahiye. Cooking Oil 1 July ko 520 se 560 hua,
-- lekin June ki sales 520 par hi hui thin, aur unka revenue wahi rehna chahiye.

CREATE TABLE categories (
  org_id      text    NOT NULL CHECK (org_id <> ''),
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id      text          NOT NULL,
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  category_id integer       NOT NULL,
  name        text          NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  list_price  numeric(10,2) NOT NULL CHECK (list_price > 0),  -- aaj ki catalog price
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE customers (
  org_id      text    NOT NULL,
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  email       text    NOT NULL CHECK (email LIKE '%_@_%'),
  city        text    NOT NULL CHECK (length(city) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, name),
  UNIQUE (org_id, email)
);

CREATE TABLE orders (
  org_id      text    NOT NULL,
  order_id    integer GENERATED ALWAYS AS IDENTITY,
  order_no    text    NOT NULL,
  customer_id integer NOT NULL,
  order_date  date    NOT NULL CHECK (order_date >= date '2000-01-01'),
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_no),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL,
  order_id   integer       NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),  -- copy on purpose (upar dekhein)
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)   REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Foreign keys aur aam filters ke liye indexes (Postgres FK par khud index nahi banata).
CREATE INDEX orders_customer_idx     ON orders (org_id, customer_id);
CREATE INDEX orders_date_idx         ON orders (org_id, order_date);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);
CREATE INDEX products_category_idx   ON products (org_id, category_id);

-- ───── Demo company ka data, 2NF tables se ─────
-- Spreadsheet ke jhagde yahan ek baar suljhaye jate hain:
--   customer ki city/email: jo value sab se zyada rows mein thi (Karachi Foods = Karachi,
--   Islamabad Grocers = isbgrocers.pk). Client ko confirm karna hai; NOTES.md dekhein.
--   product ki list_price: sab se aakhri sale ki price (Cooking Oil = 560).

INSERT INTO categories (org_id, name)
SELECT DISTINCT 'org_demo', category FROM staging.order_lines_2nf;

INSERT INTO products (org_id, category_id, name, list_price)
SELECT 'org_demo', c.category_id, p.product_name, p.unit_price
FROM (
  SELECT DISTINCT ON (l.product_name) l.product_name, l.category, l.unit_price
  FROM staging.order_lines_2nf l JOIN staging.orders_2nf o USING (order_no)
  ORDER BY l.product_name, o.order_date DESC, l.order_no DESC
) p
JOIN categories c ON c.org_id = 'org_demo' AND c.name = p.category;

INSERT INTO customers (org_id, name, email, city)
SELECT 'org_demo', customer_name,
       mode() WITHIN GROUP (ORDER BY customer_email),
       mode() WITHIN GROUP (ORDER BY customer_city)
FROM staging.orders_2nf
GROUP BY customer_name;

INSERT INTO orders (org_id, order_no, customer_id, order_date)
SELECT 'org_demo', o.order_no, c.customer_id, o.order_date
FROM staging.orders_2nf o
JOIN customers c ON c.org_id = 'org_demo' AND c.name = o.customer_name
ORDER BY o.order_no;

INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT 'org_demo', o.order_id, l.line_no, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf l
JOIN orders   o ON o.org_id = 'org_demo' AND o.order_no = l.order_no
JOIN products p ON p.org_id = 'org_demo' AND p.name = l.product_name;
