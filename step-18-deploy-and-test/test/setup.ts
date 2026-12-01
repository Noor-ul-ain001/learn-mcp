import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Auth tables (user, session, member, oauthClient, ...) test D1 mein banao.
await applyD1Migrations(env.AUTH_DB, (env as unknown as { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] }).TEST_MIGRATIONS);
