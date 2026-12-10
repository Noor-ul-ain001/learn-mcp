// Used only by Better Auth's CLI (`npx auth generate`) to work out which
// tables and columns the plugins need. It is never bundled into the Worker.
//
// The CLI runs in Node, where there is no D1 binding. D1 speaks SQLite, so we
// hand the CLI an empty in-memory SQLite database (Node's built-in
// node:sqlite): it compares the plugins' schema with that empty database and
// writes the SQL to create everything. The URL and secret are placeholders:
// nothing is signed or stored.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { authOptions } from "./src/auth";

const options = authOptions({
  AUTH_DB: undefined as unknown as D1Database, // replaced just below
  BETTER_AUTH_URL: "http://localhost:8787",
  BETTER_AUTH_SECRET: "schema-generation-only-not-a-real-secret-000000",
});

export const auth = betterAuth({ ...options, database: new DatabaseSync(":memory:") });
