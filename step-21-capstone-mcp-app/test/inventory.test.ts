import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndConnect, type SignedInUser } from "./auth-flow";
import { callTool } from "./mcp-client";
import { seedCompany } from "./inventory-db";
import { asUser, joinAsMember } from "./tenancy/companies";

// The core: stock levels from the movement history, the reorder rule, and
// the catalogue, through the tools, against the seeded sample company.

type Row = { sku: string; name: string; on_hand: number; reorder_point: number; on_order: number; status: "ok" | "low" | "out" };

let boss: SignedInUser;
beforeAll(async () => {
  boss = await signUpAndConnect("Iqra Inventory");
  await seedCompany(boss.orgId);
});

const product = async (sku: string) => (await callTool<{ product: Row; movements: Array<{ kind: string; quantity: number; note: string | null }> }>("get_product", { product: sku }, asUser(boss))).structuredContent!;

describe("stock levels", () => {
  it("accepts the user's own words for a product when they match only one, and refuses a vague name", async () => {
    // 'iodised salt' matches only 'Iodised Salt 800g'.
    const before = (await product("SALT-800G")).product.on_hand;
    const loose = await callTool<{ on_hand_after: number }>("record_stock_movement", { product: "iodised salt", kind: "adjustment", quantity: -1, note: "loose name test" }, asUser(boss));
    expect(loose.isError, JSON.stringify(loose.content)).toBeFalsy();
    expect(loose.structuredContent!.on_hand_after).toBe(before - 1);
    // 'cooking oil' matches both the 1L and the 5L: refused, nothing written.
    const oil1 = (await product("OIL-1L")).product.on_hand;
    const vague = await callTool("record_stock_movement", { product: "cooking oil", kind: "adjustment", quantity: -1 }, asUser(boss));
    expect(vague.isError).toBe(true);
    expect((await product("OIL-1L")).product.on_hand).toBe(oil1);
    // LIKE wildcards are plain text, not patterns.
    expect((await callTool("record_stock_movement", { product: "%", kind: "adjustment", quantity: -1 }, asUser(boss))).isError).toBe(true);
  });

  it("lists the most urgent products first, with a status that matches the numbers", async () => {
    const list = await callTool<{ products: Row[]; low_stock_count: number }>("list_products", { limit: 100 }, asUser(boss));
    const rows = list.structuredContent!.products;
    expect(rows.length).toBe(16);
    const rank = { out: 0, low: 1, ok: 2 } as const;
    for (let i = 1; i < rows.length; i++) expect(rank[rows[i]!.status]).toBeGreaterThanOrEqual(rank[rows[i - 1]!.status]);
    for (const r of rows) expect(r.status, r.sku).toBe(r.on_hand === 0 ? "out" : r.on_hand <= r.reorder_point ? "low" : "ok");
    expect(list.structuredContent!.low_stock_count).toBe(rows.filter((r) => r.status !== "ok").length);
    // The sample data has at least one product out and some low (db/migrations/0003).
    expect(rows.some((r) => r.status === "out")).toBe(true);
  });

  it("filters by status, search and supplier, and pages with a cursor", async () => {
    const low = (await callTool<{ products: Row[] }>("list_products", { status: "low", limit: 100 }, asUser(boss))).structuredContent!.products;
    expect(low.every((r) => r.status !== "ok")).toBe(true);
    const out = (await callTool<{ products: Row[] }>("list_products", { status: "out" }, asUser(boss))).structuredContent!.products;
    expect(out.every((r) => r.on_hand === 0)).toBe(true);
    const rice = (await callTool<{ products: Row[] }>("list_products", { search: "rice" }, asUser(boss))).structuredContent!.products;
    expect(rice.map((r) => r.sku).sort()).toEqual(["RICE-25KG", "RICE-5KG"]);
    const tea = (await callTool<{ products: Row[] }>("list_products", { supplier: "northern" }, asUser(boss))).structuredContent!.products;
    expect(tea.map((r) => r.sku).sort()).toEqual(["TEA-900G", "TEA-GREEN"]);

    const page1 = await callTool<{ products: Row[]; nextCursor: string | null }>("list_products", { limit: 10 }, asUser(boss));
    const page2 = await callTool<{ products: Row[]; nextCursor: string | null }>("list_products", { limit: 10, cursor: page1.structuredContent!.nextCursor! }, asUser(boss));
    expect(page2.structuredContent!.products).toHaveLength(6);
    expect(page2.structuredContent!.nextCursor).toBeNull();
    const all = [...page1.structuredContent!.products, ...page2.structuredContent!.products].map((r) => r.sku);
    expect(new Set(all).size).toBe(16);
    expect((await callTool("list_products", { cursor: "not-a-cursor" }, asUser(boss))).isError).toBe(true);
  });

  it("counts units on sent purchase orders as on order (PO-0002 in the sample data)", async () => {
    expect((await product("SUGAR-1KG")).product.on_order).toBe(400);
    expect((await product("BISC-CTN")).product.on_order).toBe(40);
  });
});

