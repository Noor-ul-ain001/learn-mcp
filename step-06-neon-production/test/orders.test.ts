import { beforeAll, describe, expect, it } from "vitest";
import { callTool, currentUser } from "./mcp-client";
import { asConnector } from "./pg";
import { seedCompany } from "./sales-db";
import { SEEDED } from "./tool-matrix";

// list_orders, get_sales_summary and create_order against the real
// migrations, with the signed-in user's company seeded from the sample.

interface Order {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}
interface Page {
  orders: Order[];
  nextCursor: string | null;
}
interface Summary {
  groups: Array<{ label: string; orders: number; units: number; revenue: number }>;
  groups_in_range: number;
  totals: { orders: number; units: number; revenue: number };
}
interface Created {
  order_no: string;
  order_date: string;
  customer: string;
  lines: Array<{ line_no: number; product: string; quantity: number; unit_price: number; line_total: number }>;
  total: number;
}

const page = (args: Record<string, unknown>) => callTool<Page>("list_orders", args);
const summary = (args: Record<string, unknown>) => callTool<Summary>("get_sales_summary", args);
const create = (args: Record<string, unknown>) => callTool<Created>("create_order", args);

/** Rows of the caller's company in a table, read as the connector. */
const countRows = (table: string) =>
  asConnector(currentUser().orgId, async (client) => Number((await client.query(`select count(*) from ${table}`)).rows[0].count));

beforeAll(async () => {
  await seedCompany(currentUser().orgId);
});

