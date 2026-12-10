import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { OAUTH_SCOPES } from "./security/scopes";

// Paths of the pages the OAuth flow sends a browser to. They are served by
// this Worker (src/pages), outside Better Auth's /api/auth base path.
export const SIGN_IN_PAGE = "/sign-in";
export const SELECT_COMPANY_PAGE = "/select-company";
export const CONSENT_PAGE = "/consent";
// Where an invitee accepts an invitation made by invite_member, signed in.
export const ACCEPT_INVITATION_PAGE = "/accept-invitation";

// What tokens can be asked for. openid/profile/email identify the user;
// offline_access lets a client get a refresh token so the user does not sign
// in again every hour. Step 16: stockroom:read and stockroom:write say what
// the client may do on /mcp (src/security/scopes.ts); roles still say what
// the person may do.
const SCOPES = OAUTH_SCOPES;

/** The bindings and variables auth needs from the Worker's env. */
export type AuthEnv = Pick<Env, "AUTH_DB" | "BETTER_AUTH_URL" | "BETTER_AUTH_SECRET">;

/** The URL clients use for the MCP endpoint. Tokens are bound to it (aud). */
export function mcpResourceUrl(env: Pick<AuthEnv, "BETTER_AUTH_URL">): string {
  return new URL("/mcp", env.BETTER_AUTH_URL).toString();
}

/** IDs of every company (organization) the user is a member of, oldest first. */
async function companyIdsFor(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt"')
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((row) => row.organizationId);
}

/** Creates "<name>'s company" with the user as its admin; returns its ID. */
async function createPersonalCompany(env: AuthEnv, userId: string): Promise<string> {
  const user = await env.AUTH_DB.prepare('SELECT "name", "email" FROM "user" WHERE "id" = ?')
    .bind(userId)
    .first<{ name: string; email: string }>();
  const company = await auth(env).api.createOrganization({
    body: {
      name: `${user?.name || user?.email || "My"}'s company`,
      slug: `personal-${userId.toLowerCase()}`,
      userId, // server-side call with no session: the company is created for this user
    },
  });
  if (!company) throw new Error("Could not create the personal company.");
  return company.id;
}

/**
 * The full Better Auth configuration. Kept as a plain function so the CLI
 * (auth.config.ts) can build the same options to generate the schema.
 */
