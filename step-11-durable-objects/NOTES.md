Live MCP URL: https://learn-mcp-step-11.learn-mcp-steps-11-15.workers.dev/mcp

> **Redeployed on 2026-12-10 to a third Cloudflare account.** The step was first built, deployed and tested at `https://learn-mcp-step-11.awaismudasir10.workers.dev/mcp`, and the screenshots in this folder were taken there. My first account reached the free plan's limits (10 D1 databases and 10 Hyperdrive configs), so I retired the step there and deployed the same code to another free account, with its own D1 sign-in database, settings KV namespace, Hyperdrive configs on the same Neon branch. The sign-in database is new, so you sign up again; then copy the sample data into your company with `npm run db:seed -- <company-id> --target=prod`.
>
> - **Deleted:** the Worker `learn-mcp-step-11`, its D1 sign-in database and its Hyperdrive config(s). Queue consumers were detached first.
> - **Kept:** the code in this folder, and the business data on Neon branch `step-11` (project `step5`). The D1 sign-in data was exported before deletion and is kept outside the repository, because it holds users' emails and sessions.
> - **To bring it back:** free a D1 and a Hyperdrive slot, then `npx wrangler d1 create learn-mcp-step-11-auth` and apply `migrations/`, and create the Hyperdrive config with `node scripts/connector.ts --target=prod` (it gives the connector role a new password on the kept branch). Put the new ids in `wrangler.jsonc`, set the secrets again, `npm run deploy`, and sign in again (or restore the export with `wrangler d1 execute --file`).

# Step 11 notes: Durable Objects

The step 10 server now has a `UserState` Durable Object, one per signed-in user per company. It holds two things:

- **The user's draft order**, built over several messages with `add_to_draft`, `view_draft`, `clear_draft` and `submit_draft`.
- **An exact write rate limit**: 20 write-tool calls per user per minute.

An alarm clears a draft left untouched for 24 hours.

## Design

- **The `/mcp` handler stays stateless.** It is still `createMcpHandler`, created once with no session. State lives behind the verified user in a Durable Object, not in an MCP session.
  - The old `McpAgent` pattern made one Durable Object per MCP *session*, so state was tied to a connection and lost with it.
  - Here the object belongs to the *user in a company*. It is reached from any copy of the Worker, any chat and any client.
- **Naming:** `src/state/user-state-client.ts` is the only way in. It calls `tenantObjectName(tenantFrom(ctx))`, which gives `org:<orgId>:user:<userId>`, built from the verified token.
  - No tool takes a user, company or object name, so the model can't open someone else's draft.
  - The same person in two companies gets two objects.
