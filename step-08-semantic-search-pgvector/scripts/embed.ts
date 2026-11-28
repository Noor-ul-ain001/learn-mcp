// npm run embed: sample policies aur product descriptions ko asli companies mein load karta hai (policies/companies.ts).
// Har company ke database mein (shared ya enterprise, .env ke owner URLs), har document ek transaction mein:
// purana version mitao, har rule ek passage, bge-m3 se embed, likho. Dobara chalana safe hai (replace).
//
//   npm run embed                       -> asli model (bge-m3), .env ke databases (step-08-dev)
//   npm run embed -- --embedder=test    -> offline test embedder
//   OWNER_DATABASE_URL=... ENTERPRISE_OWNER_DATABASE_URL=... node scripts/embed.ts   -> koi aur branch (jaise step-08)
import pg from "pg";
import { TARGETS } from "../policies/companies.ts";
import { POLICIES, PRODUCT_DESCRIPTIONS } from "../policies/policies.ts";
import { passageText, splitRules, toSqlVector } from "../src/vectors.ts";
import { embedderFromArgs, makeEmbedder } from "./embedder.ts";

const urls = { shared: process.env.OWNER_DATABASE_URL, enterprise: process.env.ENTERPRISE_OWNER_DATABASE_URL };
if (!urls.shared || !urls.enterprise) {
  console.error("Set OWNER_DATABASE_URL and ENTERPRISE_OWNER_DATABASE_URL (in .env or the shell).");
  process.exit(1);
}

const embedder = await makeEmbedder(embedderFromArgs());
console.log(`Embedder: ${embedder.name}`);

try {
  for (const t of TARGETS) {
    const db = new pg.Client({ connectionString: urls[t.database] });
    db.on("error", () => {});
    await db.connect();
    const where = new URL(urls[t.database]!);
    console.log(`\n${t.name} (${t.database}: ${where.hostname.split(".")[0]}${where.pathname})`);
    try {
      for (const doc of POLICIES[t.policies]) {
        const passages = splitRules(doc.text);
        const vectors = await embedder.embed(passages.map((p) => passageText(doc.title, p.content)));
        await db.query("BEGIN");
        try {
          await db.query(`DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2`, [t.orgId, doc.documentId]);
          await db.query(`INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, 'npm run embed')`, [t.orgId, doc.documentId, doc.title]);
          for (const [i, p] of passages.entries()) {
            await db.query(`INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)`, [
              t.orgId, doc.documentId, p.line, p.content, toSqlVector(vectors[i]),
            ]);
          }
          await db.query("COMMIT");
        } catch (err) {
          await db.query("ROLLBACK");
          throw err;
        }
        console.log(`  ${doc.documentId}: ${passages.length} passages`);
      }

      const { rows } = await db.query<{ name: string }>(`SELECT name FROM products WHERE org_id = $1`, [t.orgId]);
      const known = rows.map((r) => r.name).filter((n) => PRODUCT_DESCRIPTIONS[n]);
      const vectors = await embedder.embed(known.map((n) => `${n}: ${PRODUCT_DESCRIPTIONS[n]}`));
      for (const [i, name] of known.entries()) {
        await db.query(`UPDATE products SET description = $3, description_embedding = $4::vector WHERE org_id = $1 AND name = $2`, [
          t.orgId, name, PRODUCT_DESCRIPTIONS[name], toSqlVector(vectors[i]),
        ]);
      }
      console.log(`  products: ${known.length} of ${rows.length} described and embedded`);
    } finally {
      await db.end();
    }
  }
} finally {
  await embedder.dispose();
}
