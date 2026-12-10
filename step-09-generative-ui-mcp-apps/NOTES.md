Live MCP URL: https://learn-mcp-step-09.learn-mcp-step-06.workers.dev/mcp

> **Redeployed on 2026-12-10 to a second Cloudflare account.** The step was first built, deployed and tested at `https://learn-mcp-step-09.awaismudasir10.workers.dev/mcp`, and the screenshots in this folder were taken there. My first account reached the free plan's limits (10 D1 databases and 10 Hyperdrive configs), so I retired the step there and deployed the same code to a second free account, with its own D1 sign-in database, settings KV namespace and Hyperdrive configs on the same Neon branch. The sign-in database is new, so you sign up again; then copy the sample data into your company with `npm run db:seed -- <company-id> --target=prod`.
>
> - **Deleted:** the Worker `learn-mcp-step-09`, its D1 sign-in database and its Hyperdrive config(s). Queue consumers were detached first.
> - **Kept:** the code in this folder, and the business data on Neon branch `step-09` (project `step5`). The D1 sign-in data was exported before deletion and is kept outside the repository, because it holds users' emails and sessions.
> - **To bring it back:** free a D1 and a Hyperdrive slot, then `npx wrangler d1 create learn-mcp-step-09-auth` and apply `migrations/`, and create the Hyperdrive config with `node scripts/connector.ts --target=prod` (it gives the connector role a new password on the kept branch). Put the new ids in `wrangler.jsonc`, set the secrets again, `npm run deploy`, and sign in again (or restore the export with `wrangler d1 execute --file`).

# Step 09 notes: generative UI with MCP Apps

The step 8 server now shows its data as screens. Three React widgets render inside the chat, and the model chooses which one to show.

## What the model can show

| Tool | Widget (`ui://`) | When the model should pick it |
| --- | --- | --- |
| `list_orders` | `ui://stockroom/orders-table.html` | "Show me last month's orders", "orders from Karachi Foods" |
| `get_sales_summary` | `ui://stockroom/sales-chart.html` | "How did sales go this year?", "chart our top products" |
| `open_order_form` (new, read-only) | `ui://stockroom/order-form.html` | "I need to put in an order for Karachi Foods" |

- **Fixed screens (book lesson 20.10).** The model picks one of three fixed screens and fills it with data. It never writes HTML.
- **Standard APIs only.** The server uses `registerAppTool` and `registerAppResource` from `@modelcontextprotocol/ext-apps/server`. They set `_meta.ui.resourceUri`, plus the older `ui/resourceUri` key for older hosts. The widgets use the `App` class through `useApp`. Nothing calls `window.openai` or anything Claude-only.
- **The widgets call tools back through the host** (`app.callServerTool`):
  - OrdersTable: **Load more** calls `list_orders` with the next cursor and the same filters. Clicking an order number puts "Show me order SO-… in detail" in the chat (`app.sendMessage`).
  - SalesChart: the **By month / By product / By customer** tabs call `get_sales_summary` again for the same range. **Show as table** switches the chart to a table.
  - OrderForm: **Create order** calls `create_order`. Then the form tells the chat what was created, so the model doesn't create the order a second time.
- **One schema per result.** `src/widgets/contracts.ts` holds the output schemas (Zod 4). The tools use them as `outputSchema`, and the widgets check `structuredContent` against the same schemas before drawing anything. Data that doesn't match shows a readable error, not a half-drawn screen.

## A text answer behind every screen

Every widget tool still returns a short text summary next to `structuredContent`:
- A client without MCP Apps shows the text, and the tool still works.
- `open_order_form` says what to do without a form: ask for the customer, products and quantities, confirm them, then call `create_order`.

## Safety and tenant isolation

- **The widget pages hold no data.** The HTML is the same for every company (tested). Data arrives only as the tool result the host passes in, or through tool calls that go back through the host with the user's own token. So every call a widget makes is checked like the model's own: the company comes from the token, the role from the database, and row-level security applies.
- **The order form can't set prices.** `create_order` copies today's list price in SQL. Both `create_order` and `open_order_form` refuse an extra `unit_price` field. The form only shows an estimate.
- **Names are rendered as text.** React escapes all text, and nothing uses `dangerouslySetInnerHTML`. The preview fixtures include a customer named `<img src=x onerror=…>`, and it shows as plain text.
- **An empty CSP.** Each widget is one self-contained HTML file with React, the ext-apps runtime and the CSS inlined. It loads nothing from other origins, so it needs no `connectDomains` or `resourceDomains`.

## Build and size

- `npm run build:widgets` (`widgets/build.ts`) bundles each widget with esbuild into `dist/widgets/<name>.html`. Wrangler imports those as text, so `dev`, `test`, `typecheck` and `deploy` all build the widgets first.
- **Size:** each widget is about 625 KB minified, about 180 KB gzipped. Zod first made them 900 KB, because it bundles all ~45 translations of its error messages. The build keeps English only and fails if a widget passes 750 KB.
- **Theming:** the widgets follow the host's light or dark theme and the standard style variables (`--color-background-primary`, `--font-sans`, …), with fallbacks.

