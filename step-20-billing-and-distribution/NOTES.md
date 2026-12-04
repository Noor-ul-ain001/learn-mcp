# Step 20 Notes: Billing and Distribution

**Live MCP URL:** https://learn-mcp-step-20.awaismudasir10.workers.dev/mcp

My directory materials are in [DISTRIBUTION.md](DISTRIBUTION.md), and the server's boundaries are in [ARCHITECTURE.md](ARCHITECTURE.md).

## My plans

| Plan | Price | Tool calls a month | Background imports and reports |
|---|---|---|---|
| Free | $0 | 300 | No |
| Pro | $19 | 5,000 | Yes |
| Team | $49 | 25,000 | Yes |

**Why I chose these numbers.** One tool call costs a few Neon queries plus a Worker request, so at Free's 300 calls a company costs well under a cent of Cloudflare and Neon usage. Reports (25 calls a month covered) and imports (10) run Queues and Workflows, so they cost more and are only for paid plans. A year long report uses 300 calls, which is 6% of Pro, so the server asks for confirmation first. On Team that is 1.2%, so it does not ask.

## How the check works

**On every call,** `billingGate` (in `src/billing.ts`) runs on `/mcp` after the role policy and before the SDK. The plan and this month's usage live in a `CompanyMeter` Durable Object named `org:<orgId>`. The meter checks and counts in one step, so 20 calls arriving together cannot slip past the limit. Neon (`company_billing`) is the source of truth, and the meter keeps a copy that is refreshed after every webhook and by `get_my_plan`.

**When the limit is reached,** the call is refused with a clear message giving the usage, the limit and the reset date. Admins also get the upgrade path, either `upgrade_plan` or a sealed checkout link that lasts 15 minutes, and members are told to ask an admin.

**To upgrade,** `upgrade_plan` (admins only) returns a URL mode elicitation that opens `/billing/checkout?t=…`, and clients without elicitation get the same link as text. The link checks again in D1 that the user is still an admin, creates the Stripe Checkout session on the server, records it in `checkout_sessions`, and then redirects to Stripe. Card details only ever go into Stripe's own page.

**The webhook** (`/billing/webhook`) verifies Stripe's signature with a 5 minute tolerance. It finds the company only from my own record (the session or subscription ID), through a narrow row level security policy (`stripe_ref_lookup`, migration 0018) that shows one row only when the transaction knows its exact Stripe ID. There is no `SECURITY DEFINER` (lesson 19.10), and it never trusts metadata. It applies each event once (`stripe_events`) and ignores events older than the last one applied (`last_event_at`).

**Background work.** Imports and reports check `backgroundStopReason()` in Neon before their consequential steps, so a cancellation stops queued work with a clear reason.

**Where billing data lives.** It is always in the shared database, because it is control plane data, under row level security per company.

## What my tests prove

`test/billing.test.ts` has 12 tests, and all of them pass. A free company is refused background work, and the message explains how to upgrade. When 20 calls arrive together at 290 of 300, exactly 10 are allowed and 10 are limited, and usage stays at 300. A year long report on Pro asks first with form elicitation, where a decline uses nothing, another company's state is refused, and accepting counts 300. A member who tries `upgrade_plan` gets 403. The URL elicitation opens checkout, and the plan does not change until the webhook arrives. The checkout link creates and records the session for the right company, a demoted admin's link gets 403 and a tampered link gets 400. A webhook with a bad signature gets 400. A session recorded for company A changes only A, even when the metadata names B. A duplicate event is applied once, and an older event cannot undo a cancellation. An unknown subscription gets 409 so that Stripe retries. Finally, an import queued on Team is refused at run time after the subscription is cancelled.

## What I set up on 2 December 2026

I set the `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` Worker secrets for Stripe test mode. `npm run stripe:setup` created the Pro and Team prices, and `npm run stripe:webhook` created the webhook endpoint for the 3 events. The billing migrations 0017 and 0018 are on both the dev and production Neon branches, and `/privacy` and `/terms` are live.

## My screenshots, and what is left

`claude.png` shows a Free company asking for a year end report and being refused, because background work needs Pro, and `get_my_plan` showing the usage and upgrade options. I still need to take `claude-upgraded.png`, showing `get_my_plan` on Pro after a test mode upgrade with the card 4242 4242 4242 4242, and `chatgpt.png` showing the same in ChatGPT.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
