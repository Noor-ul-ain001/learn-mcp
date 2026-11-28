// Ek .sql file ki har statement alag chalata hai aur har ek ka result dikhata hai.
// Error par rukta nahi (taake "yeh fail hona chahiye" wali queries bhi dikh sakein).
//   npm run sql -- db/queries/anomalies.sql
import { readFile } from "node:fs/promises";
import pg from "pg";

const file = process.argv[2];
if (!file || !process.env.DATABASE_URL) {
  console.error("Usage: npm run sql -- <file.sql>   (DATABASE_URL from .dev.vars)");
  process.exit(1);
}

// Sirf hamari apni seedhi files ke liye: statements ";" + line end par khatam hoti hain.
const statements = (await readFile(file, "utf8"))
  .split(/;\s*(?:\r?\n|$)/)
  .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
  .filter(Boolean);

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
console.log(`Database host: ${new URL(process.env.DATABASE_URL).hostname}\n`);
try {
  for (const sql of statements) {
    console.log(`> ${sql.replace(/\s+/g, " ")}`);
    try {
      const res = await db.query(sql);
      if (res.rows.length) console.table(res.rows);
      else console.log(`  ${res.command} ${res.rowCount ?? ""}`);
    } catch (err) {
      console.log(`  ERROR: ${(err as Error).message}`);
    }
    console.log();
  }
} finally {
  await db.end();
}
