-- 0001: Stockroom ke ek customer ki purani sales spreadsheet, jaisi import hui, bilkul flat.
-- Har row ek order line hai, aur customer ki details (naam, email, city) aur product ki
-- details (naam, category, price) har row par dobara likhi hain. Yahi repetition anomalies
-- paida karti hai, jo hum normalize karke (0002 aur aage) theek karenge.
--
-- Spreadsheet se aaya data hai, is liye product, price aur quantity text hain: kuch cells mein
-- ek se zyada products comma se likhe hain ("Basmati Rice 5kg, Cooking Oil 1L"), jo 1NF todta hai.
-- Data deterministic hai (random() nahi), taake har Neon branch par bilkul ek jaisa bane.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_no         integer PRIMARY KEY,  -- spreadsheet ki row number
  order_no       text    NOT NULL,     -- ek order ki kai lines ho sakti hain
  order_date     date    NOT NULL,
  customer_name  text    NOT NULL,
  customer_email text    NOT NULL,
  customer_city  text    NOT NULL,
  product_name   text    NOT NULL,     -- kabhi kabhi "A, B" (1NF violation)
  category       text    NOT NULL,
  unit_price     text    NOT NULL,     -- us waqt ki sale price, kabhi "450, 320"
  quantity       text    NOT NULL      -- kabhi "2, 1"
);

-- Ek saal ke orders: 2025-12-01 se 2026-11-30 tak, 300 orders, har order mein 1 se 3 lines.
WITH
customers (c, name, email, city) AS (VALUES
  (0, 'Karachi Foods',       'orders@karachifoods.pk',   'Karachi'),
  (1, 'Lahore Mart',         'buying@lahoremart.pk',     'Lahore'),
  (2, 'Islamabad Grocers',   'info@isbgrocers.pk',       'Islamabad'),
  (3, 'Faisal Wholesale',    'faisal@faisalwholesale.pk','Faisalabad'),
  (4, 'Multan Traders',      'accounts@multantraders.pk','Multan'),
  (5, 'Peshawar Cash & Carry','pcc@pcc.pk',              'Peshawar'),
  (6, 'Quetta Store',        'hello@quettastore.pk',     'Quetta'),
  (7, 'Hyderabad Super',     'super@hydsuper.pk',        'Hyderabad')
),
products (p, name, category, price) AS (VALUES
  (0,  'Basmati Rice 5kg',    'Grains',     2450),
  (1,  'Wheat Flour 10kg',    'Grains',     1650),
  (2,  'Cooking Oil 1L',      'Oils',        520),
  (3,  'Ghee 1kg',            'Oils',        780),
  (4,  'Red Lentils 1kg',     'Pulses',      390),
  (5,  'Chickpeas 1kg',       'Pulses',      340),
  (6,  'Black Tea 950g',      'Beverages',  1450),
  (7,  'Mango Juice 1L',      'Beverages',   280),
  (8,  'Sugar 1kg',           'Essentials',  165),
  (9,  'Iodized Salt 800g',   'Essentials',   60),
  (10, 'Dishwash Bar',        'Household',   120),
  (11, 'Washing Powder 1kg',  'Household',   450)
),
orders AS (
  SELECT o,
         'SO-' || lpad(o::text, 4, '0')                         AS order_no,
         date '2025-12-01' + ((o - 1) * 365 / 300)               AS order_date,
         (o * 5 + o / 7) % 8                                     AS c,
         1 + (o * 7) % 3                                         AS n_lines
  FROM generate_series(1, 300) AS o
),
lines AS (
  SELECT o.*, l, (o.o * 3 + l * 5) % 12 AS p, 1 + (o.o + l * 3) % 9 AS qty
  FROM orders o, generate_series(1, o.n_lines) AS l
)
INSERT INTO staging.flat_sales
SELECT row_number() OVER (ORDER BY ln.o, ln.l),
       ln.order_no,
       ln.order_date,
       cu.name,
       cu.email,
       -- Karachi Foods ne Hyderabad mein godown khola; kisi ne sirf kuch rows mein city badli.
       CASE WHEN cu.c = 0 AND ln.order_date >= date '2026-06-01' AND ln.o % 2 = 0 THEN 'Hyderabad' ELSE cu.city END,
       pr.name,
       pr.category,
       -- Cooking Oil ki price 1 July 2026 ko 520 se 560 hui: purani sales purani price par hi rehni chahiye.
       (CASE WHEN pr.p = 2 AND ln.order_date >= date '2026-07-01' THEN 560 ELSE pr.price END)::text,
       ln.qty::text
FROM lines ln
JOIN customers cu ON cu.c = ln.c
JOIN products  pr ON pr.p = ln.p;

-- Kuch aur haqeeqi spreadsheet ki ghaltiyan, jaan boojh kar:
INSERT INTO staging.flat_sales
SELECT (SELECT max(row_no) FROM staging.flat_sales) + v.n, v.order_no, v.order_date::date,
       v.customer_name, v.customer_email, v.customer_city, v.product_name, v.category, v.unit_price, v.quantity
FROM (VALUES
  -- Ek cell mein kai products (1NF violation).
  (1, 'SO-0301', '2026-11-30', 'Lahore Mart',       'buying@lahoremart.pk',    'Lahore',    'Basmati Rice 5kg, Cooking Oil 1L', 'Grains, Oils',        '2450, 560', '2, 6'),
  (2, 'SO-0302', '2026-11-30', 'Multan Traders',    'accounts@multantraders.pk','Multan',   'Sugar 1kg, Iodized Salt 800g',     'Essentials',          '165, 60',   '10, 10'),
  (3, 'SO-0303', '2026-11-30', 'Quetta Store',      'hello@quettastore.pk',    'Quetta',    'Black Tea 950g, Mango Juice 1L',   'Beverages',           '1450, 280', '1, 12'),
  -- Email mein typo: ab ek customer ke do emails lagte hain.
  (4, 'SO-0304', '2026-11-30', 'Islamabad Grocers', 'info@isbgrocer.pk',       'Islamabad', 'Ghee 1kg',                         'Oils',                '780',       '4'),
  -- Is customer ka sirf yahi ek order hai, aur Saffron sirf yahin bika hai (delete anomaly ke liye).
  (5, 'SO-0305', '2026-11-30', 'Sukkur Traders',    'sukkurtraders@mail.pk',   'Sukkur',    'Saffron 1g',                       'Spices',              '950',       '3')
) AS v(n, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity);
