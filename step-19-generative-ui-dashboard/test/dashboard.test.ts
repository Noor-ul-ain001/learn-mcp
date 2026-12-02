// Step 19: intent-driven dashboard. Har view sirf apne hisse bhejta hai, numbers database se milte hain, aur
// sab kuch caller ki company tak mehdood hai (doosri company ka koi naam ya raqam kabhi nahi).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { periodFor } from "../src/dashboard";
import { asOwner, deleteCompanyData, mcp, orgOf, seedOneSale, signUpAndConnect, tool } from "./helpers";

type Co = { token: string; org: string; userId: string };
let a: Co;
let b: Co;

/** Company A: Nov 2026 mein 1 order (2 × 500), aur ek purana customer jis ka aakhri order Aug 2026 (at risk). */
async function seedA(orgId: string) {
  await seedOneSale(orgId, "shared", "Dash Current");
  await asOwner(async (db) => {
    const c = await db.query(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Dash Sleeping', 's@example.com', 'Lahore') RETURNING customer_id`, [orgId]);
    const o = await db.query(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'T-OLD', $2, '2026-08-01') RETURNING order_id`, [orgId, c.rows[0].customer_id]);
    await db.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) SELECT $1, $2, 1, product_id, 10, 500 FROM products WHERE org_id = $1`,
      [orgId, o.rows[0].order_id],
    );
  });
}

beforeAll(async () => {
  const ua = await signUpAndConnect("DashA");
  const ub = await signUpAndConnect("DashB");
  a = { token: ua.token, userId: ua.userId, org: await orgOf(ua.userId) };
  b = { token: ub.token, userId: ub.userId, org: await orgOf(ub.userId) };
  await seedA(a.org);
  await seedOneSale(b.org, "shared", "Other Company Customer");
}, 120_000);

afterAll(async () => {
  await deleteCompanyData(a.org);
  await deleteCompanyData(b.org);
}, 60_000);

const dash = (co: Co, args: Record<string, unknown>) => tool(co.token, "show_sales_dashboard", args);

describe("step 19: periods", () => {
  it("defaults to the year so far, or the month for month_close, with an equal previous period", () => {
    expect(periodFor("overview", "2026-12-01", {})).toEqual({ from: "2026-01-01", to: "2026-12-01", previousFrom: "2025-01-31", previousTo: "2025-12-31" });
    expect(periodFor("month_close", "2026-12-01", { month: "2026-11" })).toEqual({ from: "2026-11-01", to: "2026-11-30", previousFrom: "2026-10-02", previousTo: "2026-10-31" });
    expect(periodFor("month_close", "2026-12-15", {}).to).toBe("2026-12-15"); // mahina abhi chal raha: aaj tak
  });
});

describe("step 19: show_sales_dashboard", () => {
  it("is listed with the dashboard widget and is read-only", async () => {
    const { body } = await mcp(a.token, "tools/list");
    const t = body.result.tools.find((x: { name: string }) => x.name === "show_sales_dashboard");
    expect(t.annotations.readOnlyHint).toBe(true);
    expect(t._meta.ui.resourceUri).toBe("ui://stockroom/sales-dashboard-v2.html");
    const { body: res } = await mcp(a.token, "resources/read", { uri: "ui://stockroom/sales-dashboard-v2.html" }, "ui://stockroom/sales-dashboard-v2.html");
    expect(res.result.contents[0].text).toContain("<html");
  });

  it("overview: KPIs from the database, a monthly trend, category share and both rankings", async () => {
    const r = await dash(a, { view: "overview", from: "2026-08-01", to: "2026-11-30" });
    expect(r.isError).toBeFalsy();
    const d = r.structuredContent;
    expect(d.kpis.find((k: { key: string }) => k.key === "revenue").value).toBe(6000); // 1000 (Nov) + 5000 (Aug)
    expect(d.kpis.find((k: { key: string }) => k.key === "orders").value).toBe(2);
    expect(d.trend.map((t: { month: string }) => t.month)).toEqual(["2026-08", "2026-09", "2026-10", "2026-11"]);
    expect(d.trend.find((t: { month: string }) => t.month === "2026-09").revenue).toBe(0); // khaali mahina bhi
    expect(d.categories[0]).toMatchObject({ category: "Test", share: 100 });
    expect(d.topCustomers.map((c: { name: string }) => c.name)).toEqual(["Dash Sleeping", "Dash Current"]);
    expect(d.atRisk).toBeUndefined();
    expect(r.content[0].text).toContain("Sales overview");
  });

  it("customers: top customers and the at-risk list, without product sections", async () => {
    const d = (await dash(a, { view: "customers", from: "2026-01-01", to: "2026-11-30" })).structuredContent;
    expect(d.atRisk).toEqual([{ customer: "Dash Sleeping", lastOrder: "2026-08-01", daysSince: 121, lifetimeRevenue: 5000 }]);
    expect(d.topProducts).toBeUndefined();
    expect(d.trend).toBeUndefined();
  });

  it("products: categories, top and slowest products, without customer sections", async () => {
    const d = (await dash(a, { view: "products", from: "2026-01-01", to: "2026-11-30" })).structuredContent;
    expect(d.topProducts[0]).toMatchObject({ name: "Test Product", revenue: 6000, units: 12 });
    expect(d.slowProducts.length).toBeGreaterThan(0);
    expect(d.topCustomers).toBeUndefined();
    expect(d.atRisk).toBeUndefined();
  });

  it("month_close: the month's KPIs against the monthly threshold", async () => {
    expect((await dash(a, { view: "month_close", month: "2026-11" })).structuredContent.target).toBeNull();
    await tool(a.token, "update_company_settings", { sales_threshold: 800 });
    const d = (await dash(a, { view: "month_close", month: "2026-11" })).structuredContent;
    expect(d.title).toBe("Month close · 2026-11");
    expect(d.target).toEqual({ threshold: 800, revenue: 1000, pct: 125, reached: true });
  });

  it("refuses future dates and a reversed range", async () => {
    expect((await dash(a, { view: "overview", to: "2999-01-01" })).isError).toBe(true);
    expect((await dash(a, { view: "overview", from: "2026-11-30", to: "2026-01-01" })).isError).toBe(true);
    expect((await dash(a, { view: "month_close", month: "2999-01" })).isError).toBe(true);
    expect((await dash(a, { view: "everything" })).isError).toBe(true);
  });

  it("tenant isolation: every view shows only the caller's company", async () => {
    for (const view of ["overview", "customers", "products", "month_close"]) {
      const args = view === "month_close" ? { view, month: "2026-11" } : { view, from: "2026-01-01", to: "2026-11-30" };
      const forB = JSON.stringify((await dash(b, args)).structuredContent);
      expect(forB, view).not.toContain("Dash Sleeping");
      expect(forB, view).not.toContain("Dash Current");
      const forA = JSON.stringify((await dash(a, args)).structuredContent);
      expect(forA, view).not.toContain("Other Company Customer");
    }
    const bRevenue = (await dash(b, { view: "overview", from: "2026-01-01", to: "2026-11-30" })).structuredContent.kpis[0].value;
    expect(bRevenue).toBe(1000);
  });
});
