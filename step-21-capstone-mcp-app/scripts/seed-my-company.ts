// Copies the demo company's sample data ('org_demo', loaded by migration 0003)
// into your own company, so your signed-in account has stock, suppliers and
// purchase orders to ask about.
//
//   npm run db:seed -- <your-company-id>                 (dev database)
//   node scripts/seed-my-company.ts <id> --target=prod   (production; --target=staging for staging)
//
// Your company ID is the organization id in this step's D1 sign-in database
// (see NOTES.md for the query). Safe to run twice: rows that already exist
// are left alone. Everything runs in one transaction.

import { SEED_STEPS } from "../db/seed-steps.ts";
import { connect, describeTarget } from "./db.ts";

const orgId = process.argv[2] ?? "";
if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || orgId === "org_demo") {
  console.error("Usage: npm run db:seed -- <your-company-id>  (letters, digits, _ and -; not org_demo)");
  process.exit(1);
}

const client = await connect();
try {
  console.log(`Database: ${describeTarget()}  company: ${orgId}`);
  await client.query("begin");
  // Row-level security is forced on the business tables (migration 0002), so
  // the steps set the company themselves: first the demo, then yours.
  for (const step of SEED_STEPS) {
    const result = await client.query(step.sql, step.usesTarget ? [orgId] : []);
    if (step.label) console.log(`${step.label}: ${result.rowCount ?? 0} new rows`);
  }
  await client.query("commit");
} catch (err) {
  await client.query("rollback");
  console.error(`Seed failed, nothing was kept: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
