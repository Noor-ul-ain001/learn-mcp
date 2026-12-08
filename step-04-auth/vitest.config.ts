import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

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
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Fixed test values, so tests never depend on your .dev.vars.
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0000",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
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
