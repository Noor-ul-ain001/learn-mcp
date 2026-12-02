// npm run explain:search: EXPLAIN ANALYZE of the search_sales_policy query, as the connector role with the
// company set (the way the Worker runs it), to see whether Postgres uses the HNSW index at this size.
//   npm run explain:search -- <orgId>
import pg from "pg";
import { testEmbed, toSqlVector } from "../src/vectors.ts";

const orgId = process.argv[2];
const url = process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE;
if (!orgId || !url) {
  console.error("Usage: npm run explain:search -- <orgId>   (connector URL from .env)");
  process.exit(1);
}
const db = new pg.Client({ connectionString: url });
await db.connect();
try {
  // Any 1,024-number vector shows the plan; the plan doesn't depend on which question it is.
  const [v] = testEmbed(["How much discount can I give without approval?"]);
  await db.query("BEGIN");
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const count = (await db.query("SELECT count(*)::int AS n FROM policy_passages")).rows[0].n;
  const { rows } = await db.query(
    `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF)
     SELECT document_id, line FROM policy_passages WHERE org_id = $1 ORDER BY embedding <=> $2::vector LIMIT 3`,
    [orgId, toSqlVector(v)],
  );
  console.log(`Passages visible to this company: ${count}\n`);
  // The 1,024-number vector makes the plan unreadable, so it is shortened.
  console.log(rows.map((r) => String(r["QUERY PLAN"]).replace(/'\[[^\]]*\]'/, "'[1,024 numbers]'")).join("\n"));
  await db.query("ROLLBACK");
} finally {
  await db.end();
}
