// SupplyLoop ke advanced features ke tests, asli Workers runtime aur asli /mcp ke saath:
//   • stock forecast (roz ka use, din bache, critical) aur forecast se reorder
//   • stock counts aur write-offs (adjust_stock): role, confirmation, history, saaf errors
//   • spend analytics (mahine, vendor, department, is mahine ki raftar)
//   • roz ka low-stock scan (service identity, din mein ek event, audit)
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scanCompany, SERVICE_USER } from "../src/alerts";
import { lowStockEmail, sendLowStockEmail } from "../src/mail";
import { forecast } from "../src/supply";
import { asOwner, confirmedTool, deleteCompanyData, joinCompany, orgOf, seedCompany, signUpAndConnect, tool } from "./helpers";

type U = { token: string; userId: string; email: string };
let manager: U;
let staff: U;
let org: string;

type StockRow = { sku: string; onHand: number; available: number; dailyUsage: number; daysOfCover: number | null; stockoutDate: string | null; runway: string; low: boolean };
const stock = async (sku: string) => ((await tool(staff.token, "show_stock", { search: sku })).structuredContent.rows as StockRow[]).find((r) => r.sku === sku)!;

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 30): Promise<T> {
  let v = await fn();
  for (let i = 0; i < tries && !ok(v); i++) {
    await new Promise((r) => setTimeout(r, 1000));
    v = await fn();
  }
  return v;
}

beforeAll(async () => {
  manager = await signUpAndConnect("Manager");
  org = await orgOf(manager.userId);
  await seedCompany(org);
  staff = await joinCompany(org, "Staff", "member");
  await asOwner(async (db) => {
    // SP-550: 40 opening + 100 aur, phir 10 din pehle 70 install = 70 on hand, 7 roz. Jinko ka lead time 21 din:
    // 10 din mein khatam = critical, halaanke reorder point (20) se upar hai (sirf forecast se list mein aana chahiye).
    const sp = (await db.query(`SELECT product_id FROM products WHERE org_id = $1 AND sku = 'SP-550'`, [org])).rows[0].product_id;
    await db.query(`INSERT INTO stock_movements (org_id, product_id, qty_delta, reason, at) VALUES ($1, $2, 100, 'opening', now() - interval '10 days')`, [org, sp]);
    await db.query(`INSERT INTO stock_movements (org_id, product_id, qty_delta, reason, ref, at) VALUES ($1, $2, -70, 'installation', 'HIST-1', now() - interval '9 days')`, [org, sp]);

    // Spend: 40 din pehle Jinko se 2 × SP-550 (56,000), aaj Karachi Cables se 1 × INV-10K (240,000).
    const ids = async (dept: string, vendor: string) =>
      (
        await db.query(
          `SELECT d.department_id, v.vendor_id FROM departments d, vendors v WHERE d.org_id = $1 AND v.org_id = $1 AND d.name = $2 AND v.name = $3`,
          [org, dept, vendor],
        )
      ).rows[0];
    for (const [no, dept, vendor, sku, qty, cost, ago] of [
      ["0901", "Installations", "Jinko Distributor", "SP-550", 2, 28000, "40 days"],
      ["0902", "Retail", "Karachi Cables", "INV-10K", 1, 240000, "0 days"],
    ] as const) {
      const { department_id, vendor_id } = await ids(dept, vendor);
      const rid = crypto.randomUUID();
      await db.query(
        `INSERT INTO purchase_requests (org_id, request_id, request_no, department_id, vendor_id, requested_by, status) VALUES ($1, $2, $3, $4, $5, $6, 'approved')`,
        [org, rid, `PR-${no}`, department_id, vendor_id, manager.userId],
      );
      await db.query(
        `INSERT INTO request_lines (org_id, request_id, line_no, product_id, quantity, unit_cost) SELECT $1, $2, 1, product_id, $3, $4 FROM products WHERE org_id = $1 AND sku = $5`,
        [org, rid, qty, cost, sku],
      );
      await db.query(`INSERT INTO purchase_orders (org_id, request_id, po_no, status, ordered_at) VALUES ($1, $2, $3, 'delivered', now() - $4::interval)`, [org, rid, `PO-${no}`, ago]);
    }
  });
}, 180_000);
afterAll(async () => deleteCompanyData(org), 60_000);

