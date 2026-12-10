// Runs once in Node before any test file: starts two real Postgres databases
// for the tests (PGlite, Postgres compiled to WebAssembly, behind a socket
// server), one shared and one dedicated, and applies db/migrations to BOTH
// with the same runner and the same --all flag you use for Neon. Tests then
// hit real SQL, so a wrong query fails here and not in front of a client.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { TEST_DATABASE_PORT, TEST_DATABASE_URL, TEST_ENTERPRISE_DATABASE_PORT, TEST_ENTERPRISE_DATABASE_URL } from "./database-url";

async function startDatabase(port: number) {
  // pgvector, as on Neon (migration 0009 runs CREATE EXTENSION vector).
  const db = await PGlite.create({ extensions: { vector } });
  const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port, maxConnections: 32 });
  await server.start();
  return async () => {
    await server.stop();
    await db.close();
  };
}

export default async function setup(): Promise<() => Promise<void>> {
  const stops = [await startDatabase(TEST_DATABASE_PORT), await startDatabase(TEST_ENTERPRISE_DATABASE_PORT)];

  // Async on purpose: this process also serves the databases, so a blocking
  // call here would leave the runner waiting on a server that can't answer.
  // Only the two test databases are visible to the runner: DB_ENV_ONLY stops
  // it reading .env.owner, so --all can't find (and migrate) a Neon database.
  const { stdout } = await promisify(execFile)(process.execPath, ["scripts/migrate.ts", "--all"], {
    env: { ...process.env, DB_ENV_ONLY: "1", DATABASE_URL: TEST_DATABASE_URL, TENANT_ENTERPRISE_DATABASE_URL: TEST_ENTERPRISE_DATABASE_URL },
  });
  if ((stdout.match(/done {5}0013/g) ?? []).length !== 2) throw new Error(`Test migrations did not finish on both databases:\n${stdout}`);

  // Embed the demo products with the test embedder, on both databases, with
  // the same script you run against Neon (where it uses bge-m3). The seed
  // then copies the descriptions and embeddings into each test company.
  const embedded = await promisify(execFile)(process.execPath, ["scripts/embed.ts", "--products", "--all", "--embedder=test"], {
    env: { ...process.env, DB_ENV_ONLY: "1", DATABASE_URL: TEST_DATABASE_URL, TENANT_ENTERPRISE_DATABASE_URL: TEST_ENTERPRISE_DATABASE_URL },
  });
  if ((embedded.stdout.match(/products: 13 descriptions embedded/g) ?? []).length !== 2) throw new Error(`Test embeddings failed:\n${embedded.stdout}`);

  return async () => {
    for (const stop of stops) await stop();
  };
}
