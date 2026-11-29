# Step 09 Notes: Generative UI with MCP Apps

**Live MCP URL:** https://learn-mcp-step-09.awaismudasir10.workers.dev/mcp

## Setup

| Piece | What |
|---|---|
| Neon branches (project `step5`) | `step-08` → `step-09` → `step-09-dev` (local dev and tests). `step-06-dev` was deleted to stay under Neon's 10-branch limit |
| Hyperdrive | **Shared with step 8** (`learn-mcp-step-08`, `learn-mcp-step-08-tenant-db-enterprise`, branch `step-08`, caching off). The Cloudflare account is at its 10-config limit, and step 9 runs no migrations, so the live step 9 Worker reads the step 8 branch. Local dev and tests use `step-09-dev` |
| KV | `learn-mcp-step-09-cache`, bound as `CACHE` |
| Auth | Shares the step 4 D1, with the same `BETTER_AUTH_SECRET` |

```bash
npm run build:widgets   # React widgets -> dist/widgets/<name>/index.html (one self-contained file each)
npm run dev             # builds widgets, then wrangler dev
npm test                # builds widgets, then all tests (Workers runtime)
npm run deploy          # builds widgets, then wrangler deploy
npm run typecheck       # server (Workers types) + widgets (DOM + React)
```

## Plan (how it works)

- **Standard APIs only.** The server uses `registerAppTool` and `registerAppResource` from `@modelcontextprotocol/ext-apps/server`; the widgets use the `App` class through `@modelcontextprotocol/ext-apps/react` (`useApp`, `useHostStyles`). No `window.openai` and nothing Claude-only, so the same widgets render in Claude and ChatGPT.
- **Build.** Each widget is a small React app in `widgets/<name>/`. `scripts/build-widgets.ts` runs Vite with `vite-plugin-singlefile`, so React, the CSS and the ext-apps runtime are all inlined into one HTML file. The host's iframe sandbox blocks scripts from other origins, so inlining is required. The build fails if a widget goes over 600 KB (each is ~450 KB, ~130 KB gzipped).
- **Serving.** `wrangler.jsonc` has a `Text` rule for `**/*.html`, so `src/widgets.ts` imports the built files as strings and registers each as a `ui://stockroom/<name>-v1.html` resource with MIME type `text/html;profile=mcp-app`. The version is in the URI so a changed widget gets a new URI and hosts don't show a stale cached copy.
- **Linking.** A tool points at its widget with `_meta.ui.resourceUri`. The handler still returns a text summary plus `structuredContent`; the host passes the result to the widget (`ontoolresult`). Clients without MCP Apps ignore `_meta.ui` and show the text, so nothing breaks.
- **Screens are fixed (book lesson 20.10).** The model picks one of three fixed screens and fills it with data. Composing from approved parts is step 19.

## What was built

| Widget | Tool | Two-way messaging |
|---|---|---|
| **OrdersTable** | `list_orders` | **Load more** calls `list_orders` again from the widget (`app.callServerTool`) with the model's filters (`ontoolinput`) and the next cursor |
| **SalesChart** (bar chart, no chart library) | `get_sales_summary` | **month / product / customer** buttons call `get_sales_summary` again from the widget |
| **OrderForm** | `open_order_form` (new, read-only: the company's customers and products with list prices) | **Create order** calls `create_order` from the widget, shows the new order number or the server's error, then tells the model quietly with `app.updateModelContext` |

- **Theming:** `useHostStyles` applies the host's CSS variables, fonts and `data-theme`/`color-scheme`; the CSS falls back to `light-dark()` colours when a host sends none.
- **Accessibility:** real `<table>`s with headers, the chart is a table (screen readers read label and amount; bars are `aria-hidden`), labelled form fields, `role="alert"` errors, visible focus.
- **Payload:** tool results stay small (at most 50 orders, 50 groups, 200 customers/products); the large part (the HTML) is a resource fetched once.
- **Tool descriptions** now say which screen each tool shows, so the model chooses: browse orders → table, totals/trends/rankings → chart, "I want to enter an order" → form. `create_order` says to use `open_order_form` when the user wants to fill it in.

## Prompts that should each produce a different widget

1. "Show me our orders from November." → **OrdersTable**
2. "Show me Karachi Foods' orders." → **OrdersTable** (filtered)
3. "Chart our sales by month this year." → **SalesChart** (month)
4. "Which products sell the most? Show it as a chart." → **SalesChart** (product)
5. "I want to enter a new order." → **OrderForm**
6. "Record 5 Basmati Rice 5kg for Karachi Foods." → `create_order` directly (all details given, no form)

## Tests

`npm test`: **133 passed** (8 files), plus the app-layer data matrix (23 passed, 25 skipped). New `test/widgets.test.ts` (6 tests): the three tools carry `_meta.ui.resourceUri`; `resources/list` has exactly the three widgets; each resource has the MCP App MIME type, starts with `<!doctype html>`, has no external `<script src>` or stylesheet, and is under 600 KB; the widget HTML is identical for two companies and contains no company data; `open_order_form` returns only the caller's customers and products even with another company's `org_id` slipped in; the form's `create_order` call refuses another company's customer; every widget tool still returns a text summary. The cross-tenant suite now also calls `open_order_form`.

**Tenant isolation:** the widget HTML holds no data (same for every company). All data comes from tool results, and every tool a widget calls (`list_orders`, `get_sales_summary`, `create_order`) goes back through `/mcp`, where the company and role are resolved again from the verified token and the database. No tool takes a company id.

## Test checklist (Claude web + Desktop, ChatGPT)

| Check | Claude | ChatGPT |
|---|---|---|
| Each of prompts 1-5 renders its widget | ☑ (table, chart, form) | ☑ (chart) |
| Light and dark theme both readable | ☑ (dark) | ☑ (light) |
| OrdersTable **Load more** adds rows (needs > 20 orders, or ask for `limit` 5) | ☐ | ☐ |
| SalesChart grouping buttons switch the chart | ☑ (month → product) | ☐ |
| OrderForm creates an order; it then appears in "show my latest orders" | ☐ | ☐ |
| OrderForm with a future date shows the server's error in the form | ☐ | ☐ |
| A member (not admin) still sees only their company's data | ☐ | ☐ |

**Differences to watch:** Claude Desktop caches widget HTML (fully quit and reopen after a change; the `-v1` URI also helps). ChatGPT may ask to confirm a tool the widget calls, and may show the widget in a card with its own border. If a client shows no widget, the text answer still appears.

## Screenshots

- `claude.png`: SalesChart (by month) rendering in claude.ai, dark theme, from "Chart our sales by month this year."
- `chatgpt.png`: the same SalesChart rendering in ChatGPT, light theme

## Progress

- [x] 1. Copied step 8, Neon branches step-09 / step-09-dev, KV; Hyperdrive shared with step 8 (limit)
- [x] 2. Plan (above)
- [x] 3. Widget build (`build:widgets`, runs before dev, test and deploy)
- [x] 4. OrdersTable linked to `list_orders`
- [x] 5. SalesChart and OrderForm (calls `create_order` from the widget)
- [x] 6. Descriptions so the model picks the right widget, test prompts
- [x] 7. Deployed; test checklist above
- [x] Screenshots in Claude and ChatGPT
- [ ] Tag `step-09-done`
