-- 0012: orders remember the draft they came from (step 11).
--
-- submit_draft saves a user's draft order (kept in their UserState Durable
-- Object) through the same code as create_order, then clears the draft. If
-- the connection drops after the order is saved but before the draft is
-- cleared, the user retries, and the draft is still there. The draft's id is
-- stored on the order, and the unique index below means the retry finds the
-- order it already made instead of making a second one (an idempotency key).
--
-- Null for orders made directly with create_order. Runs on every tenant database.

alter table orders add column if not exists source_draft_id uuid;
create unique index if not exists orders_source_draft_idx on orders (org_id, source_draft_id) where source_draft_id is not null;
