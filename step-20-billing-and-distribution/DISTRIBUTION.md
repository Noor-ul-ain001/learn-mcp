# Distribution: Listing Stockroom in Claude's and ChatGPT's Directories

This page holds the directory checklist and the submission materials. Nothing has been submitted; this step only gets the server ready.

## 1. Public listing or custom connector?

| Option | When | Stockroom |
|---|---|---|
| **Public listing** (Claude Connectors Directory, ChatGPT plugin directory) | Many companies sign up on their own, and the listing's review badge helps them trust the server | ✅ Stockroom sells to many small distributors, so it goes for a listing |
| **Custom connector** (share the `/mcp` URL) | A single client, a private deployment, or still in beta | Used until the listing is approved, and for enterprise-tier clients with their own database |

## 2. Review checklist (Claude Connectors Directory)

Based on Claude's [submission guide](https://claude.com/docs/connectors/building/submission), the [review criteria](https://claude.com/docs/connectors/building/review-criteria) and the `build-mcp-app` skill's directory checklist.

| Area | Requirement | Status |
|---|---|---|
| Auth | OAuth 2.1 with CIMD (and DCR for older clients); no static tokens | ✅ Better Auth, `/.well-known/oauth-protected-resource`, CIMD plugin |
| Transport | Streamable HTTP at `/mcp`, HTTPS | ✅ `https://learn-mcp-step-20.<account>.workers.dev/mcp` |
| Tool names | ≤ 64 characters, snake_case | ✅ All tools (the longest is `update_company_playbook`) |
| Tool annotations | `title`, plus `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint` | ✅ Set on every tool. `upgrade_plan` is `openWorldHint: true` because it reaches Stripe |
| Destructive actions | Confirm first | ✅ Elicitation plus a two-call fallback (`clear_draft`, `remove_member`, `add_policy_document`, costly reports) |
| Payments | Never collected in chat or in a widget | ✅ Stripe Checkout in the browser (URL-mode elicitation or a link), and the plan changes only through the signed webhook |
| Widget theming | Transparent background, host CSS variables, light and dark | ✅ `useHostStyles`, `light-dark()` fallbacks |
| Widget layout | Inline height ≤ 500 px, no nested scroll, 44 pt touch targets | ✅ The dashboard opens compact (about 420 px: hero, KPIs, and the gauge for month close), with the rest behind **Show more details**. Every button is at least 44 px tall (`shared/styles.css`) |
| `color-scheme` meta | `<meta name="color-scheme" content="light dark">` in each widget | ✅ In every `widgets/*/index.html` |
| External links | `app.openLink`, and the origin listed under *Allowed link URIs* | ✅ The plan widget uses `openLink`. Allow `https://learn-mcp-step-20.<account>.workers.dev` (the checkout link redirects to `checkout.stripe.com`) |
| Rate limits and abuse | Limits per user and per company | ✅ 20 writes per minute per user (Durable Object), monthly plan limits per company |
| Privacy policy and terms | Public URLs | ✅ `/privacy` and `/terms` on the Worker (`src/legal.ts`). The support email is still a placeholder |
| Test account | A reviewer can sign in and see data | ⚠️ Plan in section 4. **Create it** before submitting |
| Screenshots | 3 to 5 PNGs, ≥ 1000 px wide, the app response only (no prompt text) | ⚠️ List in section 6. **Take them** after the deploy |
| Support contact | An email or URL | ⚠️ Needs a real Stockroom support address |

## 3. ChatGPT plugin directory

Following OpenAI's [plugin submission guide](https://developers.openai.com/plugins/deploy/submission):

