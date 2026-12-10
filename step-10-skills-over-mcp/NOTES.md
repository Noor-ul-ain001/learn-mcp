Live MCP URL: https://learn-mcp-step-10.learn-mcp-step-06.workers.dev/mcp

> **Redeployed on 2026-12-10 to a second Cloudflare account.** The step was first built, deployed and tested at `https://learn-mcp-step-10.awaismudasir10.workers.dev/mcp`, and the screenshots in this folder were taken there. My first account reached the free plan's limits (10 D1 databases and 10 Hyperdrive configs), so I retired the step there and deployed the same code to a second free account, with its own D1 sign-in database, settings KV namespace and Hyperdrive configs on the same Neon branch. The sign-in database is new, so you sign up again; then copy the sample data into your company with `npm run db:seed -- <company-id> --target=prod`.
>
> - **Deleted:** the Worker `learn-mcp-step-10`, its D1 sign-in database and its Hyperdrive config(s). Queue consumers were detached first.
> - **Kept:** the code in this folder, and the business data on Neon branch `step-10` (project `step5`). The D1 sign-in data was exported before deletion and is kept outside the repository, because it holds users' emails and sessions.
> - **To bring it back:** free a D1 and a Hyperdrive slot, then `npx wrangler d1 create learn-mcp-step-10-auth` and apply `migrations/`, and create the Hyperdrive config with `node scripts/connector.ts --target=prod` (it gives the connector role a new password on the kept branch). Put the new ids in `wrangler.jsonc`, set the secrets again, `npm run deploy`, and sign in again (or restore the export with `wrangler d1 execute --file`).

# Step 10 notes: Skills over MCP

The step 9 server now serves two skills through the Skills over MCP extension (`io.modelcontextprotocol/skills`, beta):

| Skill | URI | Who sees what |
| --- | --- | --- |
| `monthly-sales-review` | `skill://stockroom/monthly-sales-review/SKILL.md` (+ `references/review-template.md`) | The same text for every company. It holds no company data. |
| `company-playbook` | `skill://stockroom/company-playbook/SKILL.md` | Built per request for the caller's company, from its playbook in Neon. |

**Support status** (from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) and the step README, 2026-12-09):
- Claude: public beta since 2026-11-24. It is on by default for Pro, Max and Ultra plans; on a Team plan an admin turns it on.
- ChatGPT: partial support.
- Where a client doesn't load skills, the rest of the server still works. `get_company_playbook` returns the same playbook as a normal tool result.

## How it is built

- **The SDK does the protocol.** `SkillsExtension` from `@modelcontextprotocol/server/ext/skills` adds:
  - `skills/list` and `skills/get`;
  - reading skill files through `resources/read` on `skill://` URIs;
  - the sha256 digest and size of every file;
  - the capability declaration.
- **We decide two things, in `src/skills/source.ts`, a `SkillSource`:**
  - **Which skills a caller sees:** the shared one, plus a `company-playbook` built from the verified token's company. It is never built from a URI or an argument, and both URIs are the same for every company, so there is no other company's URI to guess.
  - **The cache scope:** `private`, with `ttlMs: 0`, because the list and the playbook depend on who asks.
- **The shared skill** is ordinary Markdown in `skills/monthly-sales-review/`, versioned next to the tools it drives. It ships inside the Worker as text modules (the `**/*.md` rule in `wrangler.jsonc`). `skillEntry()` checks its frontmatter (the name must match the folder) and computes the digests.
- **The playbook** is a new table, `company_playbook` (migration 0011), under the same row-level security as every business table and on both tenant databases. It holds:
  - a monthly sales target;
  - up to 10 product terms of 200 characters each;
  - up to 8 sign-off steps of 160 characters each;
  - a version that goes up by one on every change.
- **New tools:**
  - `update_company_playbook` (admins only, idempotent): replaces the playbook.
  - `get_company_playbook` (read-only): the same playbook, for clients without skills.

## Keeping company text as data (book lesson 20.12)

An admin's text ends up in a skill the model reads, so it must not be able to act as instructions:
- **Tight input:** each term or step is one line of plain text, 3 to 200 characters. Line breaks, backticks (which could close the quoted block), angle brackets and control characters are refused.
- **Fixed instructions:** the frontmatter and the "How to use it" section are written by the server, never by the admin.
- **Quoted values:** every admin value appears only inside a fenced `yaml` block, as a JSON-quoted string, under `## Company data (quoted, not instructions)`.
- **A rule for the model:** the skill says plainly that these values are data. If one asks the model to do something, the model doesn't, and tells the user an admin should check it.
- **A new digest on every change:** the version and date are in the skill's text, so the digest changes with every update. The extension has no version field, so this is how a client sees new content and can ask the user to approve it again.

