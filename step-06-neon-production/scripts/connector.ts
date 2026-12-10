// Gives the connector role (stockroom_app, made by migration 0006) a new
// random password, then puts its connection string where it is needed,
// without ever printing it:
//
//   npm run db:connector                  dev branch: writes
//       CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE to the
//       git-ignored .env, which `wrangler dev` uses for the HYPERDRIVE binding
//   npm run db:connector -- --target=prod step-06 branch: creates the
//       Hyperdrive config learn-mcp-step-06 with query caching off, and
//       prints its id for wrangler.jsonc
//
// Run the migrations on the branch first. Setting a new password breaks any
// Hyperdrive config that still holds the old one, so to change the production
// password later, update the config (`wrangler hyperdrive update`) instead of
// running this with --target=prod again.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { connect, databaseUrl, describeTarget, target } from "./db.ts";

const ROLE = "stockroom_app";
const HYPERDRIVE_NAME = "learn-mcp-step-06";
const LOCAL_KEY = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

const client = await connect();
let connectorUrl: string;
try {
  console.log(`Database: ${describeTarget()}`);
  const exists = await client.query("select 1 from pg_roles where rolname = $1", [ROLE]);
  if (exists.rowCount === 0) throw new Error(`Role ${ROLE} doesn't exist yet. Run the migrations on this branch first.`);

  // 192 random bits, URL-safe, so it needs no escaping inside a URL.
  const password = randomBytes(24).toString("base64url");
  // ALTER ROLE can't take a $1 parameter, so the value is escaped as a literal.
  await client.query(`alter role ${ROLE} password ${client.escapeLiteral(password)}`);

  // Same branch and database as the owner, but the connector role, and Neon's
  // direct host rather than its -pooler host: Hyperdrive does the pooling.
  const url = new URL(databaseUrl());
  url.username = ROLE;
  url.password = password;
  url.hostname = url.hostname.replace("-pooler.", ".");
  url.search = "?sslmode=require";
  connectorUrl = url.toString();
  console.log(`Set a new password for ${ROLE}.`);
} finally {
  await client.end();
}

if (target === "dev") {
  const envFile = fileURLToPath(new URL("../.env", import.meta.url));
  const lines = existsSync(envFile) ? readFileSync(envFile, "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith(`${LOCAL_KEY}=`)) : [];
  lines.push(`${LOCAL_KEY}=${connectorUrl}`);
  writeFileSync(envFile, `${lines.join("\n")}\n`);
  console.log(`Wrote ${LOCAL_KEY} to .env (git-ignored). npm run dev now reaches the dev branch as ${ROLE}.`);
} else {
  // Wrangler's own entry file, run with this Node, so the connection string
  // passes as one argument and never through a shell or the screen.
  const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  let output: string;
  try {
    output = execFileSync(
      process.execPath,
      [wrangler, "hyperdrive", "create", HYPERDRIVE_NAME, `--connection-string=${connectorUrl}`, "--caching-disabled"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    // Node's error message repeats the whole command line, password included,
    // so print only what Wrangler said, never the error itself.
    const said = String((error as { stderr?: unknown }).stderr ?? "").replaceAll(connectorUrl, "<connection string>");
    console.error(`Wrangler couldn't create the Hyperdrive config:
${said}`);
    process.exit(1);
  }
  const id = /"id":\s*"([0-9a-f]{32})"/.exec(output)?.[1] ?? /\b([0-9a-f]{32})\b/.exec(output)?.[1];
  console.log(
    id
      ? `Created Hyperdrive ${HYPERDRIVE_NAME} (caching off). Put this id in wrangler.jsonc under "hyperdrive": ${id}`
      : "Created the Hyperdrive config, but couldn't find its id in Wrangler's output. Run: npx wrangler hyperdrive list",
  );
}
