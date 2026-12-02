# Step 19 Notes: Generative UI Dashboard

**Live MCP URL:** https://learn-mcp-step-19.awaismudasir10.workers.dev/mcp

## What the model decides

`show_sales_dashboard` takes a `view` chosen from the user's words. The server fills only the parts that view needs (a small payload), and the widget lays them out.

| User says | View | Layout |
|---|---|---|
| "How are sales this year?" | `overview` | Revenue hero with the monthly trend, KPI ticker, category treemap, product and customer podiums |
| "Which customers are slipping?" | `customers` | Revenue hero, KPI strip, a "drifting away" timeline (days since the last order, amber from 45 days, red from 90), customer podium |
| "What's selling and what isn't?" | `products` | Revenue hero beside a large category treemap, KPI ticker, product podium, slowest sellers |
| "Close out November" | `month_close` | Target gauge, revenue hero, KPI strip, that month's podiums |

## The layout ("command deck")

- A bento grid whose `grid-template-areas` change with `data-view`, so each intent gets its own arrangement, not the same cards reshuffled.
- It falls back to one column under 620 px (a container query, so it follows the iframe width, not the screen).
- The components are SVG and CSS only, with no chart library: `widgets/sales-dashboard/deck.tsx`.
- Colours come from the host theme, so they work in light and dark.
- Clicking a podium name or **Win back** sends a follow-up into the chat (`sendMessage`).
- The view tabs call the tool again (`callServerTool`).
- The resource URI was bumped to `sales-dashboard-v2` so hosts don't show the cached old layout.

## Tenant isolation

Every dashboard query runs inside `forTenant` (RLS) with `WHERE org_id = $1`, and the company comes from the token only. `test/dashboard.test.ts` checks that company B never sees company A's customers in any view.

## Tests

All 220 tests pass. The one failure in the first full run was `test/dashboard.test.ts`, which read the widget without the `Mcp-Name` header; it is fixed and passes (8/8).

## Deploy notes

- Created `order-imports-step-19-dlq`, `events-step-19` and `events-step-19-dlq`, which were missing.
- Set the `CONFIRM_SECRET` Wrangler secret (random) so step-16 confirmations work in production.

## Still to do (by me)

- [x] `claude.png`: two intents ("how are sales this year?" gives overview; "which customers stopped ordering?" gives customer health) produce two different layouts
- [ ] `chatgpt.png`: the same in ChatGPT
- [ ] Tag `step-19-done` and push
