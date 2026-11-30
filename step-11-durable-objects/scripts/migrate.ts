// Chhota migration runner: db/migrations/ ki numbered .sql files ko order mein chalata hai,
// har file ek transaction mein, aur schema_migrations table mein likhta hai ke kaun si chal chuki hai.
// Is tarah har Neon branch par schema bilkul ek jaisa banta hai, aur koi file do dafa nahi chalti.
//
//   npm run migrate                          -> .env ka OWNER_DATABASE_URL (dev branch, owner role)
//   OWNER_DATABASE_URL=postgres://... npm run migrate  -> koi aur branch (shell ka value .env se pehle aata hai)
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

const url = process.env.OWNER_DATABASE_URL;
if (!url) {
  console.error("OWNER_DATABASE_URL is not set. Add it to .env or the shell.");
  process.exit(1);
}

const dir = join(import.meta.dirname, "..", "db", "migrations");
const files = (await readdir(dir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();

const db = new pg.Client({ connectionString: url });
await db.connect();
// Kis branch par chal raha hai, yeh dikhana zaroori hai, taake ghalti se production par na chale.
console.log(`Database: ${new URL(url).hostname}${new URL(url).pathname}`);

try {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename   text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const done = new Set((await db.query<{ filename: string }>("SELECT filename FROM schema_migrations")).rows.map((r) => r.filename));

  let applied = 0;
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = await readFile(join(dir, file), "utf8");
    // Poori file ek transaction: beech mein error aaye to kuch bhi aadha nahi bachta.
    await db.query("BEGIN");
    try {
      await db.query(sql);
      await db.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
      await db.query("COMMIT");
      console.log(`applied  ${file}`);
      applied++;
    } catch (err) {
      await db.query("ROLLBACK");
      console.error(`FAILED   ${file}: ${(err as Error).message}`);
      process.exitCode = 1;
      break;
    }
  }
  console.log(applied ? `${applied} migration(s) applied.` : "Nothing to apply: database is up to date.");
} finally {
  await db.end();
}
