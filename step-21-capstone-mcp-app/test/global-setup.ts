// Runs once in Node before any test file: starts a real Postgres for the
// tests (PGlite, Postgres compiled to WebAssembly, behind a socket server) and
// applies db/migrations with the same runner you use for Neon. Tests then hit
// real SQL, so a wrong query fails here and not in front of a client.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { TEST_DATABASE_PORT, TEST_DATABASE_URL } from "./database-url";

export default async function setup(): Promise<() => Promise<void>> {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port: TEST_DATABASE_PORT, maxConnections: 32 });
  await server.start();

  // Async on purpose: this process also serves the database, so a blocking
  // call here would leave the runner waiting on a server that can't answer.
  // DB_ENV_ONLY stops the runner reading .env.owner, so it can't reach Neon.
  const { stdout } = await promisify(execFile)(process.execPath, ["scripts/migrate.ts"], {
    env: { ...process.env, DB_ENV_ONLY: "1", DATABASE_URL: TEST_DATABASE_URL },
  });
  if (!/done {5}0004/.test(stdout)) throw new Error(`Test migrations did not finish:\n${stdout}`);

  return async () => {
    await server.stop();
    await db.close();
  };
}