- **Storage:** a SQLite-backed class (the free plan's backend, migration tag `v1`), used through its key-value API. Business records never live here: a submitted order goes to Neon.
- **Draft tools** (`src/tools/draft.ts`):
  - Every customer and product name is checked against the caller's company before it goes into the draft, and is stored with the company's exact spelling.
  - Prices are never stored. `view_draft` reads today's list prices, and `submit_draft` prices the order in SQL exactly as `create_order` does. Both share `saveOrder()`, which was taken out of `create-order.ts`.
- **Submitting safely** (practice question 6): migration 0012 adds `orders.source_draft_id`, with a unique index per company. `submit_draft`:
  1. saves the order with the draft's id;
  2. only then clears the draft, and only if it is still that draft.

  If the connection drops between the two steps, the retry finds the order already made and returns it with `already_submitted: true`. It never makes a second order.
- **Rate limit** (`src/state/write-limit.ts`):
  - A token bucket inside the object: a burst of 20 is allowed, then one more every 3 seconds.
  - The object handles calls one at a time, so simultaneous calls can't overspend it. Cloudflare's rate-limiting binding is approximate and counted per location, so it can't promise an exact per-user limit.
  - It is applied in one place: `limitWriteTools(server)` wraps `registerTool`, so every tool with `readOnlyHint: false`, including any added later, is limited. Read tools are not.
  - When the limit is reached, the tool returns: "Rate limit reached … Nothing was changed. Try again in N second(s) (after HH:MM:SS UTC); retrying sooner will be refused again."
  - If the limiter itself can't be reached, writes are refused rather than let through unlimited.
- **Alarm:** every change to the draft sets the alarm to 24 hours after that change. Between requests the object isn't running and costs nothing; the alarm wakes it up, and it deletes the draft if nothing changed it since.

## Tests

`npm test`: 202 tests in 19 files, all passing. New file `test/user-state.test.ts`:
- **Tenant isolation:**
  - Carol joins Alice's company, so she has the same user ID in two companies. She gets two different objects, and a draft made in one is not seen in the other.
  - Extra `userId`, `orgId` or object fields in a tool call change nothing.
  - A colleague in the same company has their own draft.
  - Another company's customer is "not found".
- **Draft flow:**
  - Case-insensitive names are stored with the company's spelling.
  - Submitting without a customer is refused.
  - `add_to_draft` sets quantities rather than adding to them.
  - The submitted total equals the estimate.
  - There is exactly one new order, and the draft is cleared afterwards.
- **Idempotent submit:** the draft is put back after it was saved (as if the clear had failed), then submitted again. The result is `already_submitted: true`, the same order number and no new order.
- **Alarm:** a draft last changed more than a day ago is cleared when the alarm runs; one changed since is kept.
- **Rate limit:**
  - 30 truly simultaneous `takeWrite` calls let exactly 20 through, the refusal says try again in 3 seconds, and the bucket is full again a minute later.
  - Through the tools, 21 simultaneous `add_to_draft` calls give exactly one refusal, with the full recoverable message.
  - Reads and other users are not affected, and `create_order` is limited too.

Changed tests: there are 23 tools, and the four draft tools are in the annotations table and the contract run.

## Setup (how to rebuild this step)

1. **Copy:** step 10's code. New D1 `learn-mcp-step-11-auth`, KV `learn-mcp-step-11-settings`, a fresh `.dev.vars`.
2. **Neon:** branch `step-11` from `step-10`. Then `npm run db:migrate -- --all --target=prod` (0012 on both databases).
   - The Neon TLS handshake from my computer often resets. It took 22 tries, so just rerun the script.
3. **Hyperdrive:** `npm run db:connector -- --all --target=prod` (`learn-mcp-step-11`, `learn-mcp-step-11-tenant-enterprise`).
4. **Deploy:** `npm run deploy`, which also creates the Durable Object class from the `v1` migration. Then `npx wrangler secret put BETTER_AUTH_SECRET`.
5. **Account limits:** to fit under the free plan's Hyperdrive limit, steps 6 and 7 were retired.
   - Deleted: their Workers, D1 databases (exported first, to a backup folder outside the repo) and Hyperdrive configs.
   - Kept: their Neon branches, because later branches were made from them. Their code and tags are unchanged.

**Where to see the object:** Cloudflare dashboard → **Storage & databases** → **Durable Objects** → `learn-mcp-step-11_UserState`. It shows the number of objects, requests and storage. Object names are not listed (they are hashed into ids).

## Prompts to try (Claude and ChatGPT)

1. "Start a draft order for Karachi Foods with 3 Cooking Oil 1L." Then, in a new message: "Add 2 Basmati Rice 5kg." Then: "Actually make the oil 5." Then: "Show me the draft." Then: "Submit it."
2. "Clear my draft order."
3. **Rate limit:** "Call add_to_draft 30 times in a row, setting Cooking Oil 1L to quantity 1, 2, 3 … 30, and tell me what happens." Some clients run these calls one after another while the limit refills (one more every 3 seconds), so ask for 30 rather than 21 to be sure of passing the limit. The unit test proves the limit with truly simultaneous calls.

## Screenshots

Claude screenshots retaken on 10 Dec 2026 from the redeployed server; `chatgpt.png` is from 7 Dec 2026.

- `claude-draft.png`: a draft order for Lahore Mart (10 x Wheat Flour 10kg, 8 x Basmati Rice 5kg) with today's prices and an estimated total of 36,100.00, not yet submitted.
- `claude.png`: the draft submitted as order SO-0306 for 36,100.00, and the draft empty afterwards.
- `claude-rate-limit.png`: 59 quick `add_to_draft` calls: 43 succeeded and 16 were refused by the rate limit ("Rate limit reached: each user may make at most 20 changes a minute ... Nothing was changed. Try again in 2 second(s)").
- `chatgpt.png`: ChatGPT showing a draft order for Lahore Mart (Ghee 1kg x 5), saved but not submitted.

## Reflection

- What I learned: A Durable Object keeps small state for one user in one company, like a draft order, and it works from any chat or client. The object's name comes from the signed-in user and company, so nobody can open someone else's draft.
- What was hard and how I got past it: Submitting a draft had to be safe if the connection drops in the middle. I save the order with the draft's id first and clear the draft only after that, so a retry finds the order already made and never makes a second one.
- What I will learn next on my own: I want to learn more about rate limits, for example a different limit for each plan, and how to test them well.
