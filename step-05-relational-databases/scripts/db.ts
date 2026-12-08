// Shared by the migration runner and the seed script. These run on your
// computer with Node, not in the Worker, and use the Neon owner connection
// string, which may create tables. The Worker gets its own connection later.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const stepDir = fileURLToPath(new URL("..", import.meta.url));

/** DATABASE_URL from the environment, else from this step's .dev.vars. */
export function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  let vars = "";
  try {
    vars = readFileSync(new URL("../.dev.vars", import.meta.url), "utf8");
  } catch {
    // No .dev.vars: fall through to the error below.
  }
  const match = /^DATABASE_URL=(.+)$/m.exec(vars);
  if (!match?.[1]) {
    throw new Error(`DATABASE_URL is not set. Put it in ${stepDir}.dev.vars or the environment.`);
  }
  return match[1].trim();
}

/** A connected client. The error listener logs a dropped connection instead of crashing. */
export async function connect(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: databaseUrl() });
  client.on("error", (err) => console.error("Postgres connection error:", err.message));
  await client.connect();
  return client;
}

/** Host and database name only, so logs never show the password. */
export function describeTarget(): string {
  const url = new URL(databaseUrl());
  return `${url.hostname}${url.pathname}`;
}
