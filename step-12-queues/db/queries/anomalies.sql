-- Flat spreadsheet ke teen anomalies. Har badlaav BEGIN ... ROLLBACK ke andar hai,
-- taake data asal mein na badle. Chalane ke liye: npm run sql -- db/queries/anomalies.sql

-- 0. Ek nazar: kitni rows, kitne orders, kitne customers.
SELECT count(*) AS rows, count(DISTINCT order_no) AS orders, count(DISTINCT customer_name) AS customers
FROM staging.flat_sales;

-- 1. UPDATE ANOMALY: ek hi fact (Karachi Foods ki city) bohat si rows mein likha hai.
--    Kisi ne sirf kuch rows badlin, ab spreadsheet ek customer ki do cities batati hai.
SELECT customer_name, customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE customer_name = 'Karachi Foods'
GROUP BY customer_name, customer_city;

--    Aur email ka typo: ek customer, do emails.
SELECT customer_name, customer_email, count(*) AS rows
FROM staging.flat_sales
WHERE customer_name = 'Islamabad Grocers'
GROUP BY customer_name, customer_email;

--    City theek karni ho to har row badalni padti hai; ek bhi reh gayi to phir ghalat.
BEGIN;
UPDATE staging.flat_sales SET customer_city = 'Karachi' WHERE customer_name = 'Karachi Foods';
ROLLBACK;

-- 2. INSERT ANOMALY: naya product (abhi tak bika nahi) add nahi ho sakta,
--    kyunke har row ko order, date aur customer chahiye. NOT NULL isay rok deta hai.
BEGIN;
INSERT INTO staging.flat_sales (row_no, product_name, category, unit_price)
VALUES (9999, 'Olive Oil 500ml', 'Oils', '1200');
ROLLBACK;

-- 3. DELETE ANOMALY: Sukkur Traders ka ek hi order hai. Order delete kiya to
--    customer aur Saffron product dono ki maloomat bhi gayab.
BEGIN;
DELETE FROM staging.flat_sales WHERE order_no = 'SO-0305';
SELECT (SELECT count(*) FROM staging.flat_sales WHERE customer_name = 'Sukkur Traders') AS sukkur_rows_left,
       (SELECT count(*) FROM staging.flat_sales WHERE product_name = 'Saffron 1g')      AS saffron_rows_left;
ROLLBACK;

-- 4. 1NF: ek cell mein kai values.
SELECT order_no, product_name, unit_price, quantity
FROM staging.flat_sales
WHERE product_name LIKE '%,%';
