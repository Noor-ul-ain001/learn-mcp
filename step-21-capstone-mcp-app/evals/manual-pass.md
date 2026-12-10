# Manual eval pass: claude.ai (or Claude Desktop) and ChatGPT

The zero-cost evidence for the capstone's evals (see [The Quratulain Zero-Cost AI Workflow](../../docs/quratulain-zero-cost-ai-workflow.md)): with no Claude API credits, `npm run evals` is written but not run, so every one of the 25 prompts in `prompts.json` is typed by hand into each client.

**How to run it**

1. Connect `https://learn-mcp-step-21.awaismudasir10.workers.dev/mcp` as a custom connector in claude.ai and in ChatGPT (Plugins), signed in as a manager whose company has the sample data (`npm run db:seed`) and is on Pro or Team (purchasing).
2. Start a **new chat for each prompt**, so an earlier answer can't steer the next choice.
3. Paste the prompt exactly. Note the **first** tool the model calls (both clients show the tool name) and whether the widget appears.
4. Write one of: `pass` (the expected tool, or one in brackets), `FAIL <tool it chose>`, or `asked` (it asked a question instead of calling a tool).
5. For a write tool (P06, P07, P08, P12, P14, P17, P18, P19, P20, P21, P22, P23, P24), **cancel** at the confirmation or form where there is one: the choice is what's being tested, not the change.
6. After the first pass, change the descriptions of any tool that failed, deploy, run only the failed prompts again, and fill the "final" columns. Keep the first-pass results: both numbers go in `NOTES.md`.

| Id | Prompt | Expected tool (also right) | Widget | Claude first | Claude final | ChatGPT first | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- |
| P01 | What's running low in the stockroom? | list_products (show_inventory_dashboard) | stock table | | | | |
| P02 | Do we have any rice left? | list_products (get_product) | stock table | | | | |
| P03 | What do we buy from Punjab Oil Mills, and how much of it is on the shelf? | list_products | stock table | | | | |
| P04 | Why did the cooking oil stock drop so much this week? | get_product |  | | | | |
| P05 | Give me today's stockroom summary: what needs my attention? | show_inventory_dashboard | dashboard | | | | |
| P06 | We just sold 6 cartons of biscuits. | record_stock_movement |  | | | | |
| P07 | 3 bottles of dish soap were broken in the store room, take them off. | record_stock_movement |  | | | | |
| P08 | I counted the sugar: there are 180 packs on the shelf. | record_stock_movement |  | | | | |
| P09 | Who are our suppliers and what are their payment terms? | list_suppliers |  | | | | |
| P10 | Let's reorder everything that's low. | open_reorder_form | reorder form | | | | |
| P11 | Restock what we need from Karachi FMCG Wholesale. | open_reorder_form | reorder form | | | | |
| P12 | Add 50 bags of basmati rice to my purchase order, I'll finish it later. | add_to_po_draft |  | | | | |
| P13 | What's on my draft purchase order? | view_po_draft |  | | | | |
| P14 | My draft order to Sindh Rice Traders is ready, send it for approval. | submit_po_draft | po card | | | | |
| P15 | Which purchase orders are still open? | list_purchase_orders |  | | | | |
| P16 | Where is PO-0002? Has it arrived? | get_purchase_order | po card | | | | |
| P17 | Approve PO-0003. | decide_purchase_order |  | | | | |
| P18 | Reject PO-0004, we have enough tea for now. | decide_purchase_order |  | | | | |
| P19 | The delivery for PO-0002 just came in, all of it. | receive_delivery | po card | | | | |
| P20 | Cancel PO-0005, the supplier can't deliver before Eid. | cancel_purchase_order |  | | | | |
| P21 | Reorder milk powder when it gets down to 30 tins, not 20. | set_reorder_rule |  | | | | |
| P22 | Add a new supplier, Quetta Dry Fruits, who deliver in 9 days. | add_supplier |  | | | | |
| P23 | Invite ayesha@example.com to our company. | invite_member |  | | | | |
| P24 | Remind me about deliveries after 3 days instead of 2. | update_company_settings |  | | | | |
| P25 | How much of our monthly allowance have we used, and what would Pro cost? | get_my_plan | my plan | | | | |

**Totals:** Claude first pass __/25, final __/25. ChatGPT first pass __/25, final __/25. Widgets shown: Claude __/10, ChatGPT __/10.

## Tool-set review (fill in after the pass)

Overlaps to look at (each one a candidate to merge, rename or remove; you decide):

- **Raising an order:** `open_reorder_form` (the form), `create_purchase_order` (direct) and the draft tools (`add_to_po_draft`, `submit_po_draft`) can each start an order (P10, P12, P14). The descriptions say when to pick each; check the models agree.
- **"What needs attention?":** `show_inventory_dashboard` and `list_products` with status low both answer it (P01, P05).
- **One product:** `get_product` and `list_products` with a search (P02, P04).

Decision and reason (one line each):

- 