describe("stock forecast (unit)", () => {
  it("turns daily use into days left, a date, and how risky that is against the lead time", () => {
    const now = Date.parse("2026-12-04T06:00:00Z");
    expect(forecast(70, 0, 7, 21, now)).toEqual({ daysOfCover: 10, stockoutDate: "2026-12-14", runway: "critical" });
    // Raaste wala maal lead time ke andar aata hai: us ke saath kaafi ho to critical nahi, sirf "soon".
    expect(forecast(70, 100, 7, 21, now).runway).toBe("soon");
    expect(forecast(300, 0, 7, 21, now).runway).toBe("ok");
    expect(forecast(5, 0, 0, 21, now)).toEqual({ daysOfCover: null, stockoutDate: null, runway: "idle" });
    // Lead time maloom na ho to 7 din maana jata hai.
    expect(forecast(6, 0, 1, null, now).runway).toBe("critical");
  });
});

describe("stock forecast (server)", () => {
  it("show_stock forecasts from recent installations", async () => {
    const sp = await stock("SP-550");
    expect(sp.onHand).toBe(70);
    expect(sp.dailyUsage).toBe(7);
    expect(sp.daysOfCover).toBe(10);
    expect(sp.runway).toBe("critical");
    expect(sp.low).toBe(false);
    const text = (await tool(staff.token, "show_stock", { search: "SP-550" })).content[0].text as string;
    expect(text).toMatch(/~10 day\(s\) left .*before a 21-day reorder/);
    // Koi install nahi hua: andaza nahi.
    expect((await stock("CBL-6")).runway).toBe("idle");
  });

  it("the reorder plan includes a product forecast to run out, with enough for the lead time plus 30 days", async () => {
    const plan = await tool(staff.token, "suggest_reorders", {});
    const line = plan.structuredContent.groups.flatMap((g: { lines: unknown[] }) => g.lines).find((l: { sku: string }) => l.sku === "SP-550");
    expect(line).toMatchObject({ why: "forecast", runway: "critical", target: 7 * (21 + 30) });
    expect(line.quantity).toBe(7 * 51 - 70);
    expect(plan.content[0].text).toMatch(/forecast: ~10 days left/);
  });

  it("the dashboard lists what runs out soonest", async () => {
    const d = await tool(staff.token, "show_supply_dashboard", {});
    expect(d.structuredContent.runningOut[0]).toMatchObject({ sku: "SP-550", runway: "critical", daysOfCover: 10 });
  });
});

describe("stock counts and write-offs", () => {
  it("staff can't correct stock (managers only)", async () => {
    const res = await tool(staff.token, "adjust_stock", { product: "CBL-6", kind: "count", quantity: 8, note: "cycle count" });
    expect(res.content[0].text).toMatch(/403 Forbidden/);
  });

  it("asks to confirm, then records the count as the difference, kept in the history with its reason", async () => {
    const ask = await tool(manager.token, "adjust_stock", { product: "CBL-6", kind: "count", quantity: 8, note: "Monthly cycle count" });
    expect(ask.content[0].text).toMatch(/Confirmation needed/);
    expect((await stock("CBL-6")).onHand).toBe(10); // abhi kuch nahi badla

    const done = await confirmedTool(manager.token, "adjust_stock", { product: "CBL-6", kind: "count", quantity: 8, note: "Monthly cycle count" });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent.adjustment).toMatchObject({ before: 10, after: 8, delta: -2, kind: "count" });
    expect(done.structuredContent.highlight).toBe("CBL-6");
    expect((await stock("CBL-6")).onHand).toBe(8);

    const h = await tool(manager.token, "stock_history", { product: "CBL-6" });
    expect(h.structuredContent.movements[0]).toMatchObject({ reason: "count", delta: -2, note: "Monthly cycle count", byYou: true });
    expect(h.content[0].text).toMatch(/<untrusted-data source="stock_movement.note">Monthly cycle count/);
    // Staff ko history dikhti hai, lekin "by you" nahi.
    expect((await tool(staff.token, "stock_history", { product: "CBL-6" })).structuredContent.movements[0].byYou).toBe(false);
  });

  it("writes off damaged stock, and refuses impossible or pointless corrections with a clear reason", async () => {
    const w = await confirmedTool(manager.token, "adjust_stock", { product: "CBL-6", kind: "write_off", quantity: 3, note: "Water damage in store" });
    expect(w.structuredContent.adjustment).toMatchObject({ before: 8, after: 5, delta: -3, kind: "write_off" });

    const tooMany = await confirmedTool(manager.token, "adjust_stock", { product: "CBL-6", kind: "write_off", quantity: 99, note: "oops" });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content[0].text).toMatch(/only 5 on hand/);

    const same = await confirmedTool(manager.token, "adjust_stock", { product: "CBL-6", kind: "count", quantity: 5, note: "recount" });
    expect(same.isError).toBe(true);
    expect(same.content[0].text).toMatch(/count matches/);
    expect((await stock("CBL-6")).onHand).toBe(5);
  }, 60_000);
});

