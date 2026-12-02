import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";

// Tests asli Workers runtime (workerd) ke andar chalte hain, wrangler.jsonc ki settings ke saath (staging env nahi).
// .env (git-ignored) mein do Neon URLs, dono supplyloop ki "dev" branch par:
//   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE -> Worker ka HYPERDRIVE (supplyloop_app, RLS ke neeche)
//   OWNER_DATABASE_URL -> sirf test setup/cleanup (owner role), Worker ko kabhi nahi milta
process.loadEnvFile(".env");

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
            CONFIRM_SECRET: "test-confirm-secret-only-for-vitest-0123456789",
            TEST_MIGRATIONS: migrations,
            TEST_OWNER_DATABASE_URL: process.env.OWNER_DATABASE_URL!,
          },
          hyperdrives: { HYPERDRIVE: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE! },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      testTimeout: 60_000,
      hookTimeout: 120_000,
      // pg CommonJS hai: Workers runtime mein chalane se pehle vitest use bundle karta hai.
      deps: {
        optimizer: {
          ssr: { enabled: true, include: ["pg"], rolldownOptions: { platform: "node", external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)] } },
        },
      },
    },
  };
});
