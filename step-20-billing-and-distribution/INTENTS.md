# Intents to screens (step 19)

Stockroom's users don't navigate menus. They say what they want, and the model picks the tool, the skill and the screen. This table is the contract for those choices: the tool descriptions say the same thing in the model's words, and `evals/dashboard-prompts.json` tests it (two prompts per intent).

The model chooses **what** to show, never **how**. Every screen is one of five fixed `ui://` widgets. The dashboard's blocks come from a fixed list (`DASHBOARD_BLOCKS` in `src/widgets/contracts.ts`), and the server fills them for the caller's company. The model never writes HTML, styles, SQL or a company id.

| # | Intent (what the user means) | Example | Tool | Skill | Screen |
| --- | --- | --- | --- | --- | --- |
| I1 | Overview: "how are we doing?" | "Give me a quick overview" | `show_sales_dashboard` with `kpis` plus one or two more blocks | none | Dashboard |
| I2 | A period at a glance, or a written review of it | "How did we do in November?" / "Write last month's review" | `show_sales_dashboard` with `kpis`, `from` and `to` set; for a written review, then `get_sales_summary`, `list_orders` and `answer_business_question` | `monthly-sales-review` (written review only) | Dashboard (plus Sales chart and Orders table in a review) |
| I3 | Trend over time | "Chart revenue month by month" | `get_sales_summary` with `group_by: "month"` | none | Sales chart |
| I4 | Rank products | "Which products sell best?" | `get_sales_summary` with `group_by: "product"`, or the `top_products` block beside other blocks | none | Sales chart or Dashboard |
| I5 | Rank customers | "Who are our biggest customers?" | `get_sales_summary` with `group_by: "customer"`, or the `top_customers` block | none | Sales chart or Dashboard |
| I6 | Find specific orders | "Lahore Mart's orders in October" | `list_orders` with filters | none | Orders table |
| I7 | Start an order | "Enter an order for Karachi Foods" | `open_order_form` | none | Order form |
| I8 | A long report | "Build the 2025 sales report" | `generate_sales_report` (a Task) | none | Task status |
| I9 | One of the ten fixed business questions | "Who stopped ordering?" | `answer_business_question` | none | none (text) |
| I10 | Today's desk: what needs attention now | "What should I look at first today?" | `show_sales_dashboard` with `recent_orders` (and `kpis` for this month) | none | Dashboard |

The written monthly review (I2 with the skill) runs several calls, so it is not in the automated eval (which scores the first tool call); it is checked by hand in `evals/dashboard-manual-pass.md`.

## How the model tells the dashboard from the chart

- **Dashboard** when the question is broad or names several things at once ("how are we doing", "numbers and the latest orders"). It is one read-only screen with one to four blocks.
- **Sales chart** when the question is about one ranking or one trend, or the user wants to switch the grouping. It has tabs that call `get_sales_summary` again.
- **Orders table** when the user wants individual orders, filtered or paged.

Both screens read the same order lines with the same date filter, so their numbers always agree (`test/dashboard.test.ts` checks it).

## Rules the screens keep

- **Tenant isolation:** every block is filled inside one `forTenant` transaction, from the company in the caller's token. Row-level security is the safety net, and the cross-tenant suite (`test/tool-matrix.ts`, `test/dashboard.test.ts`) calls the dashboard as three companies on the shared and dedicated tiers.
- **A text answer behind every screen:** the dashboard's text answer carries the same numbers, for ChatGPT or any client that shows no widget.
- **Small payloads:** at most four blocks, five rows each, and 12 months. A dashboard result is a few KB.
- **Names as text:** every customer and product name is rendered by React as text, never as HTML. The preview's hostile name, `<img onerror>`, shows as plain text.
