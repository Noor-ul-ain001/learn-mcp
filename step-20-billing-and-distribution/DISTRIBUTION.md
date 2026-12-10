# DISTRIBUTION.md: plans, billing and directory listings (step 20)

How Stockroom is sold and listed. The server's side is built and tested; the listing itself is **not submitted** (the step asks for the materials, not a submission), and the open items are at the end.

## 1. Plans

| Plan | Price | Units a month | Includes |
| --- | --- | --- | --- |
| Free | $0 | 300 | Every sales tool, the dashboard, search by meaning, drafts, events |
| Pro | $19.00 a month | 3,000 | Everything in Free, plus year-end reports (Workflows) and bulk imports (Queues) |
| Team | $49.00 a month | 15,000 | The same as Pro, with five times the units |

- **A unit** is the server's measure of work: almost every tool call is 1 unit; a year-end report (`start_sales_report`, `generate_sales_report`) is 150 and a bulk import is 25 (`src/billing/plans.ts`). `get_my_plan` and `upgrade_plan` are never counted.
- **Plans live in Neon** (`billing_plan`, migration 0018), so a price change is a data change. Each company's plan is in `company_plan`; a company with no row is on Free.
- **Why these numbers.** On the paid Cloudflare Workers plan ($5 a month for 10 million requests) and Neon's Launch plan, the per-call cost is well under a cent, so Free's 300 units costs almost nothing to give away, and is enough for a manager to try every tool for a month. The expensive work is the Workflow reports and queue imports (CPU time, many queries, Workers AI for embeddings on import), so those are paid features. Pro's $19 covers about 20 years of reports a month with room to spare, and Team is priced for a company with several daily users. These are a starting point to check against real usage in the Cloudflare and Neon dashboards (OBSERVABILITY.md), not measured costs.

## 2. How a charge is enforced (the server, never the model)

1. **Every call is checked** by the meter (`src/billing/meter.ts`), installed before any tool is registered: plan feature, cost confirmation, then the company's monthly units in its `CompanyUsage` Durable Object (`org:<orgId>:company`). The object handles calls one at a time, so 20 calls at once can't pass the limit (tested).
2. **At the limit**, the call is refused with a clear message: the units used, the reset date, and (for admins) how to upgrade. Nothing runs.
3. **Big calls ask first.** A call that uses 5% or more of the month (a report on Pro) returns a form-mode elicitation stating the cost, sealed with the step 16 `requestState` helper, or the two-call `confirmation_token` fallback.
4. **Upgrades happen on Stripe's page.** `upgrade_plan` (admins only) creates a Checkout session on the server for the caller's company, records it in Neon, and returns a URL-mode elicitation to Stripe Checkout, or a plain link for clients without it. No card detail ever passes through the chat, a widget or this server.
5. **The plan changes only when Stripe says so**, through the signed webhook (`POST /billing/webhook`): signature checked over the raw body, test mode only, company found from our own record of the session (never metadata), each event once, never an older one over a newer one. Then the company's usage object gets the new plan at once.
6. **Cancellations stop paid work.** A queued import, or a report waiting for approval, re-checks the plan at run time and stops if the plan no longer includes it.

Billing tests (`test/billing.test.ts`): non-admin upgrade refused; a session recorded for company A can't change B even when its metadata names B; duplicate event applied once; older event ignored; 20 concurrent calls take exactly what is left; cancellation stops a queued import and a report waiting for approval; one company's usage never counts against another's.

## 3. Claude: Connectors Directory checklist

