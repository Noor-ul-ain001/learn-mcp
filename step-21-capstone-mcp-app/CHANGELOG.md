# Changelog: SupplyLoop

Versions follow semver. Changes to a tool's name, description, arguments or result are always listed, because the model reads them.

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