describe("spend analytics", () => {
  it("adds up purchase orders by month, vendor and department, with this month's pace", async () => {
    const r = await tool(staff.token, "show_spend_analytics", { months: 3 });
    const a = r.structuredContent;
    expect(a.byMonth).toHaveLength(3);
    expect(a.total).toBe(296_000);
    expect(a.byMonth.reduce((s: number, m: { spend: number }) => s + m.spend, 0)).toBe(296_000);
    expect(a.byVendor[0]).toMatchObject({ vendor: "Karachi Cables", spend: 240_000, orders: 1, share: 81 });
    expect(a.byDepartment.find((d: { department: string }) => d.department === "Retail")).toMatchObject({ spend: 240_000, budget: 1_500_000 });
    expect(a.topProducts[0]).toMatchObject({ sku: "INV-10K", quantity: 1 });
    expect(a.thisMonth.spent).toBe(240_000);
    expect(a.thisMonth.projected).toBeGreaterThanOrEqual(240_000);
    expect(r.content[0].text).toMatch(/By vendor: Karachi Cables PKR 240,000 \(81%\)/);

    // Sirf is mahina: 40 din purana PO bahar.
    expect((await tool(staff.token, "show_spend_analytics", { months: 1 })).structuredContent.total).toBe(240_000);
  });
});

describe("daily low-stock scan (service identity)", () => {
  const stockLow = () => asOwner(async (db) => (await db.query(`SELECT event_id, data FROM events WHERE org_id = $1 AND name = 'stock.low'`, [org])).rows as { event_id: string; data: { count: number; critical: number; items: { sku: string }[] } }[]);

  it("sends one stock.low event a day for the company, listing low and critical products, and audits it as the service", async () => {
    const deps = { authDb: env.AUTH_DB, events: env.EVENTS };
    expect(await scanCompany(deps, org)).toBe(true);
    expect(await scanCompany(deps, org)).toBe(true); // cron ka retry: wahi event_id
    const rows = await waitFor(stockLow, (r) => r.length > 0);
    await new Promise((r) => setTimeout(r, 2000));
    expect(await stockLow()).toHaveLength(1);
    const ev = rows[0];
    expect(ev.event_id).toMatch(/^stock\.low:\d{4}-\d{2}-\d{2}$/);
    expect(ev.data.items.map((i) => i.sku)).toEqual(expect.arrayContaining(["SP-550", "INV-10K"]));
    expect(ev.data.critical).toBeGreaterThanOrEqual(1);

    const audit = await asOwner(async (db) => (await db.query(`SELECT user_id, method, tool FROM audit_log WHERE org_id = $1 AND tool = 'low_stock_scan'`, [org])).rows);
    expect(audit[0]).toMatchObject({ user_id: SERVICE_USER, method: "scheduled" });

    // Members ko fallback tool se dikhta hai.
    expect((await tool(staff.token, "list_recent_events", { name: "stock.low" })).content[0].text).toMatch(/stock\.low/);
  }, 60_000);

  it("emails the company's managers once a day (not staff), and still sends the event if email fails", async () => {
    const sent: { to: string[]; subject: string; html: string }[] = [];
    const ok = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const items = [{ sku: "SP-550", name: "Panel <b>", available: 3, daysOfCover: 2, stockoutDate: "2026-12-07" }];
    const day = `test-${crypto.randomUUID()}`;
    const deps = { authDb: env.AUTH_DB, cache: env.CACHE, apiKey: "re_test", fetcher: ok };

    expect(await sendLowStockEmail(deps, org, day, items)).toBe("sent");
    expect(await sendLowStockEmail(deps, org, day, items)).toBe("already_sent"); // cron ka retry
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toContain(manager.email);
    expect(sent[0].to).not.toContain(staff.email);
    expect(sent[0].html).toContain("Panel &lt;b&gt;"); // product ka naam escape
    expect(await sendLowStockEmail({ ...deps, apiKey: undefined }, org, `${day}-b`, items)).toBe("skipped");

    const failing = (async () => new Response("bad", { status: 500 })) as typeof fetch;
    expect(await sendLowStockEmail({ ...deps, fetcher: failing }, org, `${day}-c`, items)).toBe("failed");
    // Scan email fail hone par bhi true (event gaya).
    expect(await scanCompany({ authDb: env.AUTH_DB, events: env.EVENTS, mail: { cache: env.CACHE, apiKey: "re_test", fetcher: failing } }, org)).toBe(true);
    expect(lowStockEmail("2026-12-05", items).subject).toMatch(/1 product low on stock/);
  }, 60_000);
});