## Testing a widget before trying a client

The book's field guide (F1) says to test the page in a test host with sample results. `npm run build:widgets` also writes `dist/widgets/preview.html`, a small host built on the standard `AppBridge`:

```bash
npm run build:widgets
cd dist/widgets && python -m http.server 8765   # then open http://127.0.0.1:8765/preview.html
```

- It switches between the widgets, the **ready / empty / error / slow** states, and **light / dark**.
- It logs every message between the widget and the host.
- I checked every widget there (2026-12-09): the table paged to page 2 with the filters kept, the chart switched to products, the form created a sample order and then sent its chat message, and the error state showed the server's message.

## Tests

`npm test`: 183 tests in 17 files, all passing. The new tests are in `test/widgets.test.ts`:
- the three tools point at their `ui://` resources, in both keys, and no other tool has a widget;
- each resource is an MCP App page: inline script and style, nothing from another origin, an empty CSP, under the size budget;
- the page is identical for two different companies;
- every widget tool has a readable text answer;
- `open_order_form` pre-fills only names that exist in the caller's company, reports the rest, and saves nothing;
- **tenant isolation:** each company's form holds only its own customers on both tiers (Alice and Carol shared, Bob dedicated). A customer named only by another company is never matched. The widgets' callbacks (paging, regrouping, Create order) can't reach another company's rows.

Changed tests: the tool count is 17, `open_order_form` is in the contract and in the data matrix, and the cross-tenant "guessed resources" test now expects the three widget pages and refuses any other URI.

## Setup (how to rebuild this step)

1. **Copy:** step 8's code, renamed to step 9.
   - New D1 `learn-mcp-step-09-auth` (auth migrations applied), new KV `learn-mcp-step-09-settings`, a fresh `.dev.vars`.
   - The account was at 10 D1 databases and 10 Hyperdrive configs. I deleted the unused `stockroom-*` and `supplyloop-*` D1s and Hyperdrive configs, and `learn-mcp-auth`.
2. **Neon:** branch `step-09` from `step-08`. I deleted the old `step-06-old-…`, `step-07-old-…`, `step-06-dev` and `dev` branches to make room.
   - The owner strings are in the git-ignored `.env.owner` (the `-pooler` host).
3. **Migrations:** `npm run db:migrate -- --all --target=prod`. Step 9 adds no migration.
4. **Hyperdrive:** `npm run db:connector -- --all --target=prod` created `learn-mcp-step-09` and `learn-mcp-step-09-tenant-enterprise`, with caching off.
5. **Deploy:** `npm run deploy` (which builds the widgets first), then `npx wrangler secret put BETTER_AUTH_SECRET`.
6. **Your company's data:** as in step 8, `npm run db:seed -- <company-id> --target=prod` and `npm run embed -- <company-id> --policies=standard --target=prod` after you sign in.

## Prompts that should each produce a different widget

1. "Show me our orders from last month." Expect the **orders table**. Press **Load more**, and click an order number.
2. "How have our sales gone month by month this year? Chart it." Expect the **sales chart**. Switch to **By product**.
3. "Which customers bring in the most revenue?" Expect the **sales chart**, by customer.
4. "I need to put in an order for Karachi Foods: 3 cooking oil and 2 basmati rice." Expect the **order form**, pre-filled. Change a quantity and press **Create order**.
5. "List orders from a customer called Unicorn Traders." Expect an empty table that says no orders match.

## Client checklist (to do in Claude and ChatGPT)

| Check | Claude (web, Desktop) | ChatGPT |
| --- | --- | --- |
| Each prompt above shows its widget | | |
| Light and dark theme follow the app | | |
| Load more, the chart tabs and Create order work (callbacks through the host) | | |
| An error (a wrong customer in the form) shows the server's message in the widget | | |
| Without a widget, the text answer still makes sense | | |

Known differences to look for:
- Claude Desktop caches widget pages: quit it fully after a redeploy.
- ChatGPT may ask for approval before a widget's `create_order` call.
- The size of the frame can differ between hosts. The widgets ask for their height (`autoResize`).

## Screenshots

Claude screenshots retaken on 10 Dec 2026 from the redeployed server; `chatgpt.png` is from 29 Nov 2026.

- `claude.png`: Claude drawing the sales chart widget for 2026 by month (month, product and customer tabs; 279 orders, 1,798,680.00), with the best and weakest month.
- `chatgpt.png`: the same chart widget in ChatGPT for the same question.

## Reflection

- What I learned: Instead of only text, the server can show a small screen (a widget) in the chat: an orders table, a sales chart or an order form. The model only picks the screen and fills it with data; it never writes HTML. Every widget tool still sends a short text answer, so it works in a client with no widgets.
- What was hard and how I got past it: The widgets were too big at first (about 900 KB), because Zod packs its error messages in many languages. I kept English only and the build now fails above 750 KB. I also tested each widget in a small preview page before trying it in Claude and ChatGPT.
- What I will learn next on my own: I want to learn more about how the host and the widget talk to each other, so a widget can do more (like paging and filters) without sending a lot of data into the chat.
