// Test-only bindings added in vitest.config.ts.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    TEST_OWNER_DATABASE_URL: string;
    TEST_ENTERPRISE_OWNER_DATABASE_URL: string;
  }
}

// The sample policies, imported as text by test/retrieval/policies.ts.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
