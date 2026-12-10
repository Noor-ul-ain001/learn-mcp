// Puts a company on a tier: an operator's job, never a tool's.
//
//   npm run tenant:tier -- <company-id> dedicated <NAME>   its own database,
//       reached through the TENANT_DB_<NAME> binding in wrangler.jsonc
//   npm run tenant:tier -- <company-id> shared             back to the shared database
//   add --remote for the deployed sign-in database (default: the local one
//   `npm run dev` uses)
//
// It only changes where the router sends the company's queries. It does NOT
// copy rows between databases: put a company on its own database when it
// signs up, before it has data, and seed or import into that database
// (npm run db:seed -- <company-id> --tenant=<name>). The change takes effect
// on the company's next call, because the /mcp guard reads the tier on every
// request.

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const [orgId = "", tier = "", name = ""] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const remote = process.argv.includes("--remote");

const okId = /^[A-Za-z0-9_-]{1,64}$/.test(orgId);
const okTier = tier === "shared" || (tier === "dedicated" && /^[A-Z0-9_]{1,40}$/.test(name));
if (!okId || !okTier) {
  console.error("Usage: npm run tenant:tier -- <company-id> dedicated <NAME> [--remote]");
  console.error("       npm run tenant:tier -- <company-id> shared [--remote]");
  console.error("<NAME> is upper case, like ENTERPRISE: the binding is TENANT_DB_<NAME>.");
  process.exit(1);
}

// Every value was checked against a strict pattern above, so it is safe to
// put in the SQL text (wrangler d1 execute takes no parameters).
const sql =
  tier === "shared"
    ? `INSERT INTO "tenant" ("org_id", "tier", "database_binding", "updated_at") VALUES ('${orgId}', 'shared', NULL, datetime('now'))
       ON CONFLICT ("org_id") DO UPDATE SET "tier" = 'shared', "database_binding" = NULL, "updated_at" = datetime('now')`
    : `INSERT INTO "tenant" ("org_id", "tier", "database_binding", "updated_at") VALUES ('${orgId}', 'dedicated', 'TENANT_DB_${name}', datetime('now'))
       ON CONFLICT ("org_id") DO UPDATE SET "tier" = 'dedicated', "database_binding" = 'TENANT_DB_${name}', "updated_at" = datetime('now')`;

const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const show = `SELECT o."name", t."tier", t."database_binding" FROM "organization" o LEFT JOIN "tenant" t ON t."org_id" = o."id" WHERE o."id" = '${orgId}'`;
const run = (command: string) =>
  execFileSync(process.execPath, [wrangler, "d1", "execute", "AUTH_DB", remote ? "--remote" : "--local", "--json", "--command", command], {
    encoding: "utf8",
  });

const before = JSON.parse(run(show)) as Array<{ results: unknown[] }>;
if ((before[0]?.results ?? []).length === 0) {
  console.error(`No company ${orgId} in the ${remote ? "deployed" : "local"} sign-in database.`);
  process.exit(1);
}
run(sql);
console.log(JSON.stringify((JSON.parse(run(show)) as Array<{ results: unknown[] }>)[0]?.results[0]));
console.log(
  tier === "dedicated"
    ? `Done. Its queries now go to TENANT_DB_${name}. Rows it already had in the shared database stay there, unseen: copy them over first if it had any.`
    : "Done. Its queries now go to the shared database.",
);
