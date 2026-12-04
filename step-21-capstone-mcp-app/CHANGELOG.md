# Changelog: SupplyLoop

Versions follow semver. Changes to a tool's name, description, arguments or result are always listed, because the model reads them.

## 0.3.0 (2026-12-04): forecast, stock counts, spend analytics, daily alerts

- New tools:
  - `adjust_stock` (manager, confirmation): a cycle count or a write-off, with a required reason.
  - `stock_history`: one product's movements with reasons.
  - `show_spend_analytics`, with a new widget: spend by month, vendor and department, top products, and this month's pace.
- Changed tools (the model reads these):
  - `show_stock` results add `dailyUsage`, `daysOfCover`, `stockoutDate`, `leadTimeDays` and `runway`.
  - `suggest_reorders` also lists products forecast to run out before the lead time; lines add `target`, `why`, `requested` and the forecast fields. Already-requested stock now counts, so the plan no longer suggests ordering it twice.
  - `show_supply_dashboard` adds `runningOut`.
- New event `stock.low`, sent once a day by a Cron Trigger (`0 3 * * *`) under the service identity `service:stock-alerts`.
- Migration `0003_counts_and_alerts.sql`: movement reasons `count` and `write_off`, `recorded_by` and `note` on movements, a usage index, and `stock.low` in the events check.
- UI: skeleton loading, an error box, icon headers, table hover and zebra rows, runway pills. Widget URIs bumped.

## 0.2.0 (2026-12-02): smarter reordering, purchase board, vendor scorecard

- New tools:
  - `suggest_reorders`, with the reorder planner widget: low stock grouped by preferred vendor, editable quantities, a department picker showing the budget left, and one click to raise a request.
  - `show_purchase_board`: a kanban of requests and POs by stage.
  - `show_vendor_scorecard`: on-time %, average days late, and an A/B/C grade over 180 days.
- Migration `0002_preferred_vendor.sql`: `products.preferred_vendor_id`, with a composite foreign key to the same company's vendors.
- Polish:
  - SVG icons instead of emoji.
  - Pakistan time in every text reply.
  - Empty states, a light fade-in (off with reduced motion), and a "Plan reorders" button.
  - Links from the dashboard to the board and the scorecard.
- Existing widget URIs are bumped to `-v2` so hosts don't show the cached old HTML.

## 0.1.0 (2026-12-02): first release

- Tools added, across 5 areas:
  - **Stock:** `show_stock`, `list_vendors`, `list_budgets`.
  - **Buy:** `raise_purchase_request`, `show_purchase_request`, `list_purchase_requests`, `decide_purchase_request`, and the request draft (`add_to_request_draft`, `view_request_draft`, `submit_request_draft`, `clear_request_draft`).
  - **Ship:** `list_shipments`, `track_shipment`, `update_shipment`, `receive_shipment`.
  - **Install:** `list_technicians`, `create_job`, `schedule_job`, `complete_job`, `cancel_job`, `list_jobs`, `show_dispatch_board`.
  - **Overview, company and events:** `show_supply_dashboard`; company settings and members; `list_recent_events`.
- Widgets: stock table, purchase request card, shipment timeline, dispatch board and supply dashboard (`ui://supplyloop/*-v1.html`).
- Extras:
  - Approval Workflow with a reminder, expiry, a budget check and waiting for delivery.
  - Events: `po.approved`, `shipment.delayed`, `delivery.received`, `job.completed`, `approval.overdue`.
  - A Durable Object request draft.
