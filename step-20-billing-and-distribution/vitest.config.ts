import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { builtinModules } from "node:module";
import { TEST_DATABASE_URL, TEST_ENTERPRISE_DATABASE_URL } from "./test/database-url.ts";

// Every Node built-in, with and without subpaths (util and util/types).
const NODE_BUILTINS = builtinModules.flatMap((name) => [name, new RegExp(`^${name}/`)]);

// The HYPERDRIVE binding points at the local Postgres from
// test/global-setup.ts, never Neon: the same variable `wrangler dev` reads,
// set here so the tests never depend on your .env. PGlite logs everyone in as
// its superuser, so src/db.ts's SET LOCAL ROLE is what makes each query run as
// the connector role here, as in production.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = TEST_DATABASE_URL;
// The enterprise company's own database: a second, separate local Postgres.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_ENTERPRISE = TEST_ENTERPRISE_DATABASE_URL;

// Runs the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc the Worker deploys with.
export default defineConfig(async () => {
  // The Better Auth schema, read here in Node and applied to each test
  // file's local D1 by test/setup.ts.
  const migrations = await readD1Migrations("./migrations");

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // The AI binding is remote-only. Off here: the tests use the test
        // embedder (EMBEDDER below), so they need no network and no login.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Fixed test values, so tests never depend on your .dev.vars.
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0000",
            CONFIRM_STATE_KEY: "test-only-confirmation-key-not-used-anywhere-0000",
            // The deterministic test embedder (src/retrieval/test-embedder.ts).
            EMBEDDER: "test",
            // Step 20: companies with no billing row run on Team in the tests, so
            // the earlier steps' tests aren't limited; test/billing.test.ts sets
            // each company's plan itself. Stripe is never called: the billing
            // tests stub fetch to api.stripe.com.
            DEFAULT_PLAN: "team",
            STRIPE_SECRET_KEY: "sk_test_only_for_tests_0000000000",
            STRIPE_WEBHOOK_SECRET: "whsec_test_only_for_tests_0000000000",
            // For test helpers that seed data as the owner. The Worker itself
            // never sees a connection string, only the HYPERDRIVE binding.
            TEST_OWNER_DATABASE_URL: TEST_DATABASE_URL,
            TEST_ENTERPRISE_OWNER_DATABASE_URL: TEST_ENTERPRISE_DATABASE_URL,
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/setup.ts"],
      // All files share one test Postgres, and PGlite runs one session for
      // every connection, so two files' transactions could interleave. One
      // file at a time keeps each tool call's transaction its own.
      fileParallelism: false,
      // pg is CommonJS with relative require() calls the Workers test runtime
      // can't resolve on its own; pre-bundling it fixes that (Cloudflare's
      // Vitest known issues: module resolution).
      // Node built-ins stay imports: the Workers runtime provides them.
      deps: {
        optimizer: {
          ssr: {
            enabled: true,
            include: ["pg"],
            rolldownOptions: { external: [/^node:/, /^cloudflare:/, ...NODE_BUILTINS] },
          },
        },
      },
      // Each test file starts its own Workers runtime, and the first request
      // compiles the Worker. With several files starting at once that can take
      // longer than Vitest's default 5 seconds on a slower machine. Step 04
      // adds Better Auth, which makes the bundle (and that first compile) much
      // larger, so the limit is higher than in step 03.
      testTimeout: 120_000,
      hookTimeout: 120_000,
    },
  };
});
