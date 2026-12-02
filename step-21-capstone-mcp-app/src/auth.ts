import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";

// Access token mein company (organization) ka id is claim ke naam se jata hai.
// Namespaced naam taake kisi standard claim se na takraye.
export const ORG_CLAIM = "https://supplyloop.dev/org_id";

// SupplyLoop ke roles. D1 mein Better Auth ke naam: "admin" = manager, "finance" = finance, "member" = staff.
export type Role = "staff" | "manager" | "finance";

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

  async function companyCount(userId: string): Promise<number> {
    const row = await db.prepare(`SELECT count(*) AS n FROM member WHERE userId = ?`).bind(userId).first<{ n: number }>();
    return row?.n ?? 0;
  }

  /**
   * Step 7: is user ke email par pending (aur expire na hui) invitations qubool karo, yani member bana do.
   * Har sign-in aur sign-up par chalta hai, is liye naya aur purana dono tarah ka user invite ho sakta hai.
   */
  async function acceptPendingInvitations(userId: string): Promise<void> {
    const user = await db.prepare(`SELECT email FROM user WHERE id = ?`).bind(userId).first<{ email: string }>();
    if (!user) return;
    const { results } = await db
      .prepare(`SELECT id, organizationId, role FROM invitation WHERE lower(email) = lower(?) AND status = 'pending' AND expiresAt > ?`)
      .bind(user.email, new Date().toISOString())
      .all<{ id: string; organizationId: string; role: string | null }>();
    const now = new Date().toISOString();
    for (const inv of results) {
      await db.batch([
        // Pehle se member ho to dobara row nahi (NOT EXISTS).
        db
          .prepare(
            `INSERT INTO member (id, organizationId, userId, role, createdAt)
             SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM member WHERE organizationId = ? AND userId = ?)`,
          )
          .bind(crypto.randomUUID(), inv.organizationId, userId, inv.role === "admin" || inv.role === "finance" ? inv.role : "member", now, inv.organizationId, userId),
        db.prepare(`UPDATE invitation SET status = 'accepted' WHERE id = ?`).bind(inv.id),
      ]);
    }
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
          // Har nayi session par: pehle pending invitations qubool, phir active company set (pehli company).
          // Kai companies hon to OAuth flow /choose-company par user se poochta hai (postLogin, neeche).
          before: async (session) => {
            await acceptPendingInvitations(session.userId);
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
        // Step 7: jis user ki ek se zyada companies hon, use /choose-company par company chunne do. Wahan se
        // organization/set-active aur phir oauth2/continue (postLogin: true). Token usi ek company ka banta hai,
        // aur doosri company mein kaam ke liye user dobara connect karta hai.
        postLogin: {
          page: "/choose-company",
          shouldRedirect: async ({ user, isContinuation }) => !isContinuation && (await companyCount(user.id)) > 1,
          consentReferenceId: async ({ session, user }) => {
            const active = session.activeOrganizationId as string | undefined;
            // set-active khud membership check karta hai; phir bhi token se pehle dobara pakka karo.
            const isMember =
              active && (await db.prepare(`SELECT 1 FROM member WHERE organizationId = ? AND userId = ?`).bind(active, user.id).first());
            const orgId = isMember ? active : await firstOrgId(user.id);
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

// Har request par membership, role aur tier: src/tenant.ts (resolveTenant).