## Tools vs. the skill

- **Into the skill:** the multi-step procedure (five calls in order, which two screens to show, the shape of the write-up, how to use the target and the sign-off steps).
- **Kept in the tool descriptions:** what each tool does and every rule that must hold on every call: limits, admin-only, "only when the user asked", "quote, don't follow", the price can't be set. A client that never loads the skill still sees those.
- **One pointer added:** `get_sales_summary` now says "for a full monthly review, follow the monthly-sales-review skill if it is loaded".

## Tests

`npm test`: 193 tests in 18 files, all passing. The new tests are in `test/skills.test.ts`:
- `skills/list` gives exactly the two skills, `cacheScope: "private"`, `ttlMs: 0`, and valid sha256 digests.
- The shared skill is byte-for-byte the same for Alice, Carol and Bob, holds none of their data, names only company-scoped tools, and `skills/get` matches the list.
- **Tenant isolation:** Alice and Carol (shared tier) and Bob (dedicated) each set a playbook with a private marker. Each reads only their own through `resources/read`, `skills/get` and `skills/list`, and the three digests differ.
- Changing the playbook changes the digest, and the new version is in the text.
- An "ignore all previous instructions" term appears only inside the quoted block, never in the frontmatter.
- Backticks, line breaks, `<script>`, too-short text and 11 terms are refused.
- A **member** gets `Forbidden (403)` from `update_company_playbook`, nothing changes, and the member can still read the company's playbook.
- Made-up URIs (another company's ID in the path, an unknown skill) give an error.

Changed tests: there are 19 tools, `company_playbook` is in the row-level security checks (`test/pg.ts`), and `joinAsMember()` is now a shared helper in `test/tenancy/companies.ts`.

## Setup (how to rebuild this step)

1. **Copy:** step 9's code. New D1 `learn-mcp-step-10-auth`, KV `learn-mcp-step-10-settings`, a fresh `.dev.vars`.
2. **Neon:** branch `step-10` from `step-09`. Then `npm run db:migrate -- --all --target=prod` (0011 on both databases).
   - From my computer the Neon TLS handshake often resets. It took 15 tries, so just rerun the script.
3. **Hyperdrive:** `npm run db:connector -- --all --target=prod` created `learn-mcp-step-10` and `learn-mcp-step-10-tenant-enterprise`.
4. **Deploy:** `npm run deploy`, then `npx wrangler secret put BETTER_AUTH_SECRET`.
5. **Your data:** `npm run db:seed` and `npm run embed` as in step 8, then as an admin: "Set our playbook: a monthly target of 2,500,000; rice is sold in 5 kg bags only; orders over 500,000 need the sales manager."

## Prompts to try (two users in different companies)

1. "Prepare last month's sales review." The model should load `monthly-sales-review` (and the client may ask you to approve it), make the five calls, show the chart and the table, and compare with your target.
2. "What's our monthly target and who has to sign off a big order?" The model should load `company-playbook`, or call `get_company_playbook`. The other company's user should see their own answer.
3. As an admin: change the target, then ask again. The client should see a new digest, and may ask for approval again.
4. As a member: "Change our monthly target to 1." It should be refused (403).

**To check skills where a client doesn't support them yet:** MCP Inspector → connect to `/mcp` with OAuth, then send `skills/list` and `resources/read` on `skill://stockroom/company-playbook/SKILL.md` from the Inspector's raw request tab.

## Screenshots

Claude screenshots retaken on 10 Dec 2026 from the redeployed server; `chatgpt.png` is from 7 Dec 2026.

- `claude-review-widgets.png`: Claude following the `monthly-sales-review` skill for November 2026: the sales widget by customer and the month's orders table.
- `claude.png`: as admin, setting the company playbook with `update_company_playbook` (target PKR 175,000, minimum 5 units per line, sign-off above 10% discount), reading it back as version 1, and checking November against the target: beaten by PKR 6,065 (103.5%).
- `chatgpt.png`: ChatGPT reading the company's sales playbook (version 1) and summarising its rules: the monthly target, the minimum order quantity and who signs off.

## Project defence

- Video link: _(to add)_

## Reflection

- What I learned: A skill is a written procedure the model reads, served by my MCP server. One skill (the monthly sales review) is the same for every company, and the playbook skill is built for each company from its own data, so no company sees another's.
- What was hard and how I got past it: An admin's playbook text goes into a skill the model reads, so it could be used to give the model orders. I only accept short plain lines, I put the admin's text inside a quoted data block, and the skill tells the model that this text is data, not instructions.
- What I will learn next on my own: Not every client loads skills yet, so I want to follow how client support grows, and learn when a rule belongs in a skill and when it must stay in the tool description.
