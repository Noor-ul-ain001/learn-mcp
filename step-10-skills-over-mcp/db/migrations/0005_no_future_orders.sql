-- 0005: no orders dated in the future.
--
-- An order can't have happened after today, so any order with a future date
-- is a data-entry mistake and would skew questions like "revenue this month".
-- Its lines go with it (order_items cascades on delete).
--
-- Why a delete and not a CHECK constraint: a CHECK must give the same answer
-- every time it is evaluated. "order_date <= current_date" changes meaning
-- every day, so Postgres can't promise it stays true, and a restore or a
-- re-check on another day could fail. The fixed lower bound in 0004
-- (order_date >= 2000-01-01) is a safe CHECK; "not in the future" is checked
-- here, once, and by the tools that write orders in later steps.
--
-- Note: this file was rebuilt from the Neon database on 2026-12-08, after the
-- original was lost. The database shows its result (no future-dated orders),
-- not its exact text.

delete from orders
where order_date > current_date;
