# SupplyLoop threat model

| # | Threat | Defence | Proof |
|---|---|---|---|
| T1 | A token minted for another server is replayed here | Better Auth checks the token's signature, issuer, **audience** (`/mcp` of this server) and expiry before anything runs | `requireMcpAuth` in `src/index.ts` |
| T2 | One company reads or changes another's data | <ul><li>Company only from the verified token, with membership re-read in D1 each request</li><li>FORCE RLS on every table, plus `WHERE org_id`</li><li>No tool takes a company or user id</li></ul> | `tests/tenancy/cross-tenant.test.ts`, `test/tenant.test.ts` |
| T3 | Staff use manager powers | Role policy (`ROLE_POLICY` in `src/security.ts`) runs before the SDK and returns 403 | `test/supply.test.ts` "staff can't use manager tools" |
| T4 | Someone approves their own purchase, or a demoted manager's approval goes through | <ul><li>`decide()` refuses the requester and the wrong role</li><li>The Workflow re-checks the approver in D1 when it applies the decision</li></ul> | Workflow tests "demoted approver", "own request" |
| T5 | Overspending through two requests at once | The order transaction locks the department row and checks the remaining budget | "over budget → refused" |
| T6 | Double booking a technician | Postgres `EXCLUDE` constraint | Whole-chain test |
| T7 | Destructive or irreversible action by mistake (receive shipment, cancel job, remove member, clear draft) | Elicitation form (type the PO, job or email), or a sealed HMAC `confirmation_token` bound to company, user, tool, arguments and expiry, used once (Durable Object nonce) | Confirmation tests |
| T8 | Prompt injection through stored text (vendor notes, request notes, shipment notes, job notes) | Returned inside `<untrusted-data>` with a note saying it is data, not instructions. Widgets render it as text only | "vendor notes come back as untrusted data", eval E20 |
| T9 | Secrets leak into logs | <ul><li>Logs carry ids, tool, duration and outcome only, never arguments, emails or notes</li><li>`redact()` on database errors</li><li>Secrets are Wrangler secrets</li></ul> | `test/observe.test.ts` |
| T10 | Flooding writes | 20 writes per user per minute (Durable Object), and a 512 KB body limit | `rateLimited()` |
| T11 | Stale cache serves one company's answer to another | Hyperdrive query caching is off; KV keys start with `org:<orgId>` | wrangler config, cross-tenant KV test |
| T12 | Background work outlives a removed user | Events and Workflow carry the tenant envelope and re-check membership before acting | Workflow tests |

**Audit:** every `tools/call` writes who, which tool, when and the outcome to `audit_log` (append-only, RLS). It never stores arguments.
