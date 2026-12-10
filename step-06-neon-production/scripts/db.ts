// Shared by the migration, seed and connector scripts. These run on your
// computer with Node, not in the Worker, and use the Neon OWNER connection
// string, which may create tables. The Worker never sees it: it reaches Neon
// through Hyperdrive as the connector role (db/migrations/0006).
//
// The owner strings live in .env.owner (git-ignored), not .dev.vars: every
// line of .dev.vars becomes a Worker binding under `wrangler dev`, and the
// Worker must never hold a connection string. Two branches, two keys:
//   DATABASE_URL        the owner on the step-06-dev branch (the default)
//   PROD_DATABASE_URL   the owner on the step-06 branch, chosen with --target=prod

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const stepDir = fileURLToPath(new URL("..", import.meta.url));

/** "prod" when the command line has --target=prod, else "dev". */
export const target: "dev" | "prod" = process.argv.includes("--target=prod") ? "prod" : "dev";

const KEY = target === "prod" ? "PROD_DATABASE_URL" : "DATABASE_URL";

/** The owner connection string for the target branch: from the environment, else from .env.owner. */
export function databaseUrl(): string {
  if (process.env[KEY]) return process.env[KEY];
  let vars = "";
  try {
    vars = readFileSync(new URL("../.env.owner", import.meta.url), "utf8");
  } catch {
    // No .env.owner: fall through to the error below.
  }
  const match = new RegExp(`^${KEY}=(.+)$`, "m").exec(vars);
  if (!match?.[1]) {
    throw new Error(`${KEY} is not set. Put it in ${stepDir}.env.owner or the environment.`);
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

/** Target, host and database name only, so logs never show the password. */
export function describeTarget(): string {
  const url = new URL(databaseUrl());
  return `${target}: ${url.hostname}${url.pathname}`;
}