export function authOptions(env: AuthEnv) {
  return {
    // Where Better Auth is reachable. The OAuth issuer is this URL plus the
    // base path, so the issuer is <BETTER_AUTH_URL>/api/auth.
    baseURL: env.BETTER_AUTH_URL,
    basePath: "/api/auth",
    // Signs session cookies and the signed OAuth query. Comes from a secret
    // (.dev.vars locally, `wrangler secret put` when deployed), never the code.
    secret: env.BETTER_AUTH_SECRET,
    // D1 is passed straight in: Better Auth has a built-in D1 dialect. It holds
    // users, sessions, companies, OAuth clients, consents and tokens. Notes
    // stay in KV.
    database: env.AUTH_DB,

    // The sign-in method you chose: email and password. Better Auth hashes
    // passwords (scrypt) and enforces an 8-character minimum by default.
    emailAndPassword: { enabled: true },

    // Limit how fast anyone can call the auth endpoints, to slow down password
    // guessing and client-registration spam. Better Auth only turns this on by
    // itself when NODE_ENV is "production", so we turn it on explicitly. The
    // counts go in D1 (the rateLimit table), because memory would be per
    // isolate and reset at any time. Default rules: sign-in and sign-up allow
    // 3 requests per 10 seconds per IP; other auth endpoints 100 per 10 seconds.
    rateLimit: { enabled: true, storage: "database" },
    advanced: {
      // Whose IP a request comes from. The default, X-Forwarded-For, can be
      // set to anything by the caller, which would let them dodge the limit.
      // On Cloudflare, CF-Connecting-IP is set by Cloudflare and can't be faked.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    // The JWT plugin's own /token route hands out session JWTs signed with
    // the same key as access tokens. A resource server that only checked
    // issuer and audience might accept one, so we switch that route off.
    disabledPaths: ["/token"],

    databaseHooks: {
      session: {
        create: {
          // Runs on every sign-in (and right after sign-up, which signs the
          // user in). It starts the session in the user's oldest company.
          // On the first sign-in the user has no company yet, so we create a
          // personal one; creatorRole (below) makes them its admin. Doing it
          // here, not after the user row is created, means the new company is
          // already active in the session the OAuth flow continues with.
          before: async (session): Promise<{ data: typeof session & { activeOrganizationId: string } }> => {
            let [companyId] = await companyIdsFor(env.AUTH_DB, session.userId);
            if (!companyId) companyId = await createPersonalCompany(env, session.userId);
            return { data: { ...session, activeOrganizationId: companyId } };
          },
        },
      },
    },

    plugins: [
      // Companies (tenants) and roles. The person who creates a company gets
      // "admin" instead of the default "owner", because this bootcamp uses
      // two roles only: admin and member (invited users default to member).
      //
      // Email addresses are not verified by this server (it sends no email),
      // so anyone could sign up as ali@company.com. Requiring a verified email
      // to accept an invitation stops them from taking an invitation meant
      // for the real Ali and joining that company. Until email sending
      // arrives, an operator marks an address verified by hand after checking
      // it out of band (TENANCY.md, "Invitations").
      organization({ creatorRole: "admin", requireEmailVerificationOnInvitation: true }),

      // Signs access tokens as JWTs and publishes the public keys at
      // /api/auth/jwks, so /mcp can verify tokens without a database call.
      // disableSettingJwtHeader stops session JWTs leaking in a response header.
      jwt({ disableSettingJwtHeader: true }),

      // The OAuth 2.1 authorization server, set up for MCP.
      mcp({
        // Our MCP endpoint. Tokens carry it as their audience (aud), and it
        // is published at /.well-known/oauth-protected-resource.
        resource: mcpResourceUrl(env),
        loginPage: SIGN_IN_PAGE,
        consentPage: CONSENT_PAGE,
        scopes: SCOPES,
        // Only a person signing in through a browser (authorization code with
        // PKCE) and refreshing that sign-in. No client_credentials: no machine
        // client acts without a user in this step.
        grantTypes: ["authorization_code", "refresh_token"],

        // After sign-in and before consent: make sure the user is connecting
        // as a company they belong to. Ask when they have more than one.
        postLogin: {
          page: SELECT_COMPANY_PAGE,
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const companies = await companyIdsFor(env.AUTH_DB, user.id);
            const active = session.activeOrganizationId as string | null | undefined;
            // Never continue with a company the user is not a member of now.
            if (!active || !companies.includes(active)) return true;
            // Ask once per authorization when there is a real choice.
            return !isContinuation && companies.length > 1;
          },
          // Consent is stored per company, and the chosen company reaches the
          // token below as referenceId.
          consentReferenceId: ({ session }) => {
            const active = session.activeOrganizationId as string | null | undefined;
            if (!active) throw new APIError("BAD_REQUEST", { message: "Choose a company first." });
            return active;
          },
        },
        // Puts the chosen company in the access token as org_id. The token is
        // signed, so a tool cannot be tricked into another company by an
        // argument. The role is NOT in the token: /mcp looks it up on every
        // request (instruction 5), so a demotion takes effect at once.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),

        // Fallback: Dynamic Client Registration (DCR). The 2026-07-28 spec
        // prefers CIMD and keeps DCR for older clients, such as MCP Inspector.
        // Unauthenticated means anyone may register a client, so registered
        // clients only get the scopes above, and users still see the consent
        // page with the client's redirect host before any token is issued.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultScopes: SCOPES,
        // Clients that omit application_type but use localhost or custom-scheme
        // callbacks (desktop apps, Inspector) are registered as native.
        clientRegistrationDefaultApplicationType: "infer",
        // A rotated refresh token is not accepted again. mcp() defaults to a
        // 30-second grace window for clients that lose a refresh response; we
        // keep replay detection strict and widen it only if a client needs it.
        refreshTokenReuseInterval: 0,
      }),

      // Client ID Metadata Documents: the client_id is an HTTPS URL of a JSON
      // document the client hosts (ChatGPT: https://chatgpt.com/oauth/client.json).
      // No registration step and no stored secret. Fetched through our own
      // Workers transport (src/cimd-fetch.ts).
      cimd({
        fetchClientMetadataResource,
        // MCP 2026-07-28 also requires client_name and redirect_uris.
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  } satisfies BetterAuthOptions;
}

export type Auth = ReturnType<typeof betterAuth<ReturnType<typeof authOptions>>>;

// One auth instance per isolate. It holds configuration and cached signing
// keys, never a user's request data, so sharing it across requests is safe.
// env is the same object for every request an isolate serves.
let cached: { env: AuthEnv; auth: Auth } | undefined;

export function auth(env: AuthEnv): Auth {
  if (cached?.env !== env) cached = { env, auth: betterAuth(authOptions(env)) };
  return cached.auth;
}
