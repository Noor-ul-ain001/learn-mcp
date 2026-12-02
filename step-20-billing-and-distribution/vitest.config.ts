import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";

// Tests asli Workers runtime (workerd) ke andar chalte hain, wrangler.jsonc ki settings ke saath.
// D1 migrations har test run se pehle lagti hain (test/setup.ts), aur test ke liye apne vars.
// .env (git-ignored) mein do Neon URLs hain, dono step-10-dev branch par:
//   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE -> Worker ka HYPERDRIVE (connector role, RLS ke neeche)
//   OWNER_DATABASE_URL -> sirf test setup/cleanup ke liye (owner role), Worker ko kabhi nahi milta
process.loadEnvFile(".env");

// "--mode app-layer": Worker ka HYPERDRIVE owner role (BYPASSRLS) ko milta hai, taake data matrix sirf
// hamare code ki WHERE org_id = $1 ko parkhe, RLS ke baghair (test/data-matrix.test.ts dekhein).
export default defineConfig(async ({ mode }) => {
  const appLayer = mode === "app-layer";
  const hyperdriveUrl = appLayer ? process.env.OWNER_DATABASE_URL! : process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE!;
  // Step 7: enterprise company ka apna database (stockroom_enterprise), isi tarah connector ya owner role.
  const enterpriseUrl = appLayer
    ? process.env.ENTERPRISE_OWNER_DATABASE_URL!
    : process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_ENTERPRISE!;
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            BASE_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-secret-only-for-vitest-0123456789abcdef",
            // Step 16: confirmations (sealed requestState) ka HMAC key, sirf tests ke liye.
            CONFIRM_SECRET: "test-confirm-secret-only-for-vitest-0123456789",
            // Step 20: Stripe, sirf tests ke liye (asli Stripe tak koi call nahi; tests fetch ko mock karte hain).
            STRIPE_SECRET_KEY: "sk_test_vitest_only",
            STRIPE_WEBHOOK_SECRET: "whsec_vitest_only_0123456789",
            TEST_MIGRATIONS: migrations,
            // Step 8: tests mein offline, deterministic embedder (network ya Workers AI ke baghair).
            EMBEDDER: "test",
            TEST_OWNER_DATABASE_URL: process.env.OWNER_DATABASE_URL!,
            TEST_ENTERPRISE_OWNER_DATABASE_URL: process.env.ENTERPRISE_OWNER_DATABASE_URL!,
          },
          hyperdrives: { HYPERDRIVE: hyperdriveUrl, TENANT_DB_ENTERPRISE: enterpriseUrl },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      // Kuch tests Neon tak network par jaate hain (har query ek round trip), is liye 5 second kam hain.
      // Step 7: ab 5 test files ek saath Neon par chalti hain, is liye 30 second kabhi kabhi kam parte the.
      testTimeout: 60_000,
      // pg CommonJS hai: Workers runtime mein chalane se pehle vitest use bundle karta hai.
      // Node built-ins (net, tls, events...) runtime khud deta hai, is liye bundle se bahar.
      deps: {
        optimizer: {
          ssr: { enabled: true, include: ["pg"], rolldownOptions: { platform: "node", external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)] } },
        },
      },
    },
  };
});
