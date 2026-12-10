-- 0015: sales reports as MCP tasks (step 14).
--
-- A report can now cover several years (to_year). One that covers more than
-- a year pauses in 'needs_confirmation' until the user confirms its size
-- (the task's input_required), and a task can be 'cancelled'. progress is
-- the short line tasks/get shows as statusMessage ("Read 300 orders so far").

alter table sales_reports add column if not exists to_year integer;
alter table sales_reports add column if not exists progress text check (length(progress) <= 200);
alter table sales_reports drop constraint if exists sales_reports_to_year_check;
alter table sales_reports add constraint sales_reports_to_year_check check (to_year is null or (to_year >= year and to_year <= year + 10));

alter table sales_reports drop constraint if exists sales_reports_stage_check;
alter table sales_reports add constraint sales_reports_stage_check check (
  stage in ('queued', 'needs_confirmation', 'reading', 'computing', 'waiting_for_approval', 'published', 'refused', 'expired', 'failed', 'cancelled')
);
