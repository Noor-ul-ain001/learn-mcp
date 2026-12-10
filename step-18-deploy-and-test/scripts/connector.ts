// Gives the connector role (stockroom_app, made by migration 0006) a new
// random password in ONE tenant database, then puts its connection string
// where it is needed, without ever printing it:
//
//   npm run db:connector                  shared dev database: writes
//       CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE to the
//       git-ignored .env, which `wrangler dev` uses for the HYPERDRIVE binding
//   npm run db:connector -- --target=prod shared step-18 database: creates
//       the Hyperdrive config learn-mcp-step-18 with query caching off, and
//       prints its id for wrangler.jsonc
//   add --tenant=enterprise for a dedicated company's database: the binding
//       is TENANT_DB_ENTERPRISE and the config learn-mcp-step-18-tenant-enterprise
//   add --all to do every tenant database in one run
//
// A Postgres role belongs to the whole server, not to one database. Two
// databases on the same Neon branch (the shared one and stockroom_enterprise
// here) therefore share ONE stockroom_app and one password: setting a new one
// for the second would break the first database's Hyperdrive config. So this
// script sets the password once per server and gives every database on it the
// same one, and --all is the way to set them up together. A dedicated company
// in its own Neon project has its own server, role and password.
//
// Run the migrations on the branch first. Setting a new password breaks any
// Hyperdrive config that still holds the old one, so to change the production
// password later, update the config (`wrangler hyperdrive update`) instead of
// running this with --target=prod again.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { connect, databaseTargets, databaseUrl, describeTarget, selectedTarget, target, type DatabaseTarget } from "./db.ts";

const ROLE = "stockroom_app";
const dbs: DatabaseTarget[] = process.argv.includes("--all") ? databaseTargets() : [selectedTarget()];
const hostOf = (db: DatabaseTarget) => new URL(databaseUrl(db)).hostname.replace("-pooler.", ".");

/** Sets a new random password for the connector role on one server; returns it. */
async function newPassword(db: DatabaseTarget): Promise<string> {
  const client = await connect(db);
  try {
    const exists = await client.query("select 1 from pg_roles where rolname = $1", [ROLE]);
    if (exists.rowCount === 0) throw new Error(`Role ${ROLE} doesn't exist yet. Run the migrations on this branch first.`);
    // 192 random bits, URL-safe, so it needs no escaping inside a URL.
    const password = randomBytes(24).toString("base64url");
    // ALTER ROLE can't take a $1 parameter, so the value is escaped as a literal.
    await client.query(`alter role ${ROLE} password ${client.escapeLiteral(password)}`);
    console.log(`Set a new password for ${ROLE} on ${hostOf(db)}.`);
    return password;
  } finally {
    await client.end();
  }
}

/** The connector's connection string for one database. */
function connectorUrlFor(db: DatabaseTarget, password: string): string {
  // Same server and database as the owner, but the connector role, and Neon's
  // direct host rather than its -pooler host: Hyperdrive does the pooling.
  const url = new URL(databaseUrl(db));
  url.username = ROLE;
  url.password = password;
  url.hostname = hostOf(db);
  url.search = "?sslmode=require";
  return url.toString();
}

const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));

/** Creates a Hyperdrive config (caching off) and prints its id; never prints the string. */
function createHyperdrive(db: DatabaseTarget, connectorUrl: string): void {
  // Step 18: each environment has its own configs (learn-mcp-step-18 for production, learn-mcp-step-18-staging for staging).
  const base = target === "staging" ? "learn-mcp-step-18-staging" : "learn-mcp-step-18";
  const name = db.name === "shared" ? base : `${base}-tenant-${db.name.replaceAll("_", "-")}`;
  let output: string;
  try {
    // Wrangler's own entry file, run with this Node, so the connection string
    // passes as one argument and never through a shell or the screen.
    output = execFileSync(
      process.execPath,
      [wrangler, "hyperdrive", "create", name, `--connection-string=${connectorUrl}`, "--caching-disabled"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    // Node's error message repeats the whole command line, password included,
    // so print only what Wrangler said, never the error itself.
    const said = String((error as { stderr?: unknown }).stderr ?? "").replaceAll(connectorUrl, "<connection string>");
    console.error(`Wrangler couldn't create the Hyperdrive config ${name}:\n${said}`);
    process.exit(1);
  }
  const id = /"id":\s*"([0-9a-f]{32})"/.exec(output)?.[1] ?? /\b([0-9a-f]{32})\b/.exec(output)?.[1];
  console.log(
    id
      ? `Created Hyperdrive ${name} (caching off). Put this id in wrangler.jsonc on the ${db.binding} binding: ${id}`
      : `Created ${name}, but couldn't find its id in Wrangler's output. Run: npx wrangler hyperdrive list`,
  );
}

// One password per server, shared by every database on it.
const passwords = new Map<string, string>();
for (const db of dbs) {
  console.log(`Database: ${describeTarget(db)}`);
  const host = hostOf(db);
  if (!passwords.has(host)) passwords.set(host, await newPassword(db));
  const connectorUrl = connectorUrlFor(db, passwords.get(host)!);

  if (target === "dev") {
    const key = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${db.binding}`;
    const envFile = fileURLToPath(new URL("../.env", import.meta.url));
    const lines = existsSync(envFile) ? readFileSync(envFile, "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith(`${key}=`)) : [];
    lines.push(`${key}=${connectorUrl}`);
    writeFileSync(envFile, `${lines.join("\n")}\n`);
    console.log(`Wrote ${key} to .env (git-ignored). npm run dev now reaches the ${db.name} database through ${db.binding} as ${ROLE}.`);
  } else {
    createHyperdrive(db, connectorUrl);
  }
}
