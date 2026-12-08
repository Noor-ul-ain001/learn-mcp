// Applies db/migrations/NNNN_name.sql in order and records each one in
// public.schema_migrations, so a file runs once per database.
//
//   npm run db:migrate            apply every file not yet applied
//   npm run db:migrate -- --status   list applied and pending files only
//
// Each file runs in its own transaction: if any statement fails, nothing from
// that file is kept and the runner stops. An advisory lock stops two runners
// from applying the same file at the same time.

import { readdirSync, readFileSync } from "node:fs";
import { connect, describeTarget } from "./db.ts";

const MIGRATIONS = new URL("../db/migrations/", import.meta.url);
const LOCK_ID = 5_050_505; // any fixed number; shared by every runner of this project

const statusOnly = process.argv.includes("--status");

const files = readdirSync(MIGRATIONS)
  .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
  .sort();

const client = await connect();
try {
  console.log(`Database: ${describeTarget()}`);
  await client.query("select pg_advisory_lock($1)", [LOCK_ID]);
  await client.query(`
    create table if not exists public.schema_migrations (
      filename   text primary key,
      applied_at timestamptz not null default now()
    )`);

  const applied = new Set(
    (await client.query<{ filename: string }>("select filename from public.schema_migrations")).rows.map(
      (row) => row.filename,
    ),
  );
  const pending = files.filter((name) => !applied.has(name));

  for (const name of files) console.log(`${applied.has(name) ? "applied" : "pending"}  ${name}`);
  if (statusOnly || pending.length === 0) {
    console.log(pending.length === 0 ? "Nothing to apply." : `${pending.length} pending.`);
  } else {
    for (const name of pending) {
      const sql = readFileSync(new URL(name, MIGRATIONS), "utf8");
      try {
        await client.query("begin");
        await client.query(sql);
        await client.query("insert into public.schema_migrations (filename) values ($1)", [name]);
        await client.query("commit");
        console.log(`done     ${name}`);
      } catch (err) {
        await client.query("rollback");
        console.error(`FAILED   ${name}: ${(err as Error).message}`);
        console.error("Nothing from this file was kept. Fix it and run again.");
        process.exitCode = 1;
        break;
      }
    }
  }
} finally {
  await client.query("select pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
  await client.end();
}
