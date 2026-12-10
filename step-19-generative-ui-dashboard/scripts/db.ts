// Shared by the migration, seed and connector scripts. These run on your
// computer with Node, not in the Worker, and use Neon OWNER connection
// strings, which may create tables. The Worker never sees them: it reaches
// every database through Hyperdrive as the connector role (db/migrations/0006).
//
// The owner strings live in .env.owner (git-ignored), not .dev.vars: every
// line of .dev.vars becomes a Worker binding under `wrangler dev`, and the
// Worker must never hold a connection string.
//
// Three targets, and one database per tenant tier in each (TENANCY.md):
//
//   dev (default)        DATABASE_URL                          shared database, step-19-dev branch
//                        TENANT_<NAME>_DATABASE_URL            a dedicated company's dev database
//   staging (--target=staging) STAGING_DATABASE_URL             shared database, step-19-staging branch
//                        STAGING_TENANT_<NAME>_DATABASE_URL    a dedicated company's staging database
//   prod (--target=prod) PROD_DATABASE_URL                     shared database, step-19 branch
//                        PROD_TENANT_<NAME>_DATABASE_URL       a dedicated company's database
//
// <NAME> is upper case (ENTERPRISE). Its Hyperdrive binding in wrangler.jsonc
// is TENANT_DB_<NAME>. Pick one database with --tenant=<name> (default: the
// shared one), or every database with --all where a script supports it.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const stepDir = fileURLToPath(new URL("..", import.meta.url));

/** --target=prod or --target=staging; "dev" without one. Step 18: staging and production never share a database. */
export const target: "dev" | "staging" | "prod" = process.argv.includes("--target=prod") ? "prod" : process.argv.includes("--target=staging") ? "staging" : "dev";

/** The variable prefix for this target: PROD_, STAGING_ or none. */
export const targetPrefix = target === "dev" ? "" : `${target.toUpperCase()}_`;

export interface DatabaseTarget {
  /** "shared", or the dedicated tenant's name in lower case. */
  name: string;
  /** The variable its owner connection string is read from. */
  key: string;
  /** The Worker binding that reaches it: HYPERDRIVE or TENANT_DB_<NAME>. */
  binding: string;
}

/**
 * Every variable from the environment and .env.owner (the environment wins).
 * With DB_ENV_ONLY=1 (the tests) .env.owner is not read at all, so a test run
 * can never reach one of your Neon databases.
 */
function allVars(): Record<string, string> {
  const vars: Record<string, string> = {};
  if (process.env.DB_ENV_ONLY !== "1") try {
    for (const line of readFileSync(new URL("../.env.owner", import.meta.url), "utf8").split(/\r?\n/)) {
      const match = /^([A-Z0-9_]+)=(.+)$/.exec(line.trim());
      if (match) vars[match[1]!] = match[2]!.trim();
    }
  } catch {
    // No .env.owner: only the environment.
  }
  for (const [key, value] of Object.entries(process.env)) if (value && /^[A-Z0-9_]+$/.test(key)) vars[key] = value;
  return vars;
}

/** One variable from the environment or .env.owner, such as WORKERS_AI_API_TOKEN. */
export function ownerVar(key: string): string | undefined {
  return allVars()[key];
}

/** The shared database and every dedicated one configured for this target. */
export function databaseTargets(): DatabaseTarget[] {
  const prefix = targetPrefix;
  const vars = allVars();
  const dedicated = Object.keys(vars)
    .map((key) => new RegExp(`^${prefix}TENANT_([A-Z0-9_]+)_DATABASE_URL$`).exec(key))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ name: m[1]!.toLowerCase(), key: m[0], binding: `TENANT_DB_${m[1]!}` }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [{ name: "shared", key: `${prefix}DATABASE_URL`, binding: "HYPERDRIVE" }, ...dedicated];
}

/** The database named by --tenant=<name>, or the shared one. */
export function selectedTarget(): DatabaseTarget {
  const wanted = process.argv.find((a) => a.startsWith("--tenant="))?.slice("--tenant=".length).toLowerCase() ?? "shared";
  const found = databaseTargets().find((t) => t.name === wanted);
  if (!found) {
    const prefix = targetPrefix;
    throw new Error(`No database "${wanted}" for ${target}. Add ${prefix}TENANT_${wanted.toUpperCase()}_DATABASE_URL to ${stepDir}.env.owner.`);
  }
  return found;
}

/** The owner connection string of a database (the shared one by default). */
export function databaseUrl(db: DatabaseTarget = selectedTarget()): string {
  const value = allVars()[db.key];
  if (!value) throw new Error(`${db.key} is not set. Put it in ${stepDir}.env.owner or the environment.`);
  return value;
}

/** A connected client. The error listener logs a dropped connection instead of crashing. */
export async function connect(db: DatabaseTarget = selectedTarget()): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: databaseUrl(db) });
  client.on("error", (err) => console.error("Postgres connection error:", err.message));
  await client.connect();
  return client;
}

/** Target, database name, host and path only, so logs never show the password. */
export function describeTarget(db: DatabaseTarget = selectedTarget()): string {
  const url = new URL(databaseUrl(db));
  return `${target} ${db.name}: ${url.hostname}${url.pathname}`;
}
