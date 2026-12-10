// Applies db/migrations/NNNN_name.sql in order and records each one in
// public.schema_migrations, so a file runs once per database.
//
//   npm run db:migrate                     the shared database (dev)
//   npm run db:migrate -- --tenant=enterprise   one dedicated database
//   npm run db:migrate -- --all            EVERY tenant database: the shared one
//                                          and each dedicated one in .env.owner
//   add --target=prod for production, --status to list without applying
//
// Every tenant database gets the same files in the same order, so a tool
// never needs to know which tier it is running against. --all stops at the
// first database that fails, so you fix it before the others move ahead.
//
// Each file runs in its own transaction: if any statement fails, nothing from
// that file is kept and the runner stops. An advisory lock stops two runners
// from applying the same file to the same database at the same time.

import { readdirSync, readFileSync } from "node:fs";
import { connect, databaseTargets, describeTarget, selectedTarget, type DatabaseTarget } from "./db.ts";

const MIGRATIONS = new URL("../db/migrations/", import.meta.url);
const LOCK_ID = 5_050_505; // any fixed number; shared by every runner of this project

const statusOnly = process.argv.includes("--status");
const all = process.argv.includes("--all");

const files = readdirSync(MIGRATIONS)
  .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
  .sort();

/** Applies pending files to one database. Returns false if one failed. */
async function migrate(db: DatabaseTarget): Promise<boolean> {
  const client = await connect(db);
  try {
    console.log(`Database: ${describeTarget(db)}`);
    await client.query("select pg_advisory_lock($1)", [LOCK_ID]);
    await client.query(`
      create table if not exists public.schema_migrations (
        filename   text primary key,
        applied_at timestamptz not null default now()
      )`);

    const applied = new Set(
      (await client.query<{ filename: string }>("select filename from public.schema_migrations")).rows.map((row) => row.filename),
    );
    const pending = files.filter((name) => !applied.has(name));

    for (const name of files) console.log(`${applied.has(name) ? "applied" : "pending"}  ${name}`);
    if (statusOnly || pending.length === 0) {
      console.log(pending.length === 0 ? "Nothing to apply." : `${pending.length} pending.`);
      return true;
    }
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
        return false;
      }
    }
    return true;
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    await client.end();
  }
}

const dbs = all ? databaseTargets() : [selectedTarget()];
for (const db of dbs) {
  if (!(await migrate(db))) {
    process.exitCode = 1;
    if (dbs.length > 1) console.error(`Stopped: the databases after ${db.name} were not migrated.`);
    break;
  }
}
if (all && process.exitCode !== 1) console.log(`All ${dbs.length} tenant database(s) are up to date.`);