- [x] It runs on the same MCP server and widgets (standard MCP Apps APIs only, no `window.openai`).
- [x] OAuth works from ChatGPT (it is tested as a custom MCP server in ChatGPT Plugins).
- [x] Tool descriptions say exactly when to use each tool, and read-only tools are annotated.
- [ ] Organization verification in the OpenAI platform (done by Stockroom's account owner).
- [ ] App name, short and long description, icon (512×512 PNG), category ("Business" or "Productivity").
- [ ] Privacy policy and terms URLs (shared with Claude, section 5).
- [ ] Test credentials and sample prompts for the reviewer (section 4).
- [ ] Screenshots (section 6).

## 4. Test account plan for reviewers

- A separate company, **"Stockroom Review Co."**, on the **Team** plan, so every tool works and the limits never get in the way. It is set directly in `company_billing` by the owner, with no Stripe charge.
- Seeded with `npm run seed`: about 12 months of orders, 3 categories, 15 products and 10 customers, plus one policy document and a company playbook.
- Two users:
  - `reviewer-admin@<stockroom-domain>` (admin): can try `upgrade_plan`, `remove_member` (on a dummy member) and approvals.
  - `reviewer-member@<stockroom-domain>` (member): shows the role policy refusing admin tools.
- Passwords are generated, given only in the submission form, and rotated after review. They are never committed.
- The Stripe test mode stays on for the review, so an upgrade can be tried with card 4242 4242 4242 4242 without a real charge.
- Sample prompts for the reviewer:
  1. "How are sales this year?" (dashboard, overview)
  2. "Which customers have stopped ordering?" (dashboard, customers)
  3. "Show me orders from last month" (orders table)
  4. "What's my plan and how much have we used?" (plan widget)
  5. "Draft an order for Karachi Foods: 10 cooking oil" (draft and submit)
  6. "Build the 2025 sales report" (task, cost confirmation, approval)

## 5. Privacy policy and terms (drafts)

### Privacy policy (draft)

Stockroom ("we") runs the Stockroom sales assistant, an MCP server that AI assistants such as Claude and ChatGPT connect to.

- **What we store:**
  - Your account (name, email, hashed password).
  - Your company's membership and role.
  - Your company's business records (customers, products, orders, policy documents).
  - Usage counts per company per month.
  - An audit log of which tool was called, by whom, when, and the outcome. It never stores tool arguments.
- **What we don't store:** chat transcripts, and card or bank details. Payment is handled by Stripe, which sends us only a customer ID, a subscription ID and the plan.
- **Isolation:** every company's data is kept apart by row-level security in the database and by per-company names in our caches and counters. One company never sees another's data.
- **Processors:**
  - Cloudflare (hosting, Workers AI for search embeddings)
  - Neon (database)
  - Stripe (payments)
  - The AI assistant you connect (it receives the tool results you ask for)
- **Retention:** business data is kept while your company's subscription is active, and deleted within 30 days of a written request or account closure. Audit logs are kept for 12 months.
- **Your rights:** you can ask for a copy of your data, or for its deletion, at the support address.
- **Contact:** `privacy@<stockroom-domain>`.

### Terms of service (draft)

- The Free plan includes 300 tool calls a month, without background imports or reports. Pro ($19 a month) includes 5,000 calls and Team ($49 a month) includes 25,000, both with background imports and reports.
- Usage resets on the 1st of each month (Pakistan time). Calls over the limit are refused, never billed as overage.
- Subscriptions renew monthly through Stripe. If you cancel, the company returns to the Free plan at the end of the paid period, and queued background work stops.
- You are responsible for the data you import and for the actions you approve in the AI assistant. Destructive actions always ask you to confirm.
- The service is provided "as is", with reasonable efforts at availability. Fair use: no automated scraping or load testing without permission.

## 6. Screenshots to take (after the deploy)

Take these at 1000 px wide or more, cropped to the app's response only:

1. `shot-1-dashboard-overview.png`: the command-deck dashboard, overview (Claude)
2. `shot-2-dashboard-customers.png`: the "drifting away" view (ChatGPT)
3. `shot-3-orders-table.png`: the orders table with filters
4. `shot-4-plan.png`: `get_my_plan` after a test-mode upgrade to Pro
5. `shot-5-limit.png`: a limit reached, with the upgrade path

## 7. Still missing before a real submission

1. Real support and privacy email addresses on a Stockroom domain (`/privacy` uses a placeholder).
2. The reviewer company and its two accounts.
3. Screenshots (section 6).
4. An app icon (512×512) and the listing copy.
5. Stripe in **live** mode with production keys on the production account, never on this machine. The bootcamp deliberately stops at test mode.