describe("stock movements", () => {
  it("records a sale, an adjustment and a count, each as a new row of history", async () => {
    const start = (await product("SALT-800G")).product.on_hand;
    const sale = await callTool<{ on_hand_after: number; change: number }>("record_stock_movement", { product: "SALT-800G", kind: "sale", quantity: 5 }, asUser(boss));
    expect(sale.structuredContent).toMatchObject({ change: -5, on_hand_after: start - 5 });
    const adjust = await callTool<{ on_hand_after: number }>("record_stock_movement", { product: "Iodised Salt 800g", kind: "adjustment", quantity: -2, note: "2 packs torn" }, asUser(boss));
    expect(adjust.structuredContent!.on_hand_after).toBe(start - 7);
    const count = await callTool<{ on_hand_after: number; change: number }>("record_stock_movement", { product: "salt-800g", kind: "count", quantity: start }, asUser(boss));
    expect(count.structuredContent).toMatchObject({ change: 7, on_hand_after: start });
    const history = (await product("SALT-800G")).movements.slice(0, 3).map((m) => [m.kind, m.quantity]);
    expect(history).toEqual([["count", 7], ["adjustment", -2], ["sale", -5]]);
  });

  it("records nothing for a count that matches, and refuses taking out more than is there", async () => {
    const now = (await product("OIL-5L")).product.on_hand;
    const same = await callTool<{ change: number }>("record_stock_movement", { product: "OIL-5L", kind: "count", quantity: now }, asUser(boss));
    expect(same.structuredContent!.change).toBe(0);
    expect(same.content[0]!.text).toContain("nothing was recorded");
    const tooMany = await callTool("record_stock_movement", { product: "OIL-5L", kind: "sale", quantity: now + 1 }, asUser(boss));
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content[0]!.text).toContain("Nothing was recorded");
    expect((await product("OIL-5L")).product.on_hand).toBe(now);
  });
});

describe("the catalogue", () => {
  it("lets a manager add a supplier and a product, and change its reorder rule", async () => {
    expect((await callTool("add_supplier", { name: "Quetta Dry Fruits", lead_time_days: 9, terms: "Net 30" }, asUser(boss))).isError).toBeFalsy();
    expect((await callTool("add_supplier", { name: "quetta dry fruits" }, asUser(boss))).content[0]!.text).toMatch(/already|could not/);
    const added = await callTool("add_product", { sku: "ALMOND-500", name: "Almonds 500g", unit: "pack", unit_cost: 1450, reorder_point: 10, reorder_qty: 30, supplier: "Quetta Dry Fruits" }, asUser(boss));
    expect(added.isError, added.content[0]?.text).toBeFalsy();
    // A new product has no stock, so it is out and needs reordering.
    expect((await product("ALMOND-500")).product).toMatchObject({ on_hand: 0, status: "out" });
    const rule = await callTool<{ reorder_point: number; reorder_qty: number }>("set_reorder_rule", { product: "ALMOND-500", reorder_point: 4 }, asUser(boss));
    expect(rule.structuredContent).toMatchObject({ reorder_point: 4, reorder_qty: 30 });
    const form = await callTool<{ suppliers: Array<{ name: string; lines: Array<{ sku: string; suggested_qty: number }> }> }>("open_reorder_form", { supplier: "Quetta" }, asUser(boss));
    const line = form.structuredContent!.suppliers.find((s) => s.name === "Quetta Dry Fruits")!.lines.find((l) => l.sku === "ALMOND-500")!;
    expect(line.suggested_qty).toBeGreaterThanOrEqual(30);
  });

  it("refuses catalogue changes from staff, but lets them record stock and raise orders", async () => {
    const staff = await joinAsMember(boss, "Saad Staff");
    for (const [tool, args] of [
      ["add_supplier", { name: "Staff Supplier" }],
      ["add_product", { sku: "STAFF-1", name: "Staff Item", unit_cost: 1 }],
      ["set_reorder_rule", { product: "OIL-1L", reorder_point: 1 }],
      ["update_company_settings", { deliveryReminderDays: 9 }],
    ] as const) {
      const result = await callTool(tool, args, asUser(staff));
      expect(result.isError, tool).toBe(true);
      expect(result.content[0]!.text, tool).toContain("Forbidden (403)");
    }
    expect((await callTool("record_stock_movement", { product: "OIL-1L", kind: "sale", quantity: 1 }, asUser(staff))).isError).toBeFalsy();
    expect((await callTool("create_purchase_order", { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity: 12 }] }, asUser(staff))).isError).toBeFalsy();
  });
});
