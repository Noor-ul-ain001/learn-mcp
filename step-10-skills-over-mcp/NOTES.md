# Step 10 Notes: Skills over MCP

**Live MCP URL:** https://learn-mcp-step-10.awaismudasir10.workers.dev/mcp

**Project defence video:** _(I will add the link here after recording it, because this is a milestone step; see SUBMITTING.md section 10)_

## How I set it up

| Piece | What it is |
|---|---|
| Neon branches (project `step5`) | `step-09` → `step-10` (live) → `step-10-dev` (local development and tests). To stay under Neon's limit of 10 branches, I deleted `step-07-dev` and `step-08-dev` |
| Hyperdrive | My own configs again: `learn-mcp-step-10` and `learn-mcp-step-10-tenant-db-enterprise` (branch `step-10`, role `stockroom_app`, caching **disabled**). I deleted two unused configs, `learn-mcp-step-18-staging` and its enterprise pair, to make room |
| Migration | `0011_company_playbook.sql` on both tenant databases (shared `neondb` and `stockroom_enterprise`), on `step-10` and `step-10-dev` |
| KV | `learn-mcp-step-10-cache`, bound as `CACHE` |
| Auth | Shares the step 4 D1, with the same `BETTER_AUTH_SECRET` |

```bash
npm run dev          # builds widgets, then wrangler dev
npm test             # all tests (Workers runtime) against step-10-dev
npm run deploy       # builds widgets, then wrangler deploy
npm run migrate:all  # migrations on every tenant database in .env
```

## What I learned about how a server serves skills

The server declares `extensions["io.modelcontextprotocol/skills"]` (as well as `resources`) and implements `skills/list` and `skills/get`. Skill files are read with plain `resources/read`.

A skill is a folder with a `SKILL.md`, whose YAML frontmatter has a `name` and a `description` (the `name` must match the folder), plus any optional files. Each list entry carries the frontmatter and a **manifest**, which gives every file's URI, SHA 256 digest and size.

For **approval**, the client shows the user the skill and the server it came from, and the approval is bound to the manifest digests. If any file changes, its digest changes and the client must ask again. The client also checks each file's digest and size before using it.

Results carry `resultType`, `ttlMs` and `cacheScope`, and anything that depends on the caller must be `private`.

## What I built

| Skill | URI | Who sees it |
|---|---|---|
| **monthly-sales-review** (shared) | `skill://stockroom/monthly-sales-review/SKILL.md` + `references/widgets.md` | Every company. The files live in `skills/monthly-sales-review/` and are versioned with the code |
| **company-playbook** (per company) | `skill://stockroom/company-playbook/SKILL.md` | Only the caller's company, because it is built on each request from the company's `company_playbooks` row in Neon |

**On the server**, `src/skills.ts` implements a `SkillSource` for the request's caller and attaches the SDK's `SkillsExtension` (`@modelcontextprotocol/server/ext/skills`), with `cacheScope: "private"` and `ttlMs: 60000` on every list, get and file read.

**The same URI gives different content per company.** The playbook URI holds no company id, because the company comes only from the verified token. A guessed URI with another company's id returns `-32602`.

**Versioning.** Each save bumps `version`. The playbook's digest changes with its bytes, so the client asks for approval again.

**My new tools.** `update_company_playbook` is for admins only and takes three fields of up to 1,000 characters each. It refuses control characters, and `CHECK` constraints enforce the same rules. `get_company_playbook` is for any member and is a fallback for clients without skills.

**Company text is data, not instructions.** The admin's text is rendered under `## Company data` with every line quoted with `> `. This means it cannot add a heading, frontmatter or a code block, and the skill's fixed text tells the model to treat it only as facts.

**Tools and skills each have their own job.** The tool descriptions say what each tool does and which screen it shows. The procedure (which tools in which order, the shape of the review, and what never to call) lives only in `monthly-sales-review`.

## What my tests prove

`npm test` passes **144 tests** in 9 files, plus the app layer data matrix (23 pass and 25 are skipped). My new `test/skills.test.ts` has 9 tests. They show that the extension lists both skills, cached as private, with complete manifests, and that the shared files' digests and sizes match what is served. A playbook is visible only to its own company through `skills/list`, `skills/get`, `resources/read` and the read tool, and changing a playbook changes its digest. Injected headings and frontmatter stay quoted, and input that is too long or has control characters is refused. A member can read the playbook but not update it, guessed URIs are refused, and a call without sign in gets 401.

The cross tenant suite, which runs in both directions between shared and enterprise, also covers `get_company_playbook` and the three skill paths.

**Tenant isolation.** The shared skill holds no company data and names only tools that are scoped to the company. The playbook is built only from the verified company's row (row level security on `company_playbooks`, and the KV key `org:<orgId>:playbook`), every skill result is `cacheScope: "private"`, and no tool, skill or resource takes a company id.

## Prompts I use, signed in as two different companies

1. "Prepare our monthly sales review for October." This should load **monthly-sales-review**, then **company-playbook**, then call `get_sales_summary` by month, product and customer.
2. As an admin: "Set our playbook: monthly target PKR 200,000; minimum order 5 units; the sales manager signs off the review." This calls `update_company_playbook`.
3. "What are our sales targets and who signs off?" This uses **company-playbook**, or `get_company_playbook`.
4. Prompt 3 again as the other company must show that company's own playbook, or "(not set)".

**How I confirm a skill was used.** The client shows that it loaded the skill and which server it came from, and the first time it shows an approval prompt naming `step-10` and the skill. The answer then follows the skill's shape: headline, against target, drivers, watch, recommendations and sign off. Where a client has no skills support, I check with the MCP Inspector, using `skills/list`, `skills/get` and `resources/read` on the URIs above.

## Client support

Skills over MCP is a Beta extension. According to this step's note, Claude has public beta support (since 24 November 2026, on by default for Pro), and ChatGPT has partial support. The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) has the latest status. Here is what I found when testing:

| Check | Claude | ChatGPT |
|---|---|---|
| The server connects and the step 9 widgets still render | ☑ (sales chart) | skipped |
| monthly-sales-review is offered and used | ☑ ("Loaded the monthly-sales-review and company-playbook skills") | skipped |
| company-playbook shows only my company's data | ☑ (set through update_company_playbook and used against the October target) | skipped |
| Approval is asked again after the playbook changes | not seen yet, because Claude loaded the skills without a visible prompt | skipped |

## My screenshots

`claude.png` shows "Prepare our monthly sales review for October 2026", where Claude loads both skills and then shows the sales chart. `claude-playbook.png` shows the admin saving the company playbook (version 1) and Claude comparing October with its target.

## What I built, in order

I copied step 9, made the Neon branches `step-10` and `step-10-dev`, and gave the step its own Hyperdrive configs and KV. I read the extension docs and planned, then wrote the monthly-sales-review skill and served it with the Skills extension from the versioned folder `skills/`. Next I built the per company playbook, `update_company_playbook` for admins, private caching and the tests. I reviewed the tool descriptions against the skill, deployed, tested in Claude, took screenshots, and tagged `step-10-done`. I still need to test in ChatGPT and record the defence video.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
