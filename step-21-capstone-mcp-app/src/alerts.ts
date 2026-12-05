// Extra: roz ka low-stock scan (Cron Trigger, wrangler.jsonc ka "triggers"). Subah 08:00 Pakistan (03:00 UTC) har
// company ka stock dekhta hai: jo reorder point par ya neeche hai, ya forecast ke mutabiq vendor ke lead time se pehle
// khatam hoga. Kuch mila to us company ke liye EK stock.low event, aur managers ko EK email (src/mail.ts) (din mein ek, event_id mein tareekh), jo Events
// extension se poll/webhook par jata hai aur list_recent_events mein dikhta hai.
//
// Is ke peeche koi insaan nahi, is liye yeh apni SERVICE IDENTITY se chalta hai (book lesson 20.14): sirf parhna
// (stock) aur event bhejna, kuch likhta ya badalta nahi. Audit log mein user "service:stock-alerts" likha jata hai, taake
// saaf ho ke yeh kaam kisi member ne nahi kiya. Har company alag: ek company ka error doosri ko nahi rokta.
import { audit } from "./security";
import { emit } from "./events";
import { sendLowStockEmail, type MailDeps } from "./mail";
import { lowStockFor } from "./supply";
import { tenantOfOrg, type TenantContext } from "./tenant";

export const SERVICE_USER = "service:stock-alerts";

const pkDate = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi" }).format(new Date(ms));

/** Ek company: low items dhoondo, mile to aaj ka stock.low event. true = event bheja. */
type ScanDeps = { authDb: D1Database; events: Queue; mail?: Omit<MailDeps, "authDb"> };

export async function scanCompany(deps: ScanDeps, orgId: string, now = Date.now()): Promise<boolean> {
  const tenant = await tenantOfOrg(deps.authDb, orgId);
  const day = pkDate(now);
  // Service identity ka context: role "staff" (sab se kam), aur userId koi asli member nahi.
  const ctx: TenantContext = Object.freeze({ ...tenant, userId: SERVICE_USER, role: "staff", requestId: `cron:stock-alerts:${day}` });
  const items = await lowStockFor(tenant, now);
  if (items.length === 0) {
    await audit(ctx, "scheduled", "low_stock_scan", "ok");
    return false;
  }
  await emit(deps.events, ctx, {
    // Din mein ek: cron dobara chale (retry) to wahi event_id, store sirf ek dafa rakhta hai.
    eventId: `stock.low:${day}`,
    name: "stock.low",
    timestamp: new Date(now).toISOString(),
    data: {
      date: day,
      count: items.length,
      critical: items.filter((i) => i.runway === "critical").length,
      items: items.slice(0, 20).map((i) => ({ sku: i.sku, name: i.name, available: i.available, onOrder: i.onOrder, daysOfCover: i.daysOfCover, stockoutDate: i.stockoutDate })),
    },
  });
  // Email extra raasta: fail ho to bhi event ja chuka hai, aur audit mein natija likha jata hai.
  const email = deps.mail ? await sendLowStockEmail({ ...deps.mail, authDb: deps.authDb }, tenant.orgId, day, items) : "skipped";
  await audit(ctx, "scheduled", "low_stock_scan", email === "failed" ? "error" : "ok");
  return true;
}

/** Har company (D1 ki organization table). Ek ka error log hota hai, baaqi chalti rehti hain. */
export async function scanAllCompanies(deps: ScanDeps, now = Date.now()) {
  const { results } = await deps.authDb.prepare(`SELECT id FROM organization ORDER BY id`).all<{ id: string }>();
  let alerted = 0;
  let failed = 0;
  for (const { id } of results) {
    try {
      if (await scanCompany(deps, id, now)) alerted++;
    } catch (err) {
      failed++;
      console.error("stock-alerts: company scan failed", { orgId: id, message: (err as Error).message });
    }
  }
  console.log("stock-alerts: done", { companies: results.length, alerted, failed });
  return { companies: results.length, alerted, failed };
}
