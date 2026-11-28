import { Client } from "pg";
import { env } from "cloudflare:workers";

// Neon Postgres: business data ka source of truth (D1 sirf auth ke liye hai).
// Har request apna Client kholti aur band karti hai, kyunke Worker requests ke beech kuch yaad
// nahi rakhta (book lesson 17.4). Lekin yeh Client Hyperdrive se baat karta hai, Neon se seedha nahi:
// Hyperdrive Worker ke qareeb Neon ke connections ka pool rakhta hai, is liye har request par TCP + TLS +
// login ka round trip Neon tak nahi jata. Connection string mein role stockroom_app hai (least privilege).
async function withDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: env.HYPERDRIVE.connectionString });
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

/** Sirf woh jo forTenant ko chahiye: verified token se aayi company. */
export type Tenant = { orgId: string };

/**
 * Database tak pohanchne ka EK hi raasta (withDb export nahi hota). Transaction kholta hai, company ko
 * app.tenant_id mein set karta hai (parameter se, SQL mein jod kar nahi), tool ki queries chalata hai,
 * aur commit karta hai. Row-level security har query par isi setting se rows chhaanta hai.
 * set_config(..., true) = sirf is transaction tak. Hyperdrive connection doosri request ko de, to
 * company ki setting saath nahi jati.
 */
export function forTenant<T>(tenant: Tenant, fn: (db: Client) => Promise<T>): Promise<T> {
  return withDb(async (db) => {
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
  });
}

/**
 * Database error log mein, lekin rows ke baghair. Postgres ke errors ki "detail" mein asal values hoti hain
 * (jaise "Key (org_id, order_no)=(abc, SO-1) already exists"), is liye sirf code, table, constraint aur message.
 */
export function logDbError(label: string, err: unknown): void {
  const e = err as { code?: string; table?: string; constraint?: string; message?: string };
  console.error(label, { code: e.code, table: e.table, constraint: e.constraint, message: e.message });
}
