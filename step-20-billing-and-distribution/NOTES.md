# Step 20 notes: billing and distribution

**Live MCP URL:** https://learn-mcp-step-20.awaismudasir10.workers.dev/mcp

## What changed

- **Plans in Neon** (`db/migrations/0018_billing.sql`): `billing_plan` (Free 300 units, Pro $19 with 3,000, Team $49 with 15,000; reports and imports are paid features), `company_plan`, `checkout_session`, `stripe_event`, all under forced row-level security, plus `billing_lookup` and `billing_company_for()`, the webhook's one narrow lookup (Stripe id in, company id out). Sizing and reasons are in `DISTRIBUTION.md`.
- **The plan check on every call** (`src/billing/meter.ts`), a wrapper installed before any tool, like the guard and the write limit: paid feature, then a cost confirmation for a call using 5% or more of the month (form-mode elicitation through the step 16 sealed `requestState`, or the two-call fallback), then the company's units in a new **`CompanyUsage` Durable Object** named `org:<orgId>:company`. One object per company handles calls one at a time, so concurrent calls can't pass the limit. At the limit the call is refused with the reset date and (for admins) the upgrade path.
- **`get_my_plan`** and the **My plan widget**: plan, usage, reset date and the plan table. No checkout, link or form in the widget. Never counted.
- **`upgrade_plan`** (admins only): creates a Stripe Checkout session on the server, records it against the caller's company, then returns a **URL-mode elicitation** to Stripe's page (or a plain link). The plan doesn't change here.
- **Stripe webhook** `POST /billing/webhook` (`src/billing/webhook.ts`): verifies the signature over the raw body (5-minute tolerance), refuses live-mode events, finds the company from our record of the session (never metadata), checks the company's database, then applies the event once (event id stored) and never over a newer one. It then updates the usage object.
- **Run-time plan checks:** the import consumer and the report Workflow (at start and before publishing) stop if the plan no longer includes the feature.
- **Stripe over plain `fetch`** (`src/billing/stripe.ts`), test mode enforced in code: `sk_live_` keys, live events and `cs_live_` sessions are refused.
- Public pages: `/billing/plans` (read from Neon), `/billing/done`, `/privacy`, `/terms`.
- `scripts/stripe-setup.ts`: creates the Pro and Team prices by lookup key and the webhook endpoint; `--store-secret` pipes the signing secret straight into `wrangler secret put`.
- `ARCHITECTURE.md`: R13 now includes the meter; new R14 (Stripe secrets read only in `src/billing/stripe.ts`, checked by the script) and R15 (the plan changes only in the webhook).
- **`DISTRIBUTION.md`**: plans and costs, the Claude directory checklist, the ChatGPT listing setting (`BILLING_UPSELL=off`: limits stay, upgrade tool and links go), public listing or custom connector, the reviewer test account, the screenshots, and what's missing before submitting.

## Tests

Full suite: **287 tests in 27 files pass**; typecheck and `scripts/check-architecture.sh` are clean. CI: `.github/workflows/step-20.yml`.

`test/billing.test.ts` (16 tests): a non-admin upgrade is refused without calling Stripe; a session recorded for A applied with metadata naming B changes only A; a dedicated company's session is found in its own database; the same event twice changes the plan once; an older event after a newer one is stale; 20 concurrent calls with 5 units left: exactly 5 run; one company's usage never counts against another's; cancellation stops a queued import and a report waiting for approval; bad or old signatures and live events are refused; URL-mode checkout and its retry; the cost confirmation; the public pages have no script or form. The data-matrix suite now covers the three new company tables, and pins `billing_lookup` and `billing_company_for()` as the one deliberate exception (insert-only for the connector, no listing, fixed `search_path`). Stripe is never called in the tests: fetch to `api.stripe.com` is stubbed. While making the full suite pass, `upgrade_plan` was added to `WRITE_TOOLS` (a read-only token can't start a checkout), and step 16's tampered-`requestState` test now changes a character the MAC depends on (changing the last base64url character sometimes left the MAC unchanged, so the test failed about 1 run in 16).

## Free setup

Stripe runs in **test mode** (free, no real card). No Claude API is used. The ChatGPT-listing Worker is described in `DISTRIBUTION.md` but not deployed, to stay inside the free plan's Hyperdrive and cron limits.

## Setup

- Worker `learn-mcp-step-20` (version d4d81c58), cron `*/10 * * * *` for the events sweeper. Secrets: BETTER_AUTH_SECRET, CONFIRM_STATE_KEY, STRIPE_SECRET_KEY (test mode), STRIPE_WEBHOOK_SECRET.
- D1 `learn-mcp-step-20-auth`, KV `learn-mcp-step-20-tenant-cache`, queues `learn-mcp-step-20-{order-imports,events}` and their DLQs, Hyperdrive `learn-mcp-step-20` and `learn-mcp-step-20-tenant-enterprise` (caching off).
- Neon branch `step-20` (`br-icy-haze-bdxh4sf8`) from `step-19` in project `learn-mcp-step14`; migrations to 0018 on both databases.
- Stripe test mode: prices `stockroom_pro_monthly` ($19) and `stockroom_team_monthly` ($49) by lookup key; webhook endpoint `/billing/webhook` for the three events.
- Step 16 retired to free two Hyperdrive slots (its D1 exported to `retired-backups/`); the stale `learn-mcp-step-20` Worker from an earlier attempt was deleted because it held an old Durable Object class.

## Live checks

`node scripts/smoke.ts --env=production` passes 12 of 12: the step 18/19 checks plus three for billing (a new company is on Free; `start_sales_report` is refused on Free, naming the plans; `upgrade_plan` returns a real Stripe test Checkout link). `/billing/plans`, `/privacy` and `/terms` answer 200; an unsigned webhook answers 400.

## Still to do (by hand, in the clients)

- In Claude and ChatGPT: ask for your plan, upgrade to Pro (Stripe test card 4242 4242 4242 4242, any future date, any CVC), then ask again and see Pro; reach a limit (for example on a fresh Free company) and see the refusal. Save `claude.png` and `chatgpt.png`.
- If the plan doesn't change after paying, check the webhook's deliveries in the Stripe Dashboard (Developers > Webhooks): a 400 there means the signing secret doesn't match this endpoint; reveal it there and run `wrangler secret put STRIPE_WEBHOOK_SECRET --env production`.

## Practice

Practice: (write your answers here before opening them)

## Reflection

- What I learned: A server can be a product: plans, usage limits per company, and payment through Stripe. Anything that costs money asks the user first.
- What was hard and how I got past it: I had to keep everything free, so I used only Stripe test mode and placeholder keys, never real ones, and checked the files before every commit so no secret was saved.
- What I will learn next on my own: I want to learn how to list a server in a directory and how real customers sign up and pay.
