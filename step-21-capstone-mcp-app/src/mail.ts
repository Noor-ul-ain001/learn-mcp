// Low-stock alert ka EMAIL (client ka acceptance test: "this app sends me a message if inventory is low").
// Resend ki HTTP API (free plan: 3,000 emails/mahina). Bina apne domain ke Resend sirf "onboarding@resend.dev" se,
// aur sirf us email par bhejta hai jis se Resend account bana; apna domain verify ho jaye to ALERT_EMAIL_FROM badal do.
//
// Kis ko: sirf us company ke managers (D1 member role admin ya owner), D1 se har dafa taza, taake hataya gaya
// manager email na paaye. Din mein ek: KV marker org:<orgId>:alert-email:<date>, taake cron ka retry dobara na bheje.
// Email fail ho to error log hota hai aur stock.low event phir bhi jata hai (email extra raasta hai, akela nahi).
import { tenantKey } from "./tenant";

export type MailDeps = {
  authDb: D1Database;
  cache: KVNamespace;
  apiKey?: string; // RESEND_API_KEY secret; na ho to email skip
  from?: string; // ALERT_EMAIL_FROM var
  fetcher?: typeof fetch; // tests mein nakli fetch
};

export type LowItem = { sku: string; name: string; available: number; daysOfCover: number | null; stockoutDate: string | null };

/** Company ke managers ke emails (D1). */
export async function managerEmails(authDb: D1Database, orgId: string): Promise<string[]> {
  const { results } = await authDb
    .prepare(
      `SELECT u.email AS email FROM member m JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ? AND ((',' || m.role || ',') LIKE '%,admin,%' OR (',' || m.role || ',') LIKE '%,owner,%')
       ORDER BY u.email`,
    )
    .bind(orgId)
    .all<{ email: string }>();
  return results.map((r) => r.email);
}

// Product ke naam customer/staff ka likha text hain: HTML mein daalne se pehle escape.
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function lowStockEmail(day: string, items: LowItem[]): { subject: string; text: string; html: string } {
  const lines = items.slice(0, 20).map((i) => {
    const cover = i.daysOfCover === null ? "no recent usage" : `${i.daysOfCover} days of cover`;
    return { text: `- ${i.sku} ${i.name}: ${i.available} available, ${cover}${i.stockoutDate ? `, runs out ${i.stockoutDate}` : ""}`, i, cover };
  });
  const more = items.length > 20 ? `\n...and ${items.length - 20} more. Ask SupplyLoop "what is low on stock?" for the full list.` : "";
  return {
    subject: `SupplyLoop: ${items.length} product${items.length === 1 ? "" : "s"} low on stock (${day})`,
    text: `These products are at or below their reorder point, or will run out before a new order can arrive:\n\n${lines.map((l) => l.text).join("\n")}${more}\n\nAsk SupplyLoop "suggest reorders" to raise purchase requests.`,
    html:
      `<p>These products are at or below their reorder point, or will run out before a new order can arrive:</p><ul>` +
      lines.map(({ i, cover }) => `<li><b>${esc(i.sku)}</b> ${esc(i.name)}: ${i.available} available, ${cover}${i.stockoutDate ? `, runs out ${esc(i.stockoutDate)}` : ""}</li>`).join("") +
      `</ul>${more ? `<p>${esc(more.trim())}</p>` : ""}<p>Ask SupplyLoop "suggest reorders" to raise purchase requests.</p>`,
  };
}

/** Aaj ka low-stock email managers ko. Wapas: "sent", "already_sent", "skipped" (key/manager nahi) ya "failed". */
export async function sendLowStockEmail(deps: MailDeps, orgId: string, day: string, items: LowItem[]): Promise<"sent" | "already_sent" | "skipped" | "failed"> {
  if (!deps.apiKey || items.length === 0) return "skipped";
  const marker = tenantKey({ orgId }, "alert-email", day);
  if (await deps.cache.get(marker)) return "already_sent";
  const to = await managerEmails(deps.authDb, orgId);
  if (to.length === 0) return "skipped";

  const mail = lowStockEmail(day, items);
  const res = await (deps.fetcher ?? fetch)("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${deps.apiKey}`,
      "content-type": "application/json",
      // Resend ki apni idempotency: wahi key 24 ghante tak dobara email nahi bhejti (KV marker ke upar doosri hifazat).
      "idempotency-key": `stock-low/${orgId}/${day}`,
    },
    body: JSON.stringify({ from: deps.from || "SupplyLoop <onboarding@resend.dev>", to, ...mail }),
  });
  if (!res.ok) {
    // Email address log nahi karte (PII); sirf status.
    console.error("stock-alerts: email failed", { orgId, status: res.status, body: (await res.text()).slice(0, 200) });
    return "failed";
  }
  await deps.cache.put(marker, "1", { expirationTtl: 3 * 24 * 3600 });
  return "sent";
}
