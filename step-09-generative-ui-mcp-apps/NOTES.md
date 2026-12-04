# Step 09 Notes: Generative UI with MCP Apps

**Live MCP URL:** https://learn-mcp-step-09.awaismudasir10.workers.dev/mcp

## How I set it up

| Piece | What it is |
|---|---|
| Neon branches (project `step5`) | `step-08` → `step-09` → `step-09-dev` (local development and tests). I deleted `step-06-dev` to stay under Neon's limit of 10 branches |
| Hyperdrive | **Shared with step 8** (`learn-mcp-step-08` and `learn-mcp-step-08-tenant-db-enterprise`, branch `step-08`, caching off). My Cloudflare account is at its limit of 10 configs, and step 9 runs no migrations, so the live step 9 Worker reads the step 8 branch. Local development and tests use `step-09-dev` |
| KV | `learn-mcp-step-09-cache`, bound as `CACHE` |
| Auth | Shares the step 4 D1, with the same `BETTER_AUTH_SECRET` |

```bash
npm run build:widgets   # React widgets -> dist/widgets/<name>/index.html (one self-contained file each)
npm run dev             # builds widgets, then wrangler dev
npm test                # builds widgets, then all tests (Workers runtime)
npm run deploy          # builds widgets, then wrangler deploy
npm run typecheck       # server (Workers types) + widgets (DOM + React)
```

## How it works

**I use only the standard APIs.** The server uses `registerAppTool` and `registerAppResource` from `@modelcontextprotocol/ext-apps/server`, and the widgets use the `App` class through `@modelcontextprotocol/ext-apps/react` (`useApp`, `useHostStyles`). There is no `window.openai` and nothing that only works in Claude, so the same widgets render in Claude and ChatGPT.

**The build.** Each widget is a small React app in `widgets/<name>/`. `scripts/build-widgets.ts` runs Vite with `vite-plugin-singlefile`, so React, the CSS and the ext-apps runtime are all inlined into one HTML file. The host's iframe sandbox blocks scripts from other origins, so inlining is required. The build fails if a widget goes over 600 KB, and each one is about 450 KB, or about 130 KB gzipped.

**Serving.** `wrangler.jsonc` has a `Text` rule for `**/*.html`, so `src/widgets.ts` imports the built files as strings and registers each as a `ui://stockroom/<name>-v1.html` resource with the MIME type `text/html;profile=mcp-app`. I put the version in the URI so a changed widget gets a new URI and hosts do not show an old cached copy.

**Linking.** A tool points at its widget with `_meta.ui.resourceUri`. The handler still returns a text summary plus `structuredContent`, and the host passes the result to the widget (`ontoolresult`). Clients without MCP Apps ignore `_meta.ui` and show the text, so nothing breaks.

**The screens are fixed (book lesson 20.10).** The model picks one of three fixed screens and fills it with data. Composing screens from approved parts comes in step 19.

## What I built

| Widget | Tool | Two way messaging |
|---|---|---|
| **OrdersTable** | `list_orders` | **Load more** calls `list_orders` again from the widget (`app.callServerTool`) with the model's filters (`ontoolinput`) and the next cursor |
| **SalesChart** (a bar chart with no chart library) | `get_sales_summary` | The **month / product / customer** buttons call `get_sales_summary` again from the widget |
| **OrderForm** | `open_order_form` (new and read only: the company's customers and products with list prices) | **Create order** calls `create_order` from the widget, shows the new order number or the server's error, then quietly tells the model with `app.updateModelContext` |

**Theming.** `useHostStyles` applies the host's CSS variables, fonts and `data-theme` or `color-scheme`, and the CSS falls back to `light-dark()` colours when a host sends none.

**Accessibility.** I used real `<table>` elements with headers. The chart is a table too, so screen readers read the label and amount, and the bars are `aria-hidden`. Form fields have labels, errors use `role="alert"`, and focus is visible.

**Payload.** Tool results stay small, at most 50 orders, 50 groups and 200 customers or products. The large part, the HTML, is a resource fetched once.

**Tool descriptions** now say which screen each tool shows, so the model can choose: browsing orders gives the table, totals, trends and rankings give the chart, and "I want to enter an order" gives the form. `create_order` says to use `open_order_form` when the user wants to fill the order in themselves.

## Prompts that should each produce a different widget

1. "Show me our orders from November." → **OrdersTable**
2. "Show me Karachi Foods' orders." → **OrdersTable** (filtered)
3. "Chart our sales by month this year." → **SalesChart** (month)
4. "Which products sell the most? Show it as a chart." → **SalesChart** (product)
5. "I want to enter a new order." → **OrderForm**
6. "Record 5 Basmati Rice 5kg for Karachi Foods." → `create_order` directly, because all the details are given and no form is needed

## What my tests prove

`npm test` passes **133 tests** in 8 files, plus the app layer data matrix (23 pass and 25 are skipped). My new `test/widgets.test.ts` has 6 tests. They check that the three tools carry `_meta.ui.resourceUri` and that `resources/list` has exactly the three widgets. Each resource has the MCP App MIME type, starts with `<!doctype html>`, has no external `<script src>` or stylesheet, and is under 600 KB. The widget HTML is identical for two companies and contains no company data. `open_order_form` returns only the caller's customers and products even when another company's `org_id` is slipped in, the form's `create_order` call refuses another company's customer, and every widget tool still returns a text summary. The cross tenant suite now calls `open_order_form` too.

**Tenant isolation.** The widget HTML holds no data and is the same for every company. All data comes from tool results, and every tool a widget calls (`list_orders`, `get_sales_summary`, `create_order`) goes back through `/mcp`, where the company and role are resolved again from the verified token and the database. No tool takes a company id.

## My test checklist (Claude web and Desktop, ChatGPT)

| Check | Claude | ChatGPT |
|---|---|---|
| Each of prompts 1 to 5 renders its widget | ☑ (table, chart, form) | ☑ (chart) |
| Light and dark theme both readable | ☑ (dark) | ☑ (light) |
| OrdersTable **Load more** adds rows (needs more than 20 orders, or ask for `limit` 5) | ☐ | ☐ |
| SalesChart grouping buttons switch the chart | ☑ (month → product) | ☐ |
| OrderForm creates an order, which then appears in "show my latest orders" | ☐ | ☐ |
| OrderForm with a future date shows the server's error in the form | ☐ | ☐ |
| A member (not an admin) still sees only their company's data | ☐ | ☐ |

**Differences I watch for.** Claude Desktop caches widget HTML, so after a change I fully quit and reopen it, and the `-v1` URI also helps. ChatGPT may ask to confirm a tool the widget calls, and may show the widget in a card with its own border. If a client shows no widget, the text answer still appears.

## My screenshots

`claude.png` shows the SalesChart (by month) rendering in claude.ai in the dark theme, from "Chart our sales by month this year." `chatgpt.png` shows the same SalesChart rendering in ChatGPT in the light theme.

## What I built, in order

I copied step 8 and made the Neon branches `step-09` and `step-09-dev` and a KV namespace, sharing Hyperdrive with step 8 because of the limit. I planned the work, then set up the widget build (`build:widgets`, which runs before dev, test and deploy). I linked OrdersTable to `list_orders`, then built SalesChart and OrderForm, which calls `create_order` from the widget. I wrote the descriptions so the model picks the right widget, along with the test prompts. Finally I deployed, worked through the checklist above, took screenshots in Claude and ChatGPT, and tagged `step-09-done`.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
