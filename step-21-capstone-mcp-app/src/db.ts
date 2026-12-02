import { Client } from "pg";
import { env } from "cloudflare:workers";
import { span } from "./observe";

// Neon Postgres: business data ka source of truth (D1 sirf auth ke liye hai).
// Har request apna Client kholti aur band karti hai, kyunke Worker requests ke beech kuch yaad
// nahi rakhta (book lesson 17.4). Lekin yeh Client Hyperdrive se baat karta hai, Neon se seedha nahi:
// Hyperdrive Worker ke qareeb Neon ke connections ka pool rakhta hai, is liye har request par TCP + TLS +
// login ka round trip Neon tak nahi jata. Connection string mein role supplyloop_app hai (least privilege).
async function withDb<T>(connectionString: string, fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString });
  let ending = false;
  // Band karte waqt Workers socket ek aakhri "socket has been closed" error deta hai. Listener ke
  // baghair woh unhandled rejection ban jata. Woh error hum chhod dete hain; baaqi errors log hote hain.
  db.on("error", (err) => {
    if (!ending) logDbError("postgres connection error", err);
  });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    ending = true;
    await db.end();
  }
}

/** Sirf woh jo database ko chahiye: verified company, us ka tier, aur (enterprise ke liye) us ke database ki binding. */
export type Tenant = { orgId: string; tier: "shared" | "enterprise"; databaseBinding: string | null };

/** Database ki baat na batane wala error: tool ko sirf "database tak nahi pohanch sake" milta hai. */
export class TenantRoutingError extends Error {}

/**
 * Tenant router: company -> sahi database. Ek hi jagah jahan tier dekha jata hai; tools ko pata nahi hota.
 *   shared     -> HYPERDRIVE (shared tables, RLS)
 *   enterprise -> us company ki apni Hyperdrive binding (apna Neon database, wahi schema aur RLS)
 * Enterprise ki binding na mile to FAIL hota hai, shared database par kabhi nahi girta: warna
 * enterprise company ka data shared tables mein likha ja sakta tha.
 */
export function connectionStringFor(tenant: Tenant): string {
  if (tenant.tier === "shared") return env.HYPERDRIVE.connectionString;
  const name = tenant.databaseBinding;
  // Sirf TENANT_DB_* naam: D1 ki galat row kisi aur binding (jaise AUTH_DB) ki taraf na le ja sake.
  const binding = name && /^TENANT_DB_[A-Z0-9_]+$/.test(name) ? (env as unknown as Record<string, unknown>)[name] : undefined;
  if (!binding || typeof (binding as Hyperdrive).connectionString !== "string") {
    throw new TenantRoutingError(`No database binding for enterprise tenant (binding: ${name ?? "none"})`);
  }
  return (binding as Hyperdrive).connectionString;
}

/**
 * Database tak pohanchne ka EK hi raasta (withDb export nahi hota). Transaction kholta hai, company ko
 * app.tenant_id mein set karta hai (parameter se, SQL mein jod kar nahi), tool ki queries chalata hai,
 * aur commit karta hai. Row-level security har query par isi setting se rows chhaanta hai.
 * set_config(..., true) = sirf is transaction tak. Hyperdrive connection doosri request ko de, to
 * company ki setting saath nahi jati.
 */
export function forTenant<T>(tenant: Tenant, fn: (db: Client) => Promise<T>): Promise<T> {
  // Step 17: har transaction ek span (company aur tier, kabhi query ya data nahi).
  return span("db.transaction", { orgId: tenant.orgId, tier: tenant.tier }, () => withDb(connectionStringFor(tenant), async (db) => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.orgId]);
      const result = await fn(db);
      await db.query("COMMIT");
      return result;
    } catch (err) {
      await db.query("ROLLBACK");
      throw err;
    }
  }));
}

/**
 * Database error log mein, lekin rows ke baghair. Postgres ke errors ki "detail" mein asal values hoti hain
 * (jaise "Key (org_id, order_no)=(abc, SO-1) already exists"), is liye sirf code, table, constraint aur message.
 */
export function logDbError(label: string, err: unknown, ctx?: { orgId: string; requestId: string }): void {
  const e = err as { code?: string; table?: string; constraint?: string; message?: string };
  // Company aur request ke ids (rows nahi): log se pata chale kis company ki kaun si request fail hui.
  // Step 16: message redact, kyunke driver ke errors mein kabhi connection string aa sakti hai.
  console.error(label, { orgId: ctx?.orgId, requestId: ctx?.requestId, code: e.code, table: e.table, constraint: e.constraint, message: redact(e.message ?? "") });
}

/** Step 16: log likhne se pehle connection strings, webhook secrets, Bearer tokens aur JWTs chhupao. */
export function redact(text: string): string {
  return text
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgres://[redacted]")
    .replace(/whsec_[A-Za-z0-9+/=]+/g, "whsec_[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+/g, "[jwt redacted]");
}
