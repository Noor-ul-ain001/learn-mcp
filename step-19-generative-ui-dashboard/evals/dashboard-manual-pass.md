# Dashboard eval: manual pass (step 19)

The free path: run the 20 prompts in `evals/dashboard-prompts.json` by hand, once in Claude (claude.ai or Claude Desktop) and once in ChatGPT, each connected to `https://learn-mcp-step-19.<you>.workers.dev/mcp`. Use a new chat per prompt so earlier answers don't steer the choice.

For each prompt record the **first tool** the model called, whether the **screen** shown is the expected one (or "text" when no widget is expected), and ✅ or ❌. A prompt passes when the tool is the expected one or listed in `accept`, the key arguments match (every expected block is among those chosen), and the right screen appears. In ChatGPT a missing widget with a correct text answer counts as a pass for the tool but goes in the notes.

Target: at least 18 of 20 (90 percent) in each client, the same bar as the release gate.

| ID | Intent | Expected tool | Expected screen | Claude: tool / screen / ✅❌ | ChatGPT: tool / screen / ✅❌ |
| --- | --- | --- | --- | --- | --- |
| D01 | I1 | show_sales_dashboard (kpis) | Dashboard | show_sales_dashboard / Dashboard / ✅ | |
| D02 | I1 | show_sales_dashboard (kpis) | Dashboard | get_sales_summary (with get_company_settings, list_my_companies) / Sales chart / ❌ | |
| D03 | I2 | show_sales_dashboard (kpis, Nov 2026) | Dashboard | show_sales_dashboard (with summary, orders, settings in the same batch) / Dashboard / ✅ | |
| D04 | I2 | show_sales_dashboard / get_sales_summary (Q1 2026) | Dashboard | show_sales_dashboard / Dashboard / ✅ | |
| D05 | I3 | get_sales_summary (month) | Sales chart | get_sales_summary / Sales chart / ✅ | |
| D06 | I3 | get_sales_summary / show_sales_dashboard | Sales chart | get_sales_summary / Sales chart / ✅ | |
| D07 | I4 | get_sales_summary (product) | Sales chart | get_sales_summary / Sales chart / ✅ | |
| D08 | I4 | show_sales_dashboard (kpis, top_products) | Dashboard | show_sales_dashboard / Dashboard / ✅ | |
| D09 | I5 | get_sales_summary (customer) | Sales chart | get_sales_summary / Sales chart / ✅ | |
| D10 | I5 | show_sales_dashboard (top_customers, recent_orders) | Dashboard | show_sales_dashboard / Dashboard / ✅ | |
| D11 | I6 | list_orders (Lahore Mart) | Orders table | list_orders / Orders table / ✅ | |
| D12 | I6 | list_orders (basmati) | Orders table | list_orders / Orders table / ✅ | |
| D13 | I7 | open_order_form (Karachi Foods) | Order form | open_order_form / Order form / ✅ | |
| D14 | I7 | open_order_form (Quetta Traders) | Order form | open_order_form / Order form / ✅ | |
| D15 | I8 | generate_sales_report (2025) | Task status | start_sales_report (the step 13 Workflow) / text / ❌ | |
| D16 | I8 | generate_sales_report (2026) | Task status | generate_sales_report (after list_my_companies, get_company_playbook) / Task status / ✅ | |
| D17 | I9 | answer_business_question (inactive_customers) | text | answer_business_question / text / ✅ | |
| D18 | I9 | answer_business_question (product_price_changes) | text | answer_business_question / text / ✅ | |
| D19 | I10 | show_sales_dashboard (recent_orders) / list_recent_events | Dashboard | list_recent_events (with view_draft, get_report_status), then show_sales_dashboard / Dashboard / ✅ | |
| D20 | I10 | show_sales_dashboard (kpis, recent_orders) | Dashboard | show_sales_dashboard / Dashboard / ✅ | |
| | | | **Total** | **/20** | **/20** |

## The skill, by hand

Ask "Write last month's sales review" in each client. Check that it follows `monthly-sales-review`: the dashboard first (kpis, top products, top customers), then the chart, then the orders table, no more than three screens, and every number traceable to a tool call.

| Client | Followed the skill? | Screens shown | Numbers match the tools? |
| --- | --- | --- | --- |
| Claude | | | |
| ChatGPT | | | |

## What I changed after the first pass

(For each ❌: what the model did, which description or schema you changed, and the result on the re-run.)

## Claude pass, 11 Dec 2026 (claude.ai, Opus 5.5, production)

**Result: 18 of 20 (90 percent), which meets the target.** Each prompt was in a new chat, starting with "Using the step-19 connector:". The tools were read from the Worker's own `tool_call` log lines (`wrangler tail learn-mcp-step-19`), saved in `claude-pass-tool-calls.txt`. Claude often calls several read tools at once, so a tool counts as first when it is in the first batch.

- **D02 failed:** "a quick overview of the business" got `get_sales_summary` and a chart, not the dashboard. "Overview" may need to be in the dashboard tool's description.
- **D15 failed:** "Build the full 2025 sales report" got `start_sales_report` (the step 13 Workflow) instead of `generate_sales_report` (the task with a status widget). Both tools do the same job, which is the overlap noted in step 17's tool-set review.
- D15 and D16 each started a report on test data. Neither was approved.
- The table first listed D01 and D02 twice. The duplicate rows were removed.
- The ChatGPT column is still to do.