describe("list_orders", () => {
  it("pages through every order exactly once, newest first", async () => {
    const seen: Order[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const result: Awaited<ReturnType<typeof page>> = await page({ limit: 50, ...(cursor ? { cursor } : {}) });
      expect(result.isError, result.content[0]?.text).toBeFalsy();
      seen.push(...result.structuredContent!.orders);
      cursor = result.structuredContent!.nextCursor;
      pages++;
    } while (cursor && pages < 20);

    expect(seen).toHaveLength(SEEDED.orders);
    expect(new Set(seen.map((o) => o.order_no)).size).toBe(SEEDED.orders);
    const dates = seen.map((o) => o.order_date);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(pages).toBe(Math.ceil(SEEDED.orders / 50));
  });

  it("says how to get the next page in the text, and ends with nextCursor null", async () => {
    const first = await page({ limit: 5 });
    expect(first.structuredContent!.orders).toHaveLength(5);
    expect(first.content[0]!.text).toContain(first.structuredContent!.nextCursor!);

    const last = await page({ customer: "Karachi Foods", from: "2026-01-01", to: "2026-01-31", limit: 50 });
    expect(last.structuredContent!.nextCursor).toBeNull();
    expect(last.content[0]!.text).toContain("last page");
  });

  it("filters by date range, customer and product", async () => {
    const jan = await page({ from: "2026-01-01", to: "2026-01-31", limit: 50 });
    for (const o of jan.structuredContent!.orders) expect(o.order_date).toMatch(/^2026-01-/);

    const karachi = await page({ customer: "karachi", limit: 50 });
    expect(karachi.structuredContent!.orders.length).toBeGreaterThan(0);
    for (const o of karachi.structuredContent!.orders) expect(o.customer).toMatch(/karachi/i);

    const oil = await page({ product: "Cooking Oil", limit: 50 });
    const all = await page({ limit: 50 });
    expect(oil.structuredContent!.orders.length).toBeGreaterThan(0);
    expect(oil.structuredContent!.orders.length).toBeLessThanOrEqual(all.structuredContent!.orders.length);
  });

  it("treats % and _ in a name as text, not a pattern", async () => {
    const result = await page({ customer: "%" });
    expect(result.structuredContent!.orders).toEqual([]);
  });

  it("returns a recoverable error for a bad cursor or a backwards range", async () => {
    const bad = await page({ cursor: "not-a-cursor" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toContain("without a cursor");

    const backwards = await page({ from: "2026-02-01", to: "2026-01-01" });
    expect(backwards.isError).toBe(true);
    expect(backwards.content[0]!.text).toContain("Swap them");
  });
});

describe("get_sales_summary", () => {
  it("gives the same totals as answer_business_question", async () => {
    const byMonth = await summary({ group_by: "month", limit: 36 });
    const aov = await callTool<{ rows: Array<{ orders: number; revenue: number }> }>("answer_business_question", { question: "average_order_value" });
    expect(byMonth.structuredContent!.totals.orders).toBe(aov.structuredContent!.rows[0]!.orders);
    expect(byMonth.structuredContent!.totals.revenue).toBeCloseTo(aov.structuredContent!.rows[0]!.revenue, 2);

    // All months fit, so the groups add up to the totals.
    const s = byMonth.structuredContent!;
    expect(s.groups.length).toBe(s.groups_in_range);
    expect(s.groups.reduce((sum, g) => sum + g.revenue, 0)).toBeCloseTo(s.totals.revenue, 2);
    const months = s.groups.map((g) => g.label);
    expect(months).toEqual([...months].sort());
  });

  it("ranks products and customers by revenue, and says when the list was cut", async () => {
    const products = await summary({ group_by: "product", limit: 3 });
    const p = products.structuredContent!;
    expect(p.groups).toHaveLength(3);
    expect(p.groups_in_range).toBe(SEEDED.products);
    expect(p.groups[0]!.revenue).toBeGreaterThanOrEqual(p.groups[1]!.revenue);
    expect(products.content[0]!.text).toContain(`showing 3 of ${SEEDED.products}`);

    const customers = await summary({ group_by: "customer", limit: 36 });
    expect(customers.structuredContent!.groups_in_range).toBe(SEEDED.customers);
  });

  it("filters by date range, and returns zeros, not an error, for a range with no sales", async () => {
    const jan = await summary({ group_by: "month", from: "2026-01-01", to: "2026-01-31" });
    expect(jan.structuredContent!.groups.map((g) => g.label)).toEqual(["2026-01"]);

    const empty = await summary({ group_by: "product", from: "2001-01-01", to: "2001-12-31" });
    expect(empty.isError).toBeFalsy();
    expect(empty.structuredContent!.totals).toEqual({ orders: 0, units: 0, revenue: 0 });
  });
});

describe("create_order", () => {
  it("saves the order and its lines, priced at today's list price, with the next order number", async () => {
    const result = await create({
      customer: "karachi foods",
      items: [
        { product: "Cooking Oil 1L", quantity: 3 },
        { product: "basmati rice 5kg", quantity: 1 },
      ],
    });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    const order = result.structuredContent!;
    expect(order.customer).toBe("Karachi Foods");
    expect(order.lines.map((l) => [l.line_no, l.product, l.quantity])).toEqual([
      [1, "Cooking Oil 1L", 3],
      [2, "Basmati Rice 5kg", 1],
    ]);
    // Cooking Oil's list price is 560 today, though older sales were at 520.
    expect(order.lines[0]!.unit_price).toBe(560);
    expect(order.total).toBeCloseTo(order.lines.reduce((s, l) => s + l.line_total, 0), 2);
    expect(order.order_no).toMatch(/^SO-\d{4,}$/);

    // It is the newest order now, with the same total list_orders computes from the database.
    const newest = (await page({ limit: 1 })).structuredContent!.orders[0]!;
    expect(newest.order_no).toBe(order.order_no);
    expect(newest.total).toBeCloseTo(order.total, 2);
    expect(newest.lines).toBe(2);

    const next = await create({ customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 1 }] });
    const n = (no: string) => Number(no.slice(3));
    expect(n(next.structuredContent!.order_no)).toBe(n(order.order_no) + 1);
  });

  it("saves nothing when any line is wrong (one transaction)", async () => {
    const orders = await countRows("orders");
    const items = await countRows("order_items");

    const result = await create({
      customer: "Karachi Foods",
      items: [
        { product: "Cooking Oil 1L", quantity: 1 },
        { product: "Golden Teapot", quantity: 1 },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('No product named "Golden Teapot"');
    // The error lists the real products, so the model can correct itself.
    expect(result.content[0]!.text).toContain("Cooking Oil 1L");

    expect(await countRows("orders")).toBe(orders);
    expect(await countRows("order_items")).toBe(items);
  });

  it.each([
    ["an unknown customer", { customer: "Nobody Such Traders", items: [{ product: "Cooking Oil 1L", quantity: 1 }] }, "No customer named"],
    ["a future date", { customer: "Karachi Foods", order_date: "2999-01-01", items: [{ product: "Cooking Oil 1L", quantity: 1 }] }, "in the future"],
    ["a product twice", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 1 }, { product: "cooking oil 1l", quantity: 2 }] }, "listed twice"],
  ])("refuses %s with a recoverable error", async (_what, args, message) => {
    const result = await create(args);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain(message);
  });

  it.each([
    ["no lines", { customer: "Karachi Foods", items: [] }],
    ["a zero quantity", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 0 }] }],
    ["a fractional quantity", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 1.5 }] }],
    ["a price", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 1L", quantity: 1, unit_price: 1 }] }],
    ["a bad date", { customer: "Karachi Foods", order_date: "31/01/2026", items: [{ product: "Cooking Oil 1L", quantity: 1 }] }],
  ])("rejects %s through its input schema", async (_what, args) => {
    const result = await create(args);
    expect(result.isError).toBe(true);
  });
});
