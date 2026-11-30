# Step 11 Notes: Durable Objects

**Live MCP URL:** https://learn-mcp-step-11.awaismudasir10.workers.dev/mcp

## Setup

| Piece | What |
|---|---|
| Worker | `learn-mcp-step-11` |
| Durable Object | `UserState` (SQLite-backed), binding `USER_STATE`, migration `v1` |
| Neon | Shares step 10's branch and Hyperdrive configs (account limit of 10 branches and 10 Hyperdrive configs reached; step 11 adds no tables) |
| Auth | Shared step 4 D1 (`learn-mcp-step-04-auth`), same `BETTER_AUTH_SECRET` |

## What I built

- **One object per company + user.** `userStateFor(ctx)` names the object `org:<orgId>:user:<userId>` with `tenantObjectName`, only from the verified token, never from tool input. The object also remembers its owner and refuses any other caller (second line of defence).
- **Draft order tools:** `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`. The draft lives in `UserState`; `submit_draft` validates it, creates the order in Neon with the existing `create_order` logic, and clears the draft only after the order is saved. A short "submitting" lock stops two parallel submits from creating two orders.
- **Rate limit:** at most 20 write-tool calls per user per minute (sliding window in `UserState`), checked at the start of every write tool. When exceeded, a recoverable error tells the model how many seconds to wait.
- **Alarm:** every draft change pushes an alarm 24 hours ahead; `alarm()` clears a draft left untouched for 24 hours. With no requests the object is evicted from memory, but its storage and alarm stay, and Cloudflare wakes it to run the alarm.
- **Stateless handler:** `/mcp` stays on `createMcpHandler`. Unlike the old `McpAgent` pattern (one Durable Object per MCP session), state here belongs to the *user*, so it survives reconnects and works the same in Claude and ChatGPT.

## Tests

- `npm run typecheck`: passes
- `npm test`: 153 passed (10 files), app-layer matrix 23 passed
- Tenant isolation: the same user ID in two companies gets two different objects that never share state; a stranger is refused by an object; the cross-tenant suite still passes.

## Prompts to try in Claude and ChatGPT

1. "Start a draft order for customer <a customer of yours>."
2. "Add 3 of <product> to my draft." then "Add 2 of <another product>." then "Show my draft."
3. "Submit my draft." (then "List my latest orders" to see it in Neon)
4. Rate limit: "Call add_to_draft 25 times quickly, adding 1 of <product> each time, and tell me what error you get."

The Durable Object is visible in the Cloudflare dashboard under **Workers & Pages → learn-mcp-step-11 → Durable Objects** (or **Storage & Databases → Durable Objects**).

## Screenshots

- `claude.png`: draft built over several messages, submitted, and the rate-limit error in Claude
- `chatgpt.png`: not taken yet (ChatGPT test skipped for now)

Claude test (2026-11-30): draft for Lahore Mart built over three messages, submitted as order SO-0307 (PKR 36,100), draft empty afterwards; 25 rapid `add_to_draft` calls gave 20 successes and 5 rate-limit errors with a retry time.

Fix during testing: Claude's login failed at `/oauth2/token` ("Failed to decrypt private key") because step 11's deployed `BETTER_AUTH_SECRET` didn't match the shared step 4 D1. Re-setting it from `.dev.vars` fixed it.
