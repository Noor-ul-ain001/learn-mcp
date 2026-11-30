-- 0005: Aakhri chand orders 29 aur 30 November 2026 ke the, jab ke aaj 28 November hai.
-- Claude ne pakda: "last order 30 November, which is two days from now". Sales data mein
-- mustaqbil ki tareekh nahi ho sakti. Pehle se chali hui migration (0001) ko kabhi edit nahi
-- karte, kyunke woh branches par chal chuki hai; is liye naya migration un orders ko 27 November par lata hai.
-- Saal wahi rehta hai (Dec 2025 se Nov 2026), aur mahine ke totals nahi badalte.

UPDATE staging.flat_sales SET order_date = date '2026-11-27' WHERE order_date > date '2026-11-27';
UPDATE staging.sales_1nf  SET order_date = date '2026-11-27' WHERE order_date > date '2026-11-27';
UPDATE staging.orders_2nf SET order_date = date '2026-11-27' WHERE order_date > date '2026-11-27';
-- Har company ki copy bhi (demo aur seed ki hui companies).
UPDATE orders             SET order_date = date '2026-11-27' WHERE order_date > date '2026-11-27';
