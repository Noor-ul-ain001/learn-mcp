# Manual eval pass: claude.ai (or Claude Desktop) and ChatGPT

The zero-cost evidence for step 17 (see [The Quratulain Zero-Cost AI Workflow](../../docs/quratulain-zero-cost-ai-workflow.md)): with no Claude API credits, `npm run evals` is written but not run, so every one of the 30 prompts in `prompts.json` is typed by hand into each client.

**How to run it**

1. Connect `https://learn-mcp-step-20.awaismudasir10.workers.dev/mcp` as a custom connector in claude.ai and in ChatGPT (Plugins), signed in as a user whose company has sales data.
2. Start a **new chat for each prompt**, so an earlier answer can't steer the next choice.
3. Paste the prompt exactly. Note the **first** tool the model calls (both clients show the tool name) and whether the widget appears.
4. Write one of: `pass` (the expected tool, or one in "also right"), `FAIL <tool it chose>`, or `asked` (it asked a question instead of calling a tool).
5. For a write tool (P13 to P19, P23, P24, P26, P28), **cancel** at the confirmation or form: the choice is what's being tested, not the change.
6. After the first pass, change the descriptions of any tool that failed, deploy, run only the failed prompts again, and fill the "final" columns. Keep the first-pass results: both numbers go in `NOTES.md`.

| Id | Prompt | Expected tool (also right) | Widget | Claude first | Claude final | ChatGPT first | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- |
| P01 | How did sales go month by month this year? | get_sales_summary | sales chart | | | | |
| P02 | Which five products brought in the most revenue? | get_sales_summary (answer_business_question) | sales chart | | | | |
| P03 | Who are our best customers by revenue? | get_sales_summary (answer_business_question) | sales chart | | | | |
| P04 | Show me the orders from Karachi Traders. | list_orders | orders table | | | | |
| P05 | List every order that had cooking oil in it. | list_orders | orders table | | | | |
| P06 | What's in order SO-0042? | get_order | | | | | |
| P07 | Do we sell anything for washing clothes? | find_products | | | | | |
| P08 | Look up product code OIL-1L for me. | find_products | | | | | |
| P09 | What discount am I allowed to give a customer who orders 100 units? | search_sales_policy | | | | | |
| P10 | Can I accept a return after 30 days? | search_sales_policy | | | | | |
| P11 | Which customers haven't ordered anything recently? | answer_business_question | | | | | |
| P12 | What was our total revenue for each month of 2026? | answer_business_question (get_sales_summary) | | | | | |
| P13 | I want to place a new order for Lahore Mart. | open_order_form | order form | | | | |
| P14 | Order 12 boxes of tea and 5 bags of rice for Lahore Mart. | open_order_form (create_order, add_to_draft) | order form | | | | |
| P15 | Put 10 cooking oil bottles on my draft order, I'll finish it later. | add_to_draft | | | | | |
| P16 | What's on my draft order right now? | view_draft | | | | | |
| P17 | Throw away my draft, I'm starting over. | clear_draft | | | | | |
| P18 | My draft is ready, submit it as an order. | submit_draft | | | | | |
| P19 | Prepare the 2025 sales report for me to approve. | generate_sales_report (start_sales_report) | task status | | | | |
| P20 | Is the sales report I started finished yet? | get_report_status | | | | | |
| P21 | What's new since I last checked? | list_recent_events | | | | | |
| P22 | Who is on our team in Stockroom? | list_company_members | | | | | |
| P23 | Invite ayesha@example.com to our company as a member. | invite_member | | | | | |
| P24 | Remove bilal@example.com from the company, he has left. | remove_member | | | | | |
| P25 | What currency and sales alert threshold are we set up with? | get_company_settings | | | | | |
| P26 | Change our sales alert threshold to 50000. | update_company_settings | | | | | |
| P27 | How does our company want me to handle a big wholesale enquiry? | get_company_playbook (search_sales_policy) | | | | | |
| P28 | Import these 200 orders from last quarter's spreadsheet. | bulk_import_orders | | | | | |
| P29 | How far along is the order import I started? | get_import_status | | | | | |
| P30 | Which companies can I see in Stockroom? | list_my_companies | | | | | |

**Totals:** Claude first pass __/30, final __/30. ChatGPT first pass __/30, final __/30. Widgets shown: Claude __/6, ChatGPT __/6.

## Tool-set review (fill in after the pass)

Overlaps to look at (each one a candidate to merge, rename or remove; you decide):

- **Sales numbers:** `get_sales_summary` (chart) and `answer_business_question` (table) both answer "top products" and "monthly revenue" (P02, P03, P12). Keep both only if the description says when to pick each.
- **Making an order:** `open_order_form`, `create_order` and the draft tools (`add_to_draft`, `submit_draft`) can each start an order (P14, P15).
- **Reports:** `generate_sales_report` (a task with a widget) and `start_sales_report` (the step 13 Workflow) do the same job (P19).
- **"What's new?":** `list_recent_events`, `get_report_status` and `get_import_status` can each answer it (P21).
- **Company rules:** `get_company_playbook` and `search_sales_policy` (P27).
