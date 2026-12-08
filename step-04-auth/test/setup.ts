import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { signUpAndConnect } from "./auth-flow";
import { useSignedInUser } from "./mcp-client";

// Runs before each test file, which gets its own empty local D1.

// 1. Create Better Auth's tables (users, sessions, companies, OAuth clients
//    and tokens). applyD1Migrations skips migrations already applied.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);

// 2. Sign a user in through the real OAuth flow, and send their access token
//    with every request the tests make to /mcp.
const user = await signUpAndConnect();
useSignedInUser(user);
