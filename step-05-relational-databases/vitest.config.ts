import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { builtinModules } from "node:module";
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
    test: {
      setupFiles: ["./test/setup.ts"],
      // Kuch tests Neon tak network par jaate hain (har query ek round trip), is liye 5 second kam hain.
      testTimeout: 30_000,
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
