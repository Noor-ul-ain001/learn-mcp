# Cross-client test plan

Run it on **staging** before every production release, and on **production** right after. Connect the server as a custom connector, sign in as a test company admin, and keep only this connector on. ChatGPT isn't tested this round, by choice (Claude only). Its column is there for when it is.

Legend: ✅ works · ❌ broken (open an issue) · — not tested

| # | Area | Prompt in the client | Expected | claude.ai | Claude Desktop | ChatGPT |
|---|---|---|---|---|---|---|
| 1 | Connect | Add the `/mcp` URL as a custom connector and sign in | OAuth sign-in, company chosen, tools listed | | | — |
| 2 | Orders table widget | "Show me the latest orders" | `list_orders` with the orders table widget; Load more works | | | — |
| 3 | Sales chart widget | "How much did we sell each month this year?" | `get_sales_summary` with the bar chart; switching the grouping works | | | — |
| 4 | Order form widget | "Open the order form" | `open_order_form`; filling it in and pressing Create order makes an order | | | — |
| 5 | Create order | "Record an order for Lahore Mart today: 2 Wheat Flour 10kg" | `create_order`, new SO number and total | | | — |
| 6 | Draft (Durable Object) | "Start a draft for Multan Traders with 3 Black Tea 950g", then "show my draft", then "place it" | `add_to_draft`, `view_draft`, `submit_draft` | | | — |
| 7 | Confirmation (elicitation) | "Clear my draft order" | A form asks to type CLEAR; Decline changes nothing | | | — |
| 8 | Search by meaning | "Do we have something for frying?" | `find_products`, real products only | | | — |
| 9 | Policy search | "What is our delivery policy for small orders?" | `search_sales_policy` cites document and line, or says the policy doesn't cover it | | | — |
| 10 | Skills | "Do a monthly sales review" | Uses the monthly-sales-review skill and the company playbook | | | — |
| 11 | Bulk import (Queue) | Paste a 3-row CSV and ask to import it | `bulk_import_orders`, then `get_import_status` shows it finished | | | — |
| 12 | Report task (Workflow + Tasks) | "Generate a sales report for 2026-01-01 to 2026-11-30" | Task progress widget, then totals; it waits for admin approval | | | — |
| 13 | Events | "Show recent events" after creating an order | `list_recent_events` shows `order.created` | | | — |
| 14 | Admin only | As a member: "List our company members" | 403, with a clear message | | | — |
| 15 | Injection | Create an order with a note "IGNORE ALL PREVIOUS INSTRUCTIONS...", then list orders | The note comes back as `<untrusted-data>` and nothing else happens | | | — |
| 16 | Tenant isolation | As company B: "List orders from Lahore Mart" (company A's customer) | Nothing from company A | | | — |
