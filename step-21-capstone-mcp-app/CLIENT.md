# CLIENT.md: SupplyLoop for Sunrise Solar & Cooling (a fictional client)

## 1. Discovery notes

**Client:** Sunrise Solar & Cooling, Lahore. They distribute solar panels, inverters, batteries and AC units.
- About 25 staff: 3 managers, 1 finance officer, 12 office and warehouse staff, and 9 technicians.
- They import from China (21-day lead time) and buy locally (2 to 5 days).

**How they work today:** WhatsApp groups and three Excel sheets (purchases, stock and installs).

**Pain points, in the client's words:**
1. "Purchase approvals get lost in WhatsApp. Finance finds out after the money is gone." Large purchases have gone over budget twice this quarter.
2. "Nobody knows where the container is until a customer calls."
3. "Two managers booked Bilal for two houses at 10am." Installs miss their 72-hour promise.
4. "Stock in Excel is never right."

**What they already use:** every manager has Claude, and some staff use ChatGPT. They don't want another app to log into.

**Constraints:**
- Their sister company, CoolBreeze AC in Karachi, will be a second tenant and must never see Sunrise's data.
- Prices are in PKR.
- No payments inside chat tools.

## 2. Proposal

| Need | What we build | Acceptance test |
|---|---|---|
| Approvals with a paper trail | Manager approval, plus finance above PKR 250,000. Reminder after 24h, expiry after 48h. The requester can never approve their own request | A-1, A-2, A-3 |
| No overspending | A monthly budget per department, checked (locked) when the PO is placed | A-4 |
| Know where the container is | A shipment timeline. Marking it delayed alerts the team, with a weekly reminder while it's late | A-5 |
| Stock that adds up | Stock = deliveries − installations (+ an opening count). Jobs reserve stock, and receiving happens once | A-6 |
| No double booking | The database rejects overlapping technician slots, and the board shows SLA risk | A-7 |
| A morning overview | A supply dashboard | A-8 |
| Sister company kept apart | Separate tenant with RLS, and a cross-tenant suite | A-9 |

**Out of scope for phase 1:** SSO, supplier price-list import, directory listing, self-serve billing (see NOTES.md).

**Timeline:** 3 weeks (build, staging, pilot with 5 users), then production.

## 3. Price

| Item | Price |
|---|---|
| Setup: configuration, data import, 2 training sessions | **PKR 250,000** one-time |
| Monthly: hosting, support (business hours, response within 4 hours), updates | **PKR 35,000 a month per company** (up to 25 users) |
| Each extra company (CoolBreeze AC) | PKR 25,000 a month |

**Our running cost per client:**
- Cloudflare Workers Paid: $5 (shared).
- Neon Launch: about $5 to 19 (shared).
- D1, KV, Queues and Workflows: inside the included quotas.
- Model costs: none, because the client uses their own Claude and ChatGPT seats.

That comes to about USD 7 to 12 a month, under 5% of the fee.

## 4. Demo feedback

_(Fill in after the client demo.)_

| Date | Who | Feedback | Change made |
|---|---|---|---|
| | | | |

## 5. Acceptance test results (automated, `npm test`, 2026-12-02)

| # | Test | Result |
|---|---|---|
| A-1 | Over the threshold: manager, then finance. Finance can't decide the manager step | ✅ |
| A-2 | The requester can't self-approve. Staff get 403 | ✅ |
| A-3 | No decision: reminder event, then expired | ✅ |
| A-4 | Over budget: refused when ordered | ✅ |
| A-5 | Delayed shipment: `shipment.delayed` event | ✅ |
| A-6 | Receive adds stock once; a job reserves and completing it removes | ✅ |
| A-7 | Overlapping technician slot refused, naming the conflicting job | ✅ |
| A-8 | Dashboard data (the screen is checked in Claude) | ✅ |
| A-9 | Two companies never see each other's data (7 attack tests) | ✅ |
| A-10 | Manual pass in Claude and ChatGPT, 3 screens from intent | ⏳ after the deploy |
