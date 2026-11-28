# Step 00 Notes: Readiness check

> Filled in on 2026-11-28, after steps 1 to 7 were already built. **Check each row and change it if your own answer differs.**

## Tool versions

| Tool | Version |
|---|---|
| Node.js | v26.13.1 (24 or newer needed) |
| npm | 11.4.2 |
| Git | 2.44.0.windows.1 |
| Wrangler | 4.169.0 (in the step folders, through `npx`) |

## The seven checks

| Check | Passed? | What I read |
|---|---|---|
| 1. Git and GitHub | Yes: forked and cloned with GitHub Desktop, committed, tagged (`step-01-done` to `step-07-done`) and pushed | — |
| 2. The terminal | Yes: ran `npm install`, `npm test`, `wrangler deploy` and migrations in each step folder | — |
| 3. Reading TypeScript | Yes: read and reviewed every step's `src/` and tests | — |
| 4. HTTP, JSON and APIs | Yes: tested `/mcp`, OAuth discovery and status codes (401, 403) | — |
| 5. SQL basics | Yes: designed 1NF to 3NF tables (step 5), wrote migrations and row-level security (steps 6 and 7) | — |
| 6. Keeping secrets safe | Yes: secrets only in `.dev.vars`, `.env` and `wrangler secret`, all git-ignored; `.example` files committed | — |
| 7. Working with Claude in a Claude project | Yes: built every step with Claude in a project, reviewing changes before committing | — |
