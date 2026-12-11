# Step 19 notes: an intent-driven sales dashboard

**Live MCP URL:** https://learn-mcp-step-19.awaismudasir10.workers.dev/mcp

## What changed

- **The dashboard tool, `show_sales_dashboard`** (`src/tools/show-dashboard.ts`). The model turns the user's intent into a short list of approved blocks (`kpis`, `monthly_trend`, `top_products`, `top_customers`, `recent_orders`; one to four of them) and an optional date range. The server fills every block for the caller's company in one `forTenant` transaction and returns structured content plus a text answer with the same numbers. The model chooses *what* to show, never *how*: no HTML, styles, SQL or company id comes from the model.
- **A composable widget library** (`widgets/lib/index.tsx`): `Card`, `KpiCards`, `ColumnChart`, `BarList` and `DataTable`, with one theme (`widgets/shared/styles.css`, host colours through CSS variables). The five screens (dashboard, sales chart, orders table, order form, task status) are built from these parts, so they look and behave alike.
- **Intent map** in `INTENTS.md`: ten intents (I1 to I10) mapped to the tool, the skill and the screen each one needs. The tool descriptions say the same in the model's words, so the model can tell the dashboard (broad questions, several things at once) from the sales chart (one ranking or trend) and the orders table (specific orders).
- **The `monthly-sales-review` skill** now builds the review from the dashboard first, then the chart, then the orders table, with no more than three screens.
- **Eval set:** `evals/dashboard-prompts.json` has 20 realistic prompts (two per intent), each with the expected tool, arguments and widget. `evals/dashboard-manual-pass.md` is the score sheet for the manual pass in Claude and ChatGPT.
- **Tests:** `test/dashboard.test.ts` checks every block, the 4-block and 5-row limits, that the dashboard and the sales chart give the same totals for the same dates, and the dashboard as three companies on the shared and dedicated tiers. A hostile product name (`<img onerror>`) in the widget preview shows as plain text.

## Results (2026-12-10)

- Typecheck and architecture check clean (every rule in `ARCHITECTURE.md` holds).
- Tests: **26 files, 269 tests passed**, including the cross-tenant suite.
- Deployed to production (`learn-mcp-step-19`, version `5291bd42`).
- `node scripts/smoke.ts --env=production`: **9 of 9 checks passed**, including "company B does NOT see company A's value (tenant isolation)" and "show_sales_dashboard returns the blocks asked for, and ui://stockroom/dashboard.html is served".
- `node scripts/evals.ts --dry-run --env=production`: 31 tools, every expected tool exists. I made no Claude API call: the evals use the free path ([The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md)), and the 20 dashboard prompts are a manual pass in each client.
- **Dashboard eval, Claude pass (11 Dec 2026):** 18 of 20 in claude.ai on production, which meets the 90 percent target. D02 got a chart instead of the dashboard, and D15 picked `start_sales_report` instead of the task tool. Details in `evals/dashboard-manual-pass.md`; the tools came from the Worker's own logs (`evals/claude-pass-tool-calls.txt`).
- **Still to do by hand:** the manual pass in ChatGPT (`evals/dashboard-manual-pass.md`) and the `chatgpt.png` screenshot.

## Setup

- Production only (one Worker, no staging), to stay inside the free plan. Its own D1 `learn-mcp-step-19-auth`, KV, four queues, Workflow `learn-mcp-step-19-sales-report`, rate-limit namespace, and secrets `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY`.
- Neon branch `step-19` from `step-18`, in the project `learn-mcp-step14` (the `step5` project hit its 10-branch limit), reached through Hyperdrive with caching off.
- CI: `.github/workflows/step-19.yml`.

## Retrospective: where generative UI helped, and where a fixed UI is better

**It worked well for:**
- **Broad questions.** "How are we doing?" or "numbers and the latest orders" gets one screen with exactly the blocks asked for, instead of a fixed page that shows everything.
- **Questions that cut across data.** A single screen can show the KPIs, top customers and recent orders together, which one-widget-per-tool (step 9) couldn't do.
- **Safety.** Because the model only picks from five approved blocks, the screens stay safe and consistent, and isolation is enforced in one place (the server fills every block for the caller's company).
- **Clients without widgets.** The text answer carries the same numbers, so ChatGPT is still useful when it doesn't show a widget.

**A fixed UI is better for:**
- **Repeated, routine work.** Order entry is the same form every time. The model only decides *when* to open it, and the form itself stays fixed.
- **Exact, comparable numbers.** A monthly board pack that must look the same each month is better as a fixed report (the Workflow report from step 13).
- **When the choice is wrong.** Close intents ("top products" vs. "overview") sometimes pick the dashboard where the chart was expected. The descriptions reduce this, but a fixed screen can never pick the wrong view.
- **Long sessions.** Each intent draws a new screen. Someone who wants to stay on one view and keep filtering is better served by the chart's own tabs, which are a small fixed UI inside the generated one.

## Practice

Practice: (write your answers here before opening them)

## Reflection

- What I learned: In generative UI the model chooses which screen to show from what the user wants, and the server only gives it the tools, the data and the widgets.
- What was hard and how I got past it: Keeping the widget data small and the same in every client took care. The shared security test from step 16 also failed here sometimes, and the same fix made it pass.
- What I will learn next on my own: I want to learn more about designing dashboards that are easy to read, with good charts and colours.
