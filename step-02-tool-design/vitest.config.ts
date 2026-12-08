import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc the Worker deploys with.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    // Each test file starts its own Workers runtime, and the first request
    // compiles the Worker. With several files starting at once that can take
    // longer than Vitest's default 5 seconds on a slower machine.
    testTimeout: 30_000,
  },
});
