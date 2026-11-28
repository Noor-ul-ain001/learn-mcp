import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests asli Workers runtime (workerd) ke andar chalte hain, wrangler.jsonc ki settings ke saath.
// D1 migrations har test run se pehle lagti hain (test/setup.ts), aur test ke liye apne vars.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            BASE_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-secret-only-for-vitest-0123456789abcdef",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/setup.ts"] },
  };
});
