---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in user's company with the Stockroom tools - the month's revenue against the trend and the company's target, what drove it, the orders worth a look, and two or three recommendations. Use when someone asks for a monthly review, a month-end report, "how did we do last month", or a sales summary for a manager.
---

# Monthly sales review

A review a sales manager can read in two minutes: one month's results, why they happened and what to do next. Every number comes from a tool call in this conversation. Never estimate, round up or fill a gap from memory.

## Before you start

1. **Pick the month.** If the user didn't name one, use the last complete calendar month and say which month you chose. A review covers the 1st to the last day of that month (`from` and `to` as YYYY-MM-DD).
2. **Load the company's own rules.** If the `company-playbook` skill is available, read it now for the monthly target and sign-off steps; otherwise call `get_company_playbook`. If no target is set, say so and compare with the previous months only.
3. **Get the currency** from `get_company_settings` and use it on every amount.

## Gather the numbers (in this order)

| # | Call | Why | Screen |
| --- | --- | --- | --- |
| 1 | `show_sales_dashboard` with `blocks: ["kpis", "top_products", "top_customers"]` for the month, `title: "<Month> review"` | The month at a glance: revenue, orders, average order, and who and what drove it, in one screen | Dashboard |
| 2 | `get_sales_summary` with `group_by: "month"`, `to` = the month's last day, `limit: 13` | The month in context: the same month last year and the trend | Sales chart |
| 3 | `show_sales_dashboard` with `blocks: ["kpis"]` for the previous month | Last month's figures to compare against | none, quote the numbers |
| 4 | `list_orders` for the month, `limit: 10` | The orders a manager may want to open | Orders table |
| 5 | `answer_business_question` with `inactive_customers` | Who stopped buying: the main risk | none |

Show at most three screens (the dashboard from call 1, the chart from call 2, the table from call 4), so the review doesn't turn into a wall of widgets. Don't ask the dashboard for blocks another call already shows (no `monthly_trend` beside the chart, no `recent_orders` beside the table). If the user's app shows no screens, the tools' text answers have the same numbers: carry on.
If a call fails, say which number is missing and continue with the rest. Don't retry more than once.

## Write the review

Use the shape in `references/review-template.md`:

1. **Headline:** one sentence with the month's revenue, the change from the previous month (percent) and, if a target is set, the percent of target reached.
2. **Three numbers:** revenue, orders and average order value from call 1, each with last month's figure from call 3 beside it.
3. **What drove it:** two or three bullets naming the top products and customers from call 1. Explain, don't just list.
4. **Watch list:** inactive customers from call 5 (at most three), and any order from call 4 that looks unusual (much larger than the rest).
5. **Recommendations:** two or three concrete actions, each tied to a number above.
6. **Sign-off:** if the playbook lists sign-off steps for a review, end with them as a checklist. Don't claim anyone has signed off.

## Rules that always hold

- Only the signed-in user's company: the tools already scope every call, so never ask for or use a company name or ID.
- Discounts, returns or credit terms in a recommendation must come from `search_sales_policy`, with its citation. If it abstains, say the policies don't cover it.
- The review only reads. Don't create orders or change settings while preparing it.