From [Claude's submission guide](https://claude.com/docs/connectors/building/submission), its [review criteria](https://claude.com/docs/connectors/building/review-criteria) and the vendored `build-mcp-app` directory checklist.

| Requirement | Status | Where |
| --- | --- | --- |
| Remote server over Streamable HTTP | ✅ | `/mcp` on Cloudflare Workers |
| OAuth (no static tokens), with Client ID Metadata Documents | ✅ | Better Auth OAuth provider + CIMD (steps 4 and 16) |
| Every tool has a title, a clear description and correct annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) | ✅ | `test/tool-contract.test.ts` checks every tool; `upgrade_plan` is `openWorldHint: true` (it calls Stripe) |
| Tool names at most 64 characters, snake case | ✅ | All tools |
| Destructive actions confirm first | ✅ | `remove_member`, `clear_draft` (step 16), cost confirmations (step 20) |
| Widgets: transparent background, host theme variables, light and dark | ✅ | `widgets/shared/styles.css` |
| Widgets: no nested scrolling, height kept small | ⚠️ check by hand | The dashboard with four blocks can be tall; check in Claude at the 500 px guideline |
| No checkout or payment form in a widget | ✅ | The My plan widget has no link or form (`widgets/my-plan.tsx`) |
| Privacy policy URL | ✅ (draft) | `https://learn-mcp-step-20.awaismudasir10.workers.dev/privacy` |
| Terms of service URL | ✅ (draft) | `/terms` on the same server |
| Test account for reviewers, with sample data | 📝 planned | Section 6 |
| 3 to 5 screenshots, at least 1000 px wide, the app's response only (no prompt in frame) | 📝 to take | Section 7 |
| Support contact | ❌ missing | A real support email is needed before submitting |
| Company and data-handling details (who processes data) | ✅ | The privacy page: Cloudflare, Neon, Stripe, the AI client |

## 4. ChatGPT: plugin directory

From [OpenAI's submission guide](https://developers.openai.com/plugins/deploy/submission) and the [plugin guidelines, commerce and monetization](https://developers.openai.com/plugins/plugin-guidelines#commerce-and-monetization). The same MCP server, connected as a plugin, with one setting changed:

- **A listed ChatGPT plugin may not sell, promote or link to a subscription.** So the ChatGPT listing runs with `BILLING_UPSELL=off`: the limits still apply exactly as before, but `upgrade_plan` is not registered, limit messages carry no upgrade link or plan names to buy, and the My plan widget shows usage without the plan table. Companies upgrade on Stockroom's own website, outside ChatGPT.
- **How to run it:** a separate Worker for the listing, with the same code, the same database and sign-in, and `"BILLING_UPSELL": "off"` in its `vars` (an `env.listing` block like `env.production`). Not deployed here, to stay inside the free plan's Hyperdrive and cron limits; `test/billing.test.ts` covers the default, and the flag is a single `if` in `src/tools/billing.ts` and `src/billing/meter.ts`.
- Everything else in section 3 applies the same way (OAuth, annotations, privacy policy, screenshots, test account).

## 5. Public listing or a custom connector?

| | Public directory listing | Custom connector (a URL the client adds) |
| --- | --- | --- |
| Who it's for | Many small companies finding Stockroom themselves | One client, or a pilot |
| Review | Anthropic or OpenAI review the server first | None |
| Billing | Self-serve Stripe plans (Claude); no in-chat upsell (ChatGPT) | Usually an invoice or contract; `DEFAULT_PLAN` can be set per deployment |
| When | Once the product is stable, with support and legal pages | Now, for the first customers |

**Recommendation:** start every new customer on a custom connector (this deployment's URL) while Stockroom is young, and submit to both directories once the support contact, the final legal pages and the screenshots are ready.

## 6. Test account for reviewers

- A dedicated company, **Stockroom Review**, seeded with the demo data (`npm run db:seed -- --target=prod` for its organization id), on the **Team** plan (a `company_plan` row set by hand, no Stripe subscription), so reviewers never hit a limit or a paid-feature refusal.
- Two users: an **admin** (sees every tool, can try `upgrade_plan`, which runs in Stripe test mode with card `4242 4242 4242 4242`) and a **member** (to see the admin-only refusals).
- Credentials go only into the submission form, never into this repository. Delete the company after review.

## 7. Screenshots to take (both clients)

Each 1000 px wide or more, cropped to the app's response, with no prompt text in frame and nothing private:

1. The sales dashboard (KPI cards and a monthly trend) from "How did we do last quarter?"
2. The sales chart, grouped by product.
3. The order form, filled in.
4. The My plan widget, after a test-mode upgrade (also this step's `claude.png` and `chatgpt.png` with the limit message, per the checklist).
5. The limit-reached message, in text (Claude only; the ChatGPT listing shows it without the upgrade link).

## 8. What's still missing before submitting

- A real support email and a named data controller on the privacy page (Stockroom is fictional).
- The privacy policy and terms are drafts and need a legal review.
- The screenshots in section 7, and the reviewer company in section 6.
- A production Stripe account in live mode. This bootcamp runs in test mode only, and the server refuses live keys on purpose. Going live needs a code change and a review.
- The widget-height check in Claude (section 3).
- A deployed ChatGPT-listing Worker with `BILLING_UPSELL=off` (section 4).
