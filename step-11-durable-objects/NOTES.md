# Step 11 Notes: Durable Objects

**Live MCP URL:** https://learn-mcp-step-11.awaismudasir10.workers.dev/mcp

## How I set it up

| Piece | What it is |
|---|---|
| Worker | `learn-mcp-step-11` |
| Durable Object | `UserState` (backed by SQLite), binding `USER_STATE`, migration `v1` |
| Neon | Shares step 10's branch and Hyperdrive configs, because my account has reached its limits of 10 branches and 10 Hyperdrive configs, and step 11 adds no tables |
| Auth | The shared step 4 D1 (`learn-mcp-step-04-auth`), with the same `BETTER_AUTH_SECRET` |

## What I built

**One object per company and user.** `userStateFor(ctx)` names the object `org:<orgId>:user:<userId>` with `tenantObjectName`, using only the verified token and never tool input. The object also remembers its owner and refuses any other caller, as a second line of defence.

**Draft order tools.** I added `add_to_draft`, `view_draft`, `clear_draft` and `submit_draft`. The draft lives in `UserState`. `submit_draft` checks the draft, creates the order in Neon with the existing `create_order` logic, and only clears the draft after the order is saved. A short "submitting" lock stops two submits running at once from creating two orders.

**A rate limit.** Each user can make at most 20 write tool calls per minute, using a sliding window in `UserState` that every write tool checks first. When the limit is passed, the model gets an error it can recover from that says how many seconds to wait.

**An alarm.** Every change to a draft pushes an alarm 24 hours ahead, and `alarm()` clears a draft nobody has touched for 24 hours. When there are no requests, Cloudflare evicts the object from memory, but its storage and alarm stay, and Cloudflare wakes it up to run the alarm.

**The handler stays stateless.** `/mcp` still uses `createMcpHandler`. In the old `McpAgent` pattern there was one Durable Object per MCP session, but here the state belongs to the *user*, so it survives reconnects and works the same way in Claude and ChatGPT.

## What my tests prove

`npm run typecheck` passes, and `npm test` passes 153 tests in 10 files, with 23 passing in the app layer matrix. For tenant isolation, the same user ID in two companies gets two different objects that never share state, a stranger is refused by an object, and the cross tenant suite still passes.

## Prompts I use in Claude and ChatGPT

1. "Start a draft order for customer <a customer of yours>."
2. "Add 3 of <product> to my draft." then "Add 2 of <another product>." then "Show my draft."
3. "Submit my draft." and then "List my latest orders" to see it in Neon.
4. For the rate limit: "Call add_to_draft 25 times quickly, adding 1 of <product> each time, and tell me what error you get."

I can see the Durable Object in the Cloudflare dashboard under **Workers & Pages → learn-mcp-step-11 → Durable Objects**, or under **Storage & Databases → Durable Objects**.

## My test in Claude, and my screenshots

On 30 November 2026 I built a draft for Lahore Mart over three messages and submitted it as order SO-0307 (PKR 36,100), and the draft was empty afterwards. Then 25 quick `add_to_draft` calls gave 20 successes and 5 rate limit errors, each with a retry time. `claude.png` shows all of this. I have not taken `chatgpt.png` yet, because I skipped the ChatGPT test for now.

## What I fixed during testing

Claude's login failed at `/oauth2/token` with "Failed to decrypt private key", because the `BETTER_AUTH_SECRET` I had deployed for step 11 did not match the shared step 4 D1. Setting it again from `.dev.vars` fixed it.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
