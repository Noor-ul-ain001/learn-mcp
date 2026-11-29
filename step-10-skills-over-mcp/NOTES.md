# Step 10 Notes: Skills over MCP

**Live MCP URL:** https://learn-mcp-step-10.awaismudasir10.workers.dev/mcp

## Setup

| Piece | What |
|---|---|
| Neon branches (project `step5`) | `step-09` → `step-10` (live) → `step-10-dev` (local dev and tests). To stay under Neon's 10-branch limit, `step-07-dev` and `step-08-dev` were deleted |
| Hyperdrive | Own configs again: `learn-mcp-step-10` and `learn-mcp-step-10-tenant-db-enterprise` (branch `step-10`, role `stockroom_app`, caching **disabled**). Two unused configs (`learn-mcp-step-18-staging` and its enterprise pair) were deleted to make room |
| Migration | `0011_company_playbook.sql` on both tenant databases (shared `neondb` and `stockroom_enterprise`), on `step-10` and `step-10-dev` |
| KV | `learn-mcp-step-10-cache`, bound as `CACHE` |
| Auth | Shares the step 4 D1, with the same `BETTER_AUTH_SECRET` |

```bash
npm run dev          # builds widgets, then wrangler dev
npm test             # all tests (Workers runtime) against step-10-dev
npm run deploy       # builds widgets, then wrangler deploy
npm run migrate:all  # migrations on every tenant database in .env
```

## How a server serves skills (what I learned)

- The server declares `extensions["io.modelcontextprotocol/skills"]` (plus `resources`) and implements `skills/list` and `skills/get`. Skill files are read with plain `resources/read`.
- A skill is a folder with a `SKILL.md` (YAML frontmatter with `name` and `description`, where `name` matches the folder) plus optional files. Each list entry carries the frontmatter and a **manifest**: every file's URI, SHA-256 digest and size.
- **Approval:** the client shows the user the skill and its origin server, and the approval is bound to the manifest digests. If any file changes, the digest changes and the client must ask again. The client verifies each file's digest and size before it uses it.
- Results carry `resultType`, `ttlMs` and `cacheScope`. Anything that depends on the caller must be `private`.

## What was built

| Skill | URI | Who sees it |
|---|---|---|
| **monthly-sales-review** (shared) | `skill://stockroom/monthly-sales-review/SKILL.md` + `references/widgets.md` | Every company. Files live in `skills/monthly-sales-review/`, versioned with the code |
| **company-playbook** (per company) | `skill://stockroom/company-playbook/SKILL.md` | Only the caller's company: built per request from its `company_playbooks` row in Neon |

- **Server side:** `src/skills.ts` implements a `SkillSource` for the request's caller and attaches the SDK's `SkillsExtension` (`@modelcontextprotocol/server/ext/skills`), with `cacheScope: "private"` and `ttlMs: 60000` for every list, get and file read.
- **Same URI, different content per company.** The playbook URI holds no company id; the company comes only from the verified token. A guessed URI with another company's id returns `-32602`.
- **Versioning:** each save bumps `version`. The playbook's digest changes with its bytes, so the client asks for approval again.
- **New tools:** `update_company_playbook` (admin only, three fields of up to 1,000 characters each, control characters refused, also enforced by `CHECK` constraints) and `get_company_playbook` (any member: a fallback for clients without skills).
- **Company text is data, not instructions.** The admin's text is rendered under `## Company data`, every line quoted with `> `. So it can't add a heading, frontmatter or a code block, and the skill's fixed text tells the model to treat it as facts only.
- **Tools vs skills:** the tool descriptions say what each tool does and which screen it shows. The procedure (which tools in which order, the review's shape, what never to call) lives only in `monthly-sales-review`.

## Tests

`npm test`: **144 passed** (9 files), plus the app-layer data matrix (23 passed, 25 skipped). New `test/skills.test.ts` (9 tests):
- the extension lists both skills, cached as private, with complete manifests
- the shared files' digests and sizes match what is served
- a playbook is visible only to its own company (`skills/list`, `skills/get`, `resources/read`, the read tool)
- a playbook change changes its digest
- injected headings and frontmatter stay quoted
- over-long and control-character input is refused
- a member can read but not update the playbook
- guessed URIs are refused, and an unauthenticated call gets 401

The cross-tenant suite (shared ↔ enterprise, both directions) also covers `get_company_playbook` and the three skill paths.

**Tenant isolation:** the shared skill holds no company data and names only company-scoped tools. The playbook is built only from the verified company's row (RLS on `company_playbooks`, KV key `org:<orgId>:playbook`), every skill result is `cacheScope: "private"`, and no tool, skill or resource takes a company id.

## Prompts to try (sign in as two different companies)

1. "Prepare our monthly sales review for October." → should load **monthly-sales-review**, then **company-playbook**, then call `get_sales_summary` (month, product, customer)
2. (admin) "Set our playbook: monthly target PKR 200,000; minimum order 5 units; the sales manager signs off the review." → `update_company_playbook`
3. "What are our sales targets and who signs off?" → **company-playbook** (or `get_company_playbook`)
4. As the other company, prompt 3 again → it must show that company's own playbook, or "(not set)"

**How to confirm a skill was used:** the client shows that it loaded the skill and its server (and an approval prompt the first time, naming `step-10` and the skill). The answer follows the skill's shape (headline, against target, drivers, watch, recommendations, sign-off). Where a client has no skills support, check with the MCP Inspector: `skills/list`, `skills/get` and `resources/read` on the URIs above.

## Client support

Skills over MCP is a Beta extension. Per this step's note, Claude has public beta support (since November 24, 2026, on by default for Pro), and ChatGPT has partial support. Check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix). Results from testing are below.

| Check | Claude | ChatGPT |
|---|---|---|
| Server connects and the step 9 widgets still render | ☑ (sales chart) | skipped |
| monthly-sales-review is offered and used | ☑ ("Loaded the monthly-sales-review and company-playbook skills") | skipped |
| company-playbook shows only my company's data | ☑ (set via update_company_playbook, used against the October target) | skipped |
| Approval asked again after the playbook changes | not seen yet (Claude loaded the skills without a visible prompt) | skipped |

## Screenshots

- `claude.png`: "Prepare our monthly sales review for October 2026": Claude loads both skills, then shows the sales chart
- `claude-playbook.png`: the admin saves the company playbook (version 1) and Claude compares October with its target

## Project defence

_(link to add: milestone step, see SUBMITTING.md section 10)_

## Progress

- [x] 1. Copied step 9; Neon branches step-10 / step-10-dev; own Hyperdrive configs and KV
- [x] 2. Read the extension docs and planned
- [x] 3. monthly-sales-review skill
- [x] 4. Served with the Skills extension (versioned folder `skills/`)
- [x] 5. company-playbook per company, `update_company_playbook` (admin), private caching, tests
- [x] 6. Tool descriptions vs skill reviewed
- [x] 7. Deployed
- [x] Tested in Claude, screenshots
- [ ] ChatGPT (skipped), defence video, tag `step-10-done`
