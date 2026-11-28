import { Client } from "pg";
import { env } from "cloudflare:workers";

// Neon Postgres: business data ka source of truth (D1 sirf auth ke liye hai).
// Har request apna naya connection kholti aur band karti hai, kyunke Worker
// requests ke beech kuch yaad nahi rakhta (book lesson 17.4). Step 6 mein
// Hyperdrive yeh connection pool karega, aur code yahi rahega.
export async function withDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: env.DATABASE_URL });
  let ending = false;
  // Band karte waqt Workers socket ek aakhri "socket has been closed" error deta hai. Listener ke
  // baghair woh unhandled rejection ban jata. Woh error hum chhod dete hain; baaqi errors log hote hain
  // (query ke errors to waise bhi query ke promise se aate hain).
  db.on("error", (err) => {
    if (!ending) console.error("postgres connection error", err);
  });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    ending = true;
    await db.end();
  }
}
