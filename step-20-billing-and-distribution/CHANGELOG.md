# Changelog

All notable changes to the Stockroom sales server. Versions follow semver. Tool name, description, argument and result changes are always listed, because the model reads them.

## 1.2.0 (2026-12-02): plans and billing (step 20)

- Plans Free (300 tool calls a month), Pro (5,000, $19) and Team (25,000, $49). Background imports and reports need Pro or Team.
- Every tool call is checked against the company's plan and monthly usage (`CompanyMeter` Durable Object). Reports cost 25 calls per month covered, bulk imports 10, and other tools 1.
- New tools:
  - `get_my_plan`, with the `ui://stockroom/plan-usage-v1.html` widget.
  - `upgrade_plan` (admins only): Stripe Checkout through a URL-mode elicitation or a link.
- A call that uses 5% or more of the monthly limit asks for confirmation first (form elicitation, or a `confirmation_token` fallback).
- New routes `/billing/checkout`, `/billing/webhook`, `/billing/success` and `/billing/cancel`.

## 1.1.0 (2026-12-02): intent-driven dashboard (step 19)

- New tool `show_sales_dashboard` (views `overview`, `customers`, `products`, `month_close`) with the `ui://stockroom/sales-dashboard-v2.html` widget.
- The widget is a "command deck": each view has its own layout (hero trend, KPI ticker, category treemap, podiums, at-risk timeline, target gauge).

## 1.0.0 (2026-12-01): first production release (step 18)

- Separate staging (`learn-mcp-step-18-staging`) and production (`learn-mcp-step-18`) environments, each with its own auth D1, KV, queues, Workflow and Neon branch.
- CI/CD (`.github/workflows/step-18-deploy.yml`): tests on every push, staging deploy and evals on main, and production after manual approval.
- `npm run evals` takes `--url` and `--min-pass-rate`.

## Before 1.0.0 (steps 1 to 17)

- Step 17: structured tool-call logs, spans, Workers Logs and traces; 30-prompt eval set.
- Step 16: confirmations for `clear_draft`, `remove_member` and `add_policy_document` (new `confirmation_token` argument); `create_order` takes an optional `note`; admin role policy; audit log; 512 KB body limit.
- Step 15: `order.created` and `sales.threshold_reached` events; `list_recent_events` tool.
- Step 14: `generate_sales_report` as an MCP task.
- Steps 1 to 13: the tools, widgets, skills, Durable Objects, Queues and Workflow described in each step.
