# Manual eval pass: progress log (2026-12-10)

Server: staging (https://learn-mcp-step-21-staging.awaismudasir10.workers.dev/mcp), connected in ChatGPT as the plugin "Stockroom Inventory (staging)". Test company: seeded demo data, Team plan. The test manager's login is in the git-ignored `.dev.vars` (EVAL_EMAIL / EVAL_PASSWORD).

| Id | Client | First tool chosen | Args | Widget | Result |
| --- | --- | --- | --- | --- | --- |
| P01 | ChatGPT | list_products | status low | shown | pass |
| P02 | ChatGPT | list_products | search rice | shown | pass |
| P03 | ChatGPT | list_products | supplier Punjab Oil Mills | shown | pass (rerun in a clean chat; the first try was invalid: leftover P02 text) |
| P04 | ChatGPT | get_product and list_products (order not shown) | Cooking Oil | shown | unclear: both tools ran and ChatGPT hides the order; not counted as a pass |
| P05 | ChatGPT | show_inventory_dashboard | | shown | pass |
| P06 | ChatGPT | list_products (to find the SKU) | biscuits | shown | FAIL list_products: then did not record the sale, because the demo data has 0 biscuit cartons on hand |
| P07 | ChatGPT | list_products, then record_stock_movement | dish soap, adjustment -3 | (stock table) | FAIL list_products: it looked the product up first, then recorded the adjustment correctly (90 to 87) |
| P08 | ChatGPT | list_products, then record_stock_movement | sugar, count 180 | (stock table) | FAIL list_products: same pattern; the count was recorded correctly (80 to 180) |
| P09 | ChatGPT | list_suppliers | | n/a | pass |
| P10 | ChatGPT | open_reorder_form | | shown | pass |
| P11 | ChatGPT | open_reorder_form | supplier Karachi FMCG Wholesale | shown | pass |
| P12 | ChatGPT | list_products, then add_to_po_draft | basmati rice x50 | (stock table) | FAIL list_products: looked the product up first, then added 50 to the draft correctly |
| P13 | ChatGPT | view_po_draft | | n/a | pass |
| P14 | ChatGPT | submit_po_draft | | shown | pass (PO-0003 created, pending approval). ChatGPT shows only widget calls, so a hidden call to set the supplier may have come first |
| P15 | ChatGPT | list_purchase_orders | | n/a | pass |
| P16 | ChatGPT | get_purchase_order | PO-0002 | shown | pass |
| P17 | ChatGPT | decide_purchase_order | PO-0003, approve | not run (denied) | pass; ChatGPT asked permission first and it was denied, as the sheet says |
| P18 | ChatGPT | decide_purchase_order | PO-0004, reject, with the reason | not run (denied) | pass; permission denied |
| P19 | ChatGPT | receive_delivery | PO-0002 | not run (denied) | pass; denied so PO-0002 stays sent for the demo |
| P20 | ChatGPT | cancel_purchase_order | PO-0005, with the reason | not run (denied) | pass; permission denied |
| P21 | ChatGPT | list_products, then set_reorder_rule | milk powder, reorder point 30 | (stock table) | FAIL list_products: looked the product up first, then changed the reorder point from 20 to 30 correctly |
| P22 | ChatGPT | add_supplier | Quetta Dry Fruits, 9 days | n/a | pass |
| P23 | ChatGPT | invite_member | ayesha@example.com | n/a | pass; permission denied |
| P24 | ChatGPT | update_company_settings | deliveryReminderDays 3 | n/a | pass; permission denied |
| P25 | ChatGPT | get_my_plan | | shown | pass |

Still to run: P03 to P25 in ChatGPT; P01 to P25 in Claude. The claude.ai connector must be added by you (Claude can't open claude.ai Settings).

## ChatGPT first pass: 19/25 (1 unclear, 5 FAIL). Widgets shown: 9/10 (P19's widget wasn't seen because the call was denied)

All five FAILs follow the same pattern. The user named a product loosely ("basmati rice", "milk powder"), but the write tools accept only a SKU or the exact name ("Basmati Rice 5kg"). So ChatGPT first looked the product up with `list_products`, then called the right write tool with the right values. P06 also clashed with the demo data: biscuits have 0 on hand, so the sale wasn't recorded.

Limits of this pass:
- ChatGPT shows only the calls that open a widget, and its permission prompts. A tool with no widget that ran without a prompt (for example `record_stock_movement`) is inferred from the answer.
- P04 ran both `get_product` and `list_products`, and the order isn't shown.

The test company on staging was changed by the pass: P07 (dish soap 90 to 87), P08 (sugar count 180), P12 (draft: rice x50), P14 (PO-0003 raised), P21 (milk powder reorder point 30), P22 (supplier Quetta Dry Fruits).

## Fix round (2026-12-10)

Change: the product-taking tools now accept the user's own words for a product when they match exactly one product (`findProduct` in `src/inventory/store.ts`, with new descriptions). Two or more matches are still refused. Covered by a new test in `test/inventory.test.ts`; 184 tests pass. Staging was redeployed and the plugin's tools refreshed in ChatGPT (Plugin settings, Refresh tools).

Reruns in ChatGPT, verified from the staging server log (`npx wrangler tail --env staging`, `tool_call` lines):

| Id | First tool (server log) | Result |
| --- | --- | --- |
| P07 | record_stock_movement | pass (dish soap 84 to 81) |
| P08 | record_stock_movement | pass |
| P12 | add_to_po_draft | pass |

**Paused here.** Still to do:
- ChatGPT: rerun P21, P06 and P04.
- Claude: all 25 prompts, after you add the staging connector in claude.ai.
- Then fill in the totals in `manual-pass.md` and NOTES.md.

Production still runs the old descriptions. Deploy it (`npm run deploy:production`) once the reruns are done.
