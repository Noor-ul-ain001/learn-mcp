import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";

// Access token mein company (organization) ka id is claim ke naam se jata hai.
// Namespaced naam taake kisi standard claim se na takraye.
export const ORG_CLAIM = "https://learn-mcp.dev/org_id";

// Roles: is bootcamp mein har member "member" ya "admin" hota hai.
export type Role = "member" | "admin";

/**
 * CIMD (Client ID Metadata Documents) ke liye network transport.
 * Client ka client_id ek HTTPS URL hota hai jahan us ka metadata JSON hai.
 * Workers par Node ka transport nahi chalta, is liye apna: sirf HTTPS, redirect mana,
 * 5 second timeout, aur 64 KB se bara jawab mana. (Workers se private/internal
 * network addresses tak pahunch hi nahi hoti, is liye SSRF ka khatra bohat kam hai.)
 */
async function fetchClientMetadataResource(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") throw new Error("Client metadata must be served over HTTPS");
  const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(5000) });
  if (res.status >= 300 && res.status < 400) throw new Error("Redirects are not allowed for client metadata");
  const body = await res.arrayBuffer();
  if (body.byteLength > 64 * 1024) throw new Error("Client metadata document is too large");
  return new Response(body, { status: res.status, headers: res.headers });
}

/**
 * Better Auth banata hai. Har request par nahi, module level par ek dafa banta hai,
 * kyunki D1 binding aur BASE_URL Worker ki zindagi bhar wahi rehte hain.
 */
export function createAuth(opts: { db: D1Database; baseURL: string; secret: string }) {
  const { db, baseURL, secret } = opts;

  // User ki pehli company (sign-up par banne wali personal company).
  async function firstOrgId(userId: string): Promise<string | null> {
    const row = await db
      .prepare(`SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1`)
      .bind(userId)
      .first<{ organizationId: string }>();
    return row?.organizationId ?? null;
  }

  const auth = betterAuth({
    // Server ka public URL; auth routes /api/auth/* par hain, issuer = BASE_URL/api/auth.
    baseURL,
    // Cookies aur signed OAuth queries isi secret se sign hote hain (wrangler secret put BETTER_AUTH_SECRET).
    secret,
    // Users, sessions, companies, OAuth clients: sab D1 mein.
    database: db,
    // Sign-in ka tareeqa: email + password.
    emailAndPassword: { enabled: true, minPasswordLength: 8 },
    // MCP plugin apna /oauth2/token deta hai; Better Auth ka purana /token band.
    disabledPaths: ["/token"],
    // Sirf apne pages se sign-in/sign-up (CSRF se bachao): doosri site ka Origin "Invalid origin" pata hai.
    trustedOrigins: [baseURL],
    // Password guess karne se bachao. Workers ki memory har copy mein alag hai, is liye ginti D1 mein.
    // Sign-in/sign-up: 10 second mein 3 koshishen; baqi auth routes: 60 second mein 100.
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 10, max: 3 },
        "/sign-up/email": { window: 10, max: 3 },
      },
    },
    advanced: {
      // Rate limit ke liye asli client IP Cloudflare is header mein deta hai.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    databaseHooks: {
      user: {
        create: {
          // Pehli dafa sign-up par user ki apni "personal" company banti hai, aur woh us ka admin hota hai.
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email.split("@")[0]}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
      session: {
        create: {
          // Har nayi session par active company set karo, taake OAuth token usi company ka bane.
          before: async (session) => {
            const activeOrganizationId = await firstOrgId(session.userId);
            return { data: { ...session, activeOrganizationId } };
          },
        },
      },
    },

    plugins: [
      // Access tokens JWT hote hain, JWT plugin ki keys se sign (JWKS /api/auth/jwks par).
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants) aur roles. Banane wala "admin" banta hai (default "owner" ki jagah).
      organization({ creatorRole: "admin" }),

      // MCP ke liye OAuth 2.1 authorization server.
      mcp({
        // Login aur consent pages isi Worker par (src/pages.ts).
        loginPage: "/sign-in",
        consentPage: "/consent",
        // MCP endpoint ka canonical URL: har token isi "audience" ke liye banta hai.
        resource: `${baseURL}/mcp`,
        // Dynamic Client Registration: spec ab CIMD ko pasand karta hai, lekin DCR fallback ke taur par
        // abhi bhi allowed hai, aur bohat se clients ise use karte hain. Public clients (bina secret) ke liye
        // unauthenticated registration zaroori hai.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Login ke baad: token kis company ke liye bane? Session ki active company.
        postLogin: {
          page: "/sign-in",
          shouldRedirect: () => false, // step 4: har user ki ek hi company, chunne ki zaroorat nahi
          consentReferenceId: async ({ session, user }) => {
            const orgId = (session.activeOrganizationId as string | undefined) ?? (await firstOrgId(user.id));
            if (!orgId) throw new Error("User has no company");
            return orgId;
          },
        },
        // Company ka id access token mein: tool handlers ise verified token se parhte hain, kabhi argument se nahi.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [ORG_CLAIM]: referenceId } : {}),
      }),

      // Client ID Metadata Documents: MCP 2026-07-28 ka pasandeeda tareeqa (client_id = HTTPS URL).
      cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    ],
  });

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

/** User ka is company mein abhi ka role, har request par database se (token par bharosa nahi). */
export async function currentRole(db: D1Database, orgId: string, userId: string): Promise<Role | null> {
  const row = await db
    .prepare(`SELECT role FROM member WHERE organizationId = ? AND userId = ?`)
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (!row) return null;
  return row.role.split(",").includes("admin") ? "admin" : "member";
}
