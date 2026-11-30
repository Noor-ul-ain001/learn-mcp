// Har tenant database par wahi numbered migrations (TENANCY.md): shared database aur har enterprise database.
// .env (ya shell) mein har database ka owner URL ek aisi variable mein jis ka naam _OWNER_DATABASE_URL par khatam ho:
//   OWNER_DATABASE_URL             -> shared database
//   ENTERPRISE_OWNER_DATABASE_URL  -> enterprise company ka apna database
// Naya enterprise tenant = nayi variable, script khud utha leti hai. Har database scripts/migrate.ts se,
// alag process mein, taake ek database ka fail hona baaqi ko na chhupaye.
//
//   npm run migrate:all
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const targets = Object.entries(process.env)
  .filter(([name, value]) => name.endsWith("OWNER_DATABASE_URL") && !name.startsWith("TEST_") && value)
  .sort(([a], [b]) => (a === "OWNER_DATABASE_URL" ? -1 : b === "OWNER_DATABASE_URL" ? 1 : a.localeCompare(b)));

if (targets.length === 0) {
  console.error("No *_OWNER_DATABASE_URL variables found. Add them to .env.");
  process.exit(1);
}

const failed: string[] = [];
for (const [name, url] of targets) {
  console.log(`\n=== ${name} ===`);
  const run = spawnSync(process.execPath, [join(import.meta.dirname, "migrate.ts")], {
    stdio: "inherit",
    env: { ...process.env, OWNER_DATABASE_URL: url },
  });
  if (run.status !== 0) failed.push(name);
}

console.log(failed.length ? `\nFAILED on: ${failed.join(", ")}` : `\nAll ${targets.length} tenant database(s) are up to date.`);
process.exitCode = failed.length ? 1 : 0;
