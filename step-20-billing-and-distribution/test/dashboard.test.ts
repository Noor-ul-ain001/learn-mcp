import { beforeAll, describe, expect, it } from "vitest";
import { callTool, currentUser, listTools } from "./mcp-client";
import { seedCompany } from "./sales-db";
import { asUser, setUpCompanies, type Company } from "./tenancy/companies";
import { dashboardSchema, type Dashboard as Dash } from "../src/widgets/contracts";

// Step 19: the intent-driven dashboard. The model picks blocks from a fixed
// list; the server fills them for the caller's company. These tests check the
// guard rails (only approved blocks, in the order asked, no company input),
// that the numbers agree with get_sales_summary, and tenant isolation.

beforeAll(async () => {
  await seedCompany(currentUser().orgId);
});

describe("show_sales_dashboard", () => {
  it("is read-only, linked to the dashboard widget, and takes no company or user input", async () => {
    const tool = (await listTools()).find((t) => t.name === "show_sales_dashboard")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tool._meta).toMatchObject({ ui: { resourceUri: "ui://stockroom/dashboard.html" } });
    const props = Object.keys((tool.inputSchema as { properties: Record<string, unknown> }).properties);
    expect(props.sort()).toEqual(["blocks", "from", "title", "to"]);
  });

  it("returns the blocks the model asked for, in its order, matching the widget's schema", async () => {
    const r = await callTool<Dash>("show_sales_dashboard", { blocks: ["top_customers", "kpis", "recent_orders"], title: "Who buys most" });
    expect(r.isError, r.content[0]?.text).toBeFalsy();
    expect(dashboardSchema.safeParse(r.structuredContent).success).toBe(true);
    expect(r.structuredContent!.title).toBe("Who buys most");
    expect(r.structuredContent!.blocks.map((b) => b.kind)).toEqual(["top_customers", "kpis", "recent_orders"]);
  });

  it("agrees with get_sales_summary for the same range", async () => {
    const range = { from: "2025-01-01", to: "2025-12-31" };
    const dash = await callTool<Dash>("show_sales_dashboard", { blocks: ["kpis", "monthly_trend"], ...range });
    const summary = await callTool<{ totals: { orders: number; revenue: number }; groups: Array<{ label: string; revenue: number }> }>(
      "get_sales_summary",
      { group_by: "month", ...range },
    );
    const [kpis, trend] = dash.structuredContent!.blocks as [Extract<Dash["blocks"][number], { kind: "kpis" }>, Extract<Dash["blocks"][number], { kind: "monthly_trend" }>];
    expect(kpis.kpis.orders).toBe(summary.structuredContent!.totals.orders);
    expect(kpis.kpis.revenue).toBeCloseTo(summary.structuredContent!.totals.revenue, 2);
    expect(trend.groups).toEqual(summary.structuredContent!.groups);
  });

  it("refuses an unknown block, a repeated block, more than four blocks, or a company id", async () => {
    for (const args of [
      { blocks: ["html"] },
      { blocks: ["kpis", "kpis"] },
      { blocks: ["kpis", "monthly_trend", "top_products", "top_customers", "recent_orders"] },
      { blocks: [] },
    ]) {
      const r = await callTool("show_sales_dashboard", args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
    }
    const r = await callTool("show_sales_dashboard", { blocks: ["kpis"], org_id: "someone-else" });
    // Extra fields are stripped or refused; either way no other company is read.
    if (!r.isError) expect(JSON.stringify(r)).not.toContain("someone-else");
  });

  it("reports a bad date range as a recoverable error", async () => {
    const r = await callTool("show_sales_dashboard", { blocks: ["kpis"], from: "2026-05-01", to: "2026-01-01" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text.length).toBeGreaterThan(10);
  });

  it("gives a readable text answer with the same numbers, for clients without widgets", async () => {
    const r = await callTool<Dash>("show_sales_dashboard", { blocks: ["kpis", "top_products"] });
    const k = (r.structuredContent!.blocks[0] as Extract<Dash["blocks"][number], { kind: "kpis" }>).kpis;
    expect(r.content[0]!.text).toContain(`Revenue ${k.revenue.toFixed(2)} from ${k.orders} orders`);
    expect(r.content[0]!.text).toContain("Top products:");
  });
});

describe("tenant isolation in the dashboard", () => {
  let all: Company[];
  beforeAll(async () => {
    const { alice, carol, bob } = await setUpCompanies();
    all = [alice, carol, bob];
  });

  it("fills every block from the caller's own company only (shared and dedicated tiers)", async () => {
    for (const me of all) {
      const r = await callTool<Dash>("show_sales_dashboard", { blocks: ["recent_orders", "top_customers", "kpis"] }, asUser(me.user));
      expect(r.isError, r.content[0]?.text).toBeFalsy();
      const text = JSON.stringify(r);
      // Its own private order (dated today) is the newest one.
      expect(text, me.marker).toContain(me.privateOrderNo);
      for (const other of all.filter((o) => o !== me)) {
        expect(text, `${me.marker} saw ${other.marker}`).not.toContain(other.marker);
        expect(text, `${me.marker} saw ${other.privateOrderNo}`).not.toContain(other.privateOrderNo);
      }
    }
  });
});
