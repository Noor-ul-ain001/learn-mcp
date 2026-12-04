# Step 19 Notes: Generative UI Dashboard

**Live MCP URL:** https://learn-mcp-step-19.awaismudasir10.workers.dev/mcp

## What the model decides

`show_sales_dashboard` takes a `view` that the model chooses from the user's words. My server fills only the parts that view needs, which keeps the payload small, and the widget lays them out.

| User says | View | Layout |
|---|---|---|
| "How are sales this year?" | `overview` | A revenue hero with the monthly trend, a KPI ticker, a category treemap, and product and customer podiums |
| "Which customers are slipping?" | `customers` | A revenue hero, a KPI strip, a "drifting away" timeline (days since the last order, amber from 45 days and red from 90) and a customer podium |
| "What's selling and what isn't?" | `products` | A revenue hero beside a large category treemap, a KPI ticker, a product podium and the slowest sellers |
| "Close out November" | `month_close` | A target gauge, a revenue hero, a KPI strip and that month's podiums |

## How I designed the layout (a "command deck")

It is a bento grid whose `grid-template-areas` change with `data-view`, so each intent gets its own arrangement instead of the same cards shuffled around. Below 620 px it falls back to one column, using a container query so it follows the iframe's width rather than the screen's. I built the components with SVG and CSS only, with no chart library, in `widgets/sales-dashboard/deck.tsx`. The colours come from the host theme, so they work in light and dark.

Clicking a podium name or **Win back** sends a follow up message into the chat (`sendMessage`), and the view tabs call the tool again (`callServerTool`). I bumped the resource URI to `sales-dashboard-v2` so hosts do not show the old cached layout.

## Tenant isolation

Every dashboard query runs inside `forTenant`, under row level security, with `WHERE org_id = $1`, and the company comes only from the token. `test/dashboard.test.ts` checks that company B never sees company A's customers in any view.

## What my tests prove

All 220 tests pass. The one failure in my first full run was in `test/dashboard.test.ts`, which read the widget without the `Mcp-Name` header. I fixed it, and all 8 tests there now pass. `npm run check:architecture` also passes against the rules in [ARCHITECTURE.md](ARCHITECTURE.md).

## What I did when deploying

I created `order-imports-step-19-dlq`, `events-step-19` and `events-step-19-dlq`, which were missing. I also set a random `CONFIRM_SECRET` with Wrangler so the step 16 confirmations work in production.

## My screenshots, and what is left

`claude.png` shows two intents producing two different layouts: "how are sales this year?" gives the overview, and "which customers stopped ordering?" gives customer health. I have tagged `step-19-done`. I still need to take `chatgpt.png` showing the same thing in ChatGPT.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
