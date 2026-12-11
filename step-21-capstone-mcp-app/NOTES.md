# Step 21 notes: Stockroom Inventory (capstone)

**Live MCP URL:** https://learn-mcp-step-21.awaismudasir10.workers.dev/mcp

Staging: https://learn-mcp-step-21-staging.awaismudasir10.workers.dev/mcp

Stockroom Inventory is Stockroom's second product: stock tracking and purchasing for small distributors and shops. Staff record sales, damage and counts. Managers see what is running low, raise purchase orders to suppliers, approve them, and track each delivery until it arrives. Each customer company is a tenant.

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Claude / Claude Desktop]
    G[ChatGPT plugin]
  end
  C & G -->|Streamable HTTP + OAuth token| MCP["/mcp<br/>auth guard, scopes, tenant context"]
  subgraph Worker["Cloudflare Worker learn-mcp-step-21"]
    MCP --> W[Wrappers: rate limit + audit, plan meter, write limit]
    W --> T[27 tools + 5 ui:// widgets]
    T --> DB[src/db.ts forTenant<br/>connector role, set_config per transaction]
    T --> US[(UserState DO<br/>org:id:user:id<br/>draft PO, write limit)]
    W --> CU[(CompanyUsage DO<br/>org:id:company<br/>monthly units)]
    T --> WF[[PurchaseOrderWorkflow<br/>one run per PO]]
    WF --> DB
    T --> KV[(KV: settings cache)]
    AUTH[Better Auth + organization plugin] --> D1[(D1: users, members, roles)]
    HOOK["/billing/webhook"] --> DB
  end
  DB -->|Hyperdrive, caching off| N[(Neon stockroom-inventory<br/>forced row-level security)]
  T -->|Checkout session| S[Stripe test mode]
  S -->|signed events| HOOK
```

The boundaries are in `ARCHITECTURE.md` (15 rules, 11 of them checked by `scripts/check-architecture.sh` in CI). The threat model is in `SECURITY.md`, logs and traces in `OBSERVABILITY.md`, the release process in `RELEASE.md`, and plans and the directory pack in `DISTRIBUTION.md`.

**Data** (`db/migrations/0002_inventory.sql`, 3NF): `suppliers`, `products` (SKU, supplier, unit cost, reorder point and quantity), `stock_movements` (sale, adjustment, count or receipt; the stock level is the sum of movements, never a column that can drift), `purchase_orders` and `purchase_order_lines`. Every row carries `org_id`. Row-level security is forced, with `USING` and `WITH CHECK`. The connector role can't delete anything or rewrite stock history.

## The core

| Core row | How it is met |
| --- | --- |
| Remote server, good tools | 27 tools with titles, annotations, strict Zod schemas and recoverable errors (`test/tool-contract.test.ts`) |
| Sign-in, many companies | Better Auth with the organization plugin; manager = admin, staff = member; roles re-read on every request |
| Tenant isolation everywhere | Shared tables with forced RLS, tenant-scoped KV keys and Durable Object names, the tenant envelope on every Workflow run, and the cross-tenant suite (`test/tenancy/`, `test/data-matrix.test.ts`) |
| Business data | The five tables above, normalised to 3NF |
| Screens in the chat | Stock table, reorder form, purchase-order card, inventory dashboard and My plan, each picked by the model from intent |
| Safe against attack | `SECURITY.md`: scopes, audience checks, manager-only tools, typed confirmations for approve, cancel and clear, and injection tests on supplier terms and stock notes |
| Proven and observable | 183 tests in 16 files, 25 eval prompts with a manual pass sheet, structured logs and spans |
| Production | Staging and production Workers, Neon branches, D1, KV and Hyperdrive each; CI in `.github/workflows/step-21.yml` with an approval before production; `RELEASE.md` |
| A price | Below, and `DISTRIBUTION.md` |

## The extras, and why each one earns its place

| Extra | The need | Why something simpler isn't enough | What it costs |
| --- | --- | --- | --- |
| **Purchase-order approval (Workflows)** | Staff raise orders, but only a manager may spend the money. Then the order is sent, the delivery is awaited, and someone is reminded if it is late | One tool call can't wait days for a manager or a supplier. A status column plus a cron job would need its own scheduler, retries and "who acted" checks. A Workflow gives `waitForEvent` with a timeout, `sleep` for reminders, per-step retries, and a run the dashboard can show. Each step re-checks the approver's role, the requester's membership and the plan, so a demoted manager or a cancelled plan stops the order | One Workflow run per purchase order (mostly sleeping). 10 units a call, and only on Pro and Team |
| **Purchase-order draft (Durable Objects)** | A manager builds an order over a conversation ("add 50 bags of rice… and the oil… send it to Sindh Rice Traders") | A draft in Postgres would be half-finished business data under RLS that other screens must ignore. KV is eventually consistent, so two quick "add" calls could lose one. One object per user (`org:<orgId>:user:<userId>`) runs calls one at a time. Submitting uses the draft id as the request key, so a retry never makes two orders | One small object per active user. The same object also enforces the 20-writes-a-minute limit |
| **Self-serve plans and billing (Stripe test mode)** | Stockroom sells to many small shops that will sign up themselves, not to one client on an invoice | A flag set by hand doesn't scale and can't stop a shop using paid features. The meter checks every call before it runs. `CompanyUsage` counts units per company, one call at a time. A plan changes only through a signed Stripe webhook, never by the model | Stripe fees on real payments later; nothing in test mode |
| *Fast, slightly stale data (KV)* | Company settings (currency, reminder days) are read on almost every call | Reading them from Postgres every time adds a query to each call. Keyed with the tenant helper and invalidated on change | Free-tier KV reads |

**Fallbacks where a client lacks a feature:**
- **Elicitation.** Approving, cancelling and clearing return a sealed `confirmation_token` for a second call when the client can't show a form.
- **URL-mode elicitation.** `upgrade_plan` returns a plain Checkout link.
- **Widgets.** Every widget tool also returns a short text summary and structured content, so a client without MCP Apps still gets the answer.

**Extras left out:**
- Resources and prompts: the catalogue is already a tool with filters, and skills replace prompts.
- Company SSO: no customer has asked for it yet.
- Enterprise tier: small shops don't need a dedicated database. The router from step 7 is kept, so a company can't be sent to a missing one.
- Search by meaning: the product doesn't answer questions from documents.
- Skills: the reorder review is a widget plus the dashboard. A per-company playbook is the next thing to add.
- Queues (CSV import): new customers start with a dozen to a few hundred products, which they can add by hand or have seeded.
- Tasks: no report runs long enough to need one.
- Events: no client shows them yet, and a reminder is recorded on the order.
- Directory listing: the pack is in `DISTRIBUTION.md`, but it is not submitted (it still needs a support contact and a legal review).

## Evaluation results

The tool-choice prompts are in `evals/prompts.json` (25) and the sheet is in `evals/manual-pass.md`. No Claude API is used (zero-cost path), so the pass is done by hand in each client. Fill this table from the sheet:

| Client | First pass | After description fixes | Widgets shown |
| --- | --- | --- | --- |
| Claude | __/25 | __/25 | __/10 |
| ChatGPT | __/25 | __/25 | __/10 |

Automated checks that did run:
- `npm test`: 183 tests pass (16 files), including the cross-tenant suite and 9 Workflow tests driven with `introspectWorkflow`.
- `npm run typecheck` and `scripts/check-architecture.sh` are clean.
- `node scripts/smoke.ts` passes on both staging and production. It checks discovery, the 401 challenge, the 27 tools, cross-tenant isolation on the deployed database and KV cache, a read-only token refused on a write, the dashboard and all five widgets, the Free-plan refusal, and a Stripe test Checkout link.

## Setup (how this deployment was made)

1. **Neon:** a new project `stockroom-inventory`, with branch `main` (production) and branch `staging`. Owner strings go in the git-ignored `.env.owner`. Then `node scripts/migrate.ts --target=prod` and `--target=staging` (migrations 0001 to 0004).
2. **Connector:** `node scripts/connector.ts --target=prod` and `--target=staging` set the `stockroom_app` password and create Hyperdrive `learn-mcp-step-21` and `learn-mcp-step-21-staging`, with caching off.
3. **Cloudflare:**
   - D1 `learn-mcp-step-21-auth` and `-staging-auth`, migrated with `npm run auth:migrate:production` and `:staging`.
   - KV `learn-mcp-step-21-tenant-cache` and `-staging-tenant-cache`.
   - The ids go in `wrangler.jsonc` (`env.production` and `env.staging`).
4. **Deploy:** `npm run deploy:staging` and `npm run deploy:production`.
5. **Secrets per environment:** `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` (new random values), plus `STRIPE_SECRET_KEY` (test key).
6. **Stripe:** `node scripts/stripe-setup.ts --url=<worker url> [--env=staging] --store-secret`. This creates the `inventory_pro_monthly` and `inventory_team_monthly` prices and a webhook per environment, and pipes each signing secret into Wrangler.
7. **Smoke test:** `node scripts/smoke.ts --env=staging` and `--env=production`.
8. **Your own demo data:** sign in once through Claude or ChatGPT, then find your company id in D1:
   ```
   npx wrangler d1 execute learn-mcp-step-21-auth --env production --remote --command "select id, name from organization"
   ```
   Then run `node scripts/seed-my-company.ts <id> --target=prod`. That gives you 5 suppliers, 16 products with stock history, and 2 purchase orders. Purchasing needs Pro or Team: upgrade with Stripe's test card, or set a `company_plan` row by hand for the demo.

To free Hyperdrive and D1 slots on the free plan, step 17 was retired. Its D1 was exported to `retired-backups/`, its queue consumers were detached, and its Worker, D1 and Hyperdrive configs were deleted. Its Neon branch was kept.

## Demo script (about three minutes)

1. "Give me today's stockroom summary." The **dashboard** shows KPIs, low-stock items, open orders and a trend.
2. "What's running low?" The **stock table**, filtered to low stock.
3. "We just sold 6 cartons of biscuits." A movement is recorded, and the stock goes down.
4. "Let's reorder everything that's low from Punjab Oil Mills." The **reorder form** is prefilled with the suggested quantities. Submit it, and the **PO card** shows "pending approval".
5. As staff: "Approve PO-0003." The server refuses: managers only.
6. As the manager: "Approve PO-0003." The confirmation asks for the PO number. Afterwards the card shows "sent" with an expected date.
7. "The delivery for PO-0003 came in." The card shows "received", and the stock table shows the new levels.
8. "How much of our allowance have we used?" The **My plan** widget.
9. Show a second company signed in: it sees none of the first company's suppliers or orders.

## Price

| | Free | Pro | Team |
| --- | --- | --- | --- |
| Price | $0 | $29 / month | $79 / month |
| Units | 300 | 4,000 | 20,000 |
| Purchasing (approval Workflow) | — | ✓ | ✓ |

**The costs behind it** (assumptions to check against current pricing and real usage, not measurements):
- Cloudflare Workers Paid is $5 a month for the whole account. It includes 10 million requests, Durable Objects and Workflows within its allowances, so a single shop's month (a few thousand calls) is a fraction of a cent.
- Neon is billed for compute time and storage. A small shop's data is a few MB, and the compute scales to zero between bursts, so the database cost per company is small. It is shared across companies on one project.
- Stripe takes its standard card fee from each paid month.

At Pro's $29, the infrastructure per company is well under 10% of the price, which leaves room for support time, the real cost of a small-business product. Full reasoning is in `DISTRIBUTION.md`. The client-facing price is in `CLIENT.md`.

## Sell the work

After reading [Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/) and the three pages after it ([How AI-native firms change whole industries](https://agentfactory.panaversity.org/from-skills-to-income/how-ai-native-firms-change-industries/), [Starting an AI-native services firm](https://agentfactory.panaversity.org/from-skills-to-income/starting-an-ai-native-services-firm/) and [The numbers and the risks](https://agentfactory.panaversity.org/from-skills-to-income/the-numbers-and-the-risks/)), I would not sell Stockroom Inventory as a $29 subscription first. I would sell the work it does: a **managed reorder service** for small grocery and FMCG distributors, the kind of business I built it for. Every week I keep each shop's stock levels right from its sales and deliveries, flag what is low, draft the purchase orders and chase late deliveries. The owner only approves each order. That approval is the sign-off the book says becomes the product, and the server already enforces it, because only a manager can approve a purchase order. The work fits the book's checks for a first service: it repeats every week, the records are digital, and the result is easy to check ("did a top seller run out?"). It needs no licence. I would price it per shop, not per hour, because charging by the hour punishes me as the tools make me faster. I would start with a one-month pilot at a fixed price and an agreed measure: no top-20 item runs out, and every item that drops below its reorder point has a drafted order within one working day. After that it is **$150 per shop per month**, the Team plan included. My assumptions, not measurements: about $10 a shop for hosting, Stripe fees and AI use, and about 3 hours of my review time a month. That gives about $140 contribution per shop. If my own fixed costs are about $1,500 a month, I break even at about 11 shops ($1,500 / $140), and one person could review about 40 shops before needing a second reviewer. The risks I would plan for are the ones the book lists: an error reaching the client, so the owner approves every order; one shop's data reaching another, so row-level security is tested in CI; and prices falling, so I sell results rather than hours. My first client would be a distributor like the one in my demo data, in Lahore or Karachi, where I can meet the owner and show the app live.

## Videos

- Project defence (up to ten minutes): *link*
- Demo video (up to three minutes): *link*

## Screenshots

`claude.png` and `chatgpt.png`: at least three different screens, chosen from intent, in each client.

Taken on 10 Dec 2026 in claude.ai, on production (`learn-mcp-step-21.awaismudasir10.workers.dev`). Each prompt was in a new chat, and Claude picked the screen from what I asked:

- `claude.png`: "give me an overview of how our inventory is doing" opened the **inventory dashboard** (`show_inventory_dashboard`): stock value 618,800, 7 low, 1 out of stock, 1 open purchase order, and a reorder-first list.
- `claude-stock-table.png`: "list the products that are running low" opened the **stock table** (`list_products`), filtered to Low: 8 products at or below their reorder point.
- `claude-my-plan.png`: "which plan are we on and how much have we used" opened the **my plan** card (`get_my_plan`): Free plan, 5 of 300 units used this month, and the Pro and Team plans.
- `claude-plan-limit.png`: "open the reorder form for Basmati Rice 5kg" was refused, because the Free plan does not include purchase orders. Nothing was created, and Claude did not start an upgrade without asking.
- `chatgpt.png`: still to take.

## Practice

*(My answers to the ten practice questions, before opening the answers.)*

## Reflection

- **What I learned:** I built a new product, Stockroom Inventory, by putting together what I learned in all the earlier steps, and I had to explain why I chose each extra.
- **What was hard, and how I got past it:** The free plan allows only 10 D1 databases and 10 Hyperdrive configs per account, and after 20 steps my accounts were full. I deleted what I no longer needed and moved some steps to new free accounts.
- **What I will learn next on my own:** I want to build a server for a real client, talk to them first, and run the evals with real users.
