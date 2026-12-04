# Step 00 Notes: Readiness check

I filled this in on 28 November 2026, after I had already built steps 1 to 7, so every answer below comes from work I had actually done.

## My tool versions

| Tool | Version |
|---|---|
| Node.js | v26.13.1 (the bootcamp needs 24 or newer) |
| npm | 11.4.2 |
| Git | 2.44.0.windows.1 |
| Wrangler | 4.169.0 (I run it through `npx` inside each step folder) |

## The seven checks

| Check | Did I pass? | How I know |
|---|---|---|
| 1. Git and GitHub | Yes | I forked and cloned the repo with GitHub Desktop, then committed, tagged `step-01-done` to `step-07-done` and pushed them myself. |
| 2. The terminal | Yes | In every step folder I ran `npm install`, `npm test`, `wrangler deploy` and the database migrations. |
| 3. Reading TypeScript | Yes | I read and reviewed the `src/` folder and the tests of every step before committing. |
| 4. HTTP, JSON and APIs | Yes | I tested `/mcp`, the OAuth discovery endpoints and the 401 and 403 status codes. |
| 5. SQL basics | Yes | I designed tables from 1NF to 3NF in step 5 and wrote migrations and row-level security in steps 6 and 7. |
| 6. Keeping secrets safe | Yes | My secrets live only in `.dev.vars`, `.env` and `wrangler secret`, all of which git ignores. I commit only the `.example` files. |
| 7. Working with Claude in a Claude project | Yes | I built every step with Claude in a project and reviewed each change before I committed it. |

I did not need to read any extra material for these checks, because I had already practised each skill while building the first seven steps.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
