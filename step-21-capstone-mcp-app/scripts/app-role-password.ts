// supplyloop_app role ko LOGIN aur ek naya, lamba random password deta hai, aur us role ka
// connection string stdout par likhta hai (Hyperdrive ya .env mein daalne ke liye). Password
// kabhi commit nahi hota aur screen par sirf tab aata hai jab aap output khud dekhein.
//   OWNER_DATABASE_URL=<branch ka owner URL> node scripts/app-role-password.ts > some-file
// Branch par 0006 migration pehle chal chuki ho.
import { randomBytes } from "node:crypto";
import pg from "pg";

const ownerUrl = process.env.OWNER_DATABASE_URL;
if (!ownerUrl) {
  console.error("OWNER_DATABASE_URL is not set.");
  process.exit(1);
}

const password = randomBytes(24).toString("hex"); // sirf 0-9a-f: SQL ya URL mein escape ki zaroorat nahi
const db = new pg.Client({ connectionString: ownerUrl });
await db.connect();
try {
  // ALTER ROLE parameters nahi leta; password sirf hex hai, aur escapeLiteral phir bhi lagate hain.
  await db.query(`ALTER ROLE supplyloop_app LOGIN PASSWORD ${db.escapeLiteral(password)}`);
} finally {
  await db.end();
}

// Wohi host aur database, sirf user aur password badle. Hyperdrive ko direct (non-pooler) host chahiye:
// Hyperdrive khud pool karta hai.
const url = new URL(ownerUrl);
url.username = "supplyloop_app";
url.password = password;
url.hostname = url.hostname.replace("-pooler.", ".");
process.stdout.write(url.toString());
console.error(`supplyloop_app password set on ${url.hostname}`);
