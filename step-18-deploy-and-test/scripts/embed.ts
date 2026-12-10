// Embeds the sample data with the real model (bge-m3 on Workers AI) and
// stores the vectors in Neon.
//
//   npm run embed -- --products
//       the demo company's product descriptions (run once per database,
//       before `npm run db:seed`, which copies them into a company)
//   npm run embed -- <company-id> --policies=standard
//       load one set of sample policies (policies/standard or policies/strict)
//       into a company, replacing any earlier version of each document
//
//   add --target=prod for production, --tenant=<name> for a dedicated
//   company's own database, --all with --products for every tenant database,
//   and --embedder=test only on a dev database (never mix models in one table).
//
// Each run is one transaction per database: all of it is stored, or none.

import { checkVectors, toPgVector } from "../src/retrieval/vectors.ts";
import { connect, databaseTargets, describeTarget, selectedTarget, target, type DatabaseTarget } from "./db.ts";
import { createEmbedder, embedderFromArgs, type Embedder } from "./embedder.ts";
import { loadPolicySet } from "./policies.ts";

const args = process.argv.slice(2);
const orgId = args.find((a) => !a.startsWith("--"));
const policySet = args.find((a) => a.startsWith("--policies="))?.slice("--policies=".length);
const products = args.includes("--products");

if ((!products && !policySet) || (policySet && !orgId) || (orgId && !/^[A-Za-z0-9_-]{1,64}$/.test(orgId))) {
  console.error("Usage: npm run embed -- --products  |  npm run embed -- <company-id> --policies=standard|strict  [--target=prod] [--tenant=<name>]");
  process.exit(1);
}

const embedderName = embedderFromArgs("bge-m3");
if (embedderName === "test" && target !== "dev") {
  console.error("Refusing --embedder=test on staging or production: the Worker embeds questions with bge-m3, so test vectors there would never match.");
  process.exit(1);
}

/** Embeds every demo product description that has no embedding yet. */
async function embedProducts(db: DatabaseTarget, embedder: Embedder): Promise<void> {
  const client = await connect(db);
  try {
    console.log(`Database: ${describeTarget(db)}`);
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', 'org_demo', true)");
    const { rows } = await client.query<{ product_id: number; description: string }>(
      "select product_id, description from products where org_id = 'org_demo' and description is not null and description_embedding is null order by product_id",
    );
    const vectors = rows.length === 0 ? [] : checkVectors(await embedder.embed(rows.map((r) => r.description)), rows.length);
    for (const [i, row] of rows.entries()) {
      await client.query("update products set description_embedding = $2::vector where org_id = 'org_demo' and product_id = $1", [
        row.product_id,
        toPgVector(vectors[i]!),
      ]);
    }
    await client.query("commit");
    console.log(`products: ${rows.length} descriptions embedded with ${embedder.name}`);
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

async function embedPolicies(db: DatabaseTarget, embedder: Embedder): Promise<void> {
  const client = await connect(db);
  try {
    console.log(`Database: ${describeTarget(db)}  company: ${orgId}`);
    await client.query("begin");
    // Row-level security is forced on the policy tables: set the company, as the Worker does.
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const count = await loadPolicySet(client, orgId!, policySet!, embedder);
    await client.query("commit");
    console.log(`policies: ${count} rules from policies/${policySet} embedded with ${embedder.name}`);
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

const embedder = await createEmbedder(embedderName);
try {
  if (products) {
    for (const db of args.includes("--all") ? databaseTargets() : [selectedTarget()]) await embedProducts(db, embedder);
  }
  if (policySet) await embedPolicies(selectedTarget(), embedder);
} catch (err) {
  console.error(`Embed failed, nothing from the failing database was kept: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await embedder.close();
}
