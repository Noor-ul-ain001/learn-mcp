// Sirf schema/migration banane ke liye (npx auth generate). Worker mein use nahi hota.
// Wahi plugins jo src/auth.ts mein hain, lekin D1 ki jagah ek khali in-memory SQLite.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "../src/auth";

export const auth = createAuth({
  db: new DatabaseSync(":memory:") as unknown as D1Database,
  baseURL: "http://localhost:8787",
  secret: "cli-only-secret-not-used-at-runtime-000000",
});
