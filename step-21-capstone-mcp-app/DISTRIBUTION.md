# DISTRIBUTION.md: plans, billing and directory listings

How Stockroom Inventory is sold and listed. The server's side is built and tested. The listing itself is **not submitted**, and what is still open is listed at the end.

## 1. Plans

| Plan | Price | Units a month | Includes |
| --- | --- | --- | --- |
| Free | $0 | 300 | Stock levels, movements, suppliers, the catalogue, reorder rules, the dashboard, team management |
| Pro | $29.00 a month | 4,000 | Everything in Free, plus **purchasing**: the reorder form, purchase orders with manager approval, delivery tracking and reminders |
| Team | $79.00 a month | 20,000 | The same as Pro, with five times the units, for a company with several daily users |

- **A unit** is the server's measure of work. Almost every call is 1 unit. Raising a purchase order (`create_purchase_order`, `submit_po_draft`) is 10, because it starts an approval Workflow that can wait for weeks (`src/billing/plans.ts`). `get_my_plan` and `upgrade_plan` are never counted.
- **Plans live in Neon** (`billing_plan`, `db/migrations/0004_billing.sql`), so a price change is data, not a deploy. A company with no `company_plan` row is on Free.
- **Why these numbers.** The free tier is what lets a shop owner find out whether the stock picture is right before paying. 300 units covers a month of daily checks and sales entries for one person. Purchasing is the paid line, for two reasons: it is where the product saves money (no more running out of fast sellers, no orders nobody approved), and it is the part that costs us more (a Workflow per order, with sleeps and reminders). Pro at $29 sits below what a distributor pays for one hour of a bookkeeper's time each month. Team is priced for a company with three to five daily users. These are a starting point to check against real usage in the Cloudflare and Neon dashboards (OBSERVABILITY.md), not measured costs.

## 2. How a charge is enforced (by the server, never the model)

1. **Every call is checked** by the meter (`src/billing/meter.ts`), installed before any tool is registered. It checks the plan's features, then the company's monthly units in its `CompanyUsage` Durable Object (`org:<orgId>:company`). The object handles calls one at a time, so 20 calls at once can't pass the limit (tested).
2. **At the limit**, the call is refused with a clear message: the units used, the reset date, and, for managers, how to upgrade. Nothing runs.
3. **Upgrades happen on Stripe's page.** `upgrade_plan` (managers only) creates a Checkout session on the server for the caller's company, records it in Neon, and returns a URL-mode elicitation to Stripe Checkout, or a plain link for clients without elicitation. No card detail passes through the chat, a widget or this server.
4. **The plan changes only when Stripe says so**, through the signed webhook (`POST /billing/webhook`). The signature is checked over the raw body, in test mode only. The company comes from our own record of the session, never from metadata. Each event is applied once, and an older event never overrides a newer one.
5. **A cancelled plan stops paid work.** A purchase order waiting for approval re-checks the plan at run time, and is not sent if the plan no longer includes purchasing.

Billing tests (`test/billing.test.ts`) cover these cases:
- A non-manager's upgrade is refused.
- A session recorded for company A can't change B, even when its metadata names B.
- A duplicate event is applied once, and an older event is ignored.
- 20 concurrent calls take exactly what is left.
- After a cancellation, a waiting order is not sent.
- One company's usage never counts against another's.

## 3. Claude: Connectors Directory checklist

From [Claude's submission guide](https://claude.com/docs/connectors/building/submission) and its [review criteria](https://claude.com/docs/connectors/building/review-criteria).

| Requirement | Status | Where |
| --- | --- | --- |
| Remote server over Streamable HTTP | ✅ | `/mcp` on Cloudflare Workers |
| OAuth (no static tokens), with Client ID Metadata Documents | ✅ | Better Auth OAuth provider and CIMD |
| Every tool has a title, a clear description and correct annotations | ✅ | `test/tool-contract.test.ts` checks all 27; `upgrade_plan` is `openWorldHint: true` (it calls Stripe) |
| Tool names at most 64 characters, snake case | ✅ | All tools |
| Destructive and spending actions confirm first | ✅ | Approving and cancelling a purchase order, clearing the draft, removing a member |
| Widgets: transparent background, host theme variables, light and dark | ✅ | `widgets/shared/styles.css` |
| Widgets: no nested scrolling, height kept small | ⚠️ check by hand | The stock table shows 25 rows a page; check it in Claude against the 500 px guideline |
| No checkout or payment form in a widget | ✅ | The My plan widget has no link or form |
| Privacy policy URL | ✅ (draft) | `https://learn-mcp-step-21.awaismudasir10.workers.dev/privacy` |
| Terms of service URL | ✅ (draft) | `/terms` on the same server |
| Test account for reviewers, with sample data | 📝 planned | Section 6 |
| 3 to 5 screenshots, at least 1000 px wide | 📝 to take | Section 7 |
| Support contact | ❌ missing | A real support email is needed before submitting |

## 4. ChatGPT: plugin directory

From [OpenAI's submission guide](https://developers.openai.com/plugins/deploy/submission) and the [plugin guidelines on commerce and monetization](https://developers.openai.com/plugins/plugin-guidelines#commerce-and-monetization).

- **A listed ChatGPT plugin may not sell or link to a subscription.** So the ChatGPT listing runs with `BILLING_UPSELL=off`. The limits still apply, but `upgrade_plan` is not registered, limit messages carry no upgrade link, and the My plan widget shows usage without the plan table. Companies upgrade on Stockroom's own website.
- **How to run it:** a separate Worker with the same code, database and sign-in, and `"BILLING_UPSELL": "off"` in its `vars`. It is not deployed here, to stay inside the free plan's limits.

## 5. Public listing or a custom connector?

| | Public directory listing | Custom connector |
| --- | --- | --- |
| Who it's for | Many small shops finding Stockroom themselves | One client, or a pilot |
| Review | Anthropic or OpenAI review it first | None |
| Billing | Self-serve Stripe plans (Claude); no in-chat upsell (ChatGPT) | An invoice or contract; `DEFAULT_PLAN` can be set per deployment |
| When | Once support and legal pages are ready | Now, for the first customers |

**Recommendation:** start the first distributors on a custom connector, and submit to both directories once the support contact, the final legal pages and the screenshots are ready.

## 6. Test account for reviewers

- A company, **Stockroom Review**, seeded with the demo data (`node scripts/seed-my-company.ts <its organization id> --target=prod`), on the **Team** plan (a `company_plan` row set by hand, with no Stripe subscription), so reviewers never hit a limit.
- Two users: a **manager** (approves orders, can try `upgrade_plan` in Stripe test mode) and a **staff** member (to see the manager-only refusals).
- Credentials go only into the submission form, never into this repository. Delete the company after review.

## 7. Screenshots to take (both clients)

1. The inventory dashboard, from "Give me today's stockroom summary".
2. The stock table, filtered to low stock.
3. The reorder form, filled in.
4. A purchase-order card, approved and sent, with its expected date.
5. The My plan widget.

## 8. What's still missing before submitting

- A real support email and a named data controller on the privacy page (Stockroom is fictional).
- A legal review of the privacy policy and terms, which are drafts.
- The screenshots in section 7, and the reviewer company in section 6.
- A Stripe account in live mode. This project runs in test mode only, and the server refuses live keys on purpose.
- The widget-height check in Claude (section 3).
