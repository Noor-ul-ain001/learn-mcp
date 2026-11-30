-- 0014: sales report as an MCP task (step 14). Wahi step 13 ka Workflow, ab MCP Tasks extension ke zariye:
--   - report ab kisi bhi date range ki ho sakti hai (from_date, to_date). Saal wali report (start_sales_report) = 1 Jan se 31 Dec.
--   - ek saal se lambi range par task "input_required" hota hai: user ko size bata kar confirmation maangta hai
--     (awaiting_confirmation, confirm_message), aur jawab tasks/update se aata hai.
--   - tasks/cancel Workflow ko terminate karta hai: status "cancelled".
-- Purani rows (step 13) ki range unke saal se bhar di jaati hai.

ALTER TABLE sales_reports ADD COLUMN from_date date;
ALTER TABLE sales_reports ADD COLUMN to_date date;
ALTER TABLE sales_reports ADD COLUMN confirm_message text CHECK (length(confirm_message) <= 500);

UPDATE sales_reports SET from_date = make_date(year, 1, 1), to_date = make_date(year, 12, 31) WHERE from_date IS NULL;

-- Nullable jaan boojh kar: steps 11-13 isi Neon branch ko share karte hain, aur step 13 ka code yeh columns nahi
-- likhta. Step 14 range ko COALESCE(from_date, 1 Jan of year) se parhta hai. Sirf nayi tables/columns, kuch nahi tootta.
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_range CHECK (from_date <= to_date AND to_date - from_date <= 3660);

ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));
