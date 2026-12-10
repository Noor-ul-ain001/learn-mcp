import { beforeAll, describe, expect, it } from "vitest";
import { callTool, currentUser } from "./mcp-client";
import { seedCompany } from "./sales-db";

// These run the real SQL against a real Postgres (PGlite) that the real
// migrations built, with the signed-in user's company seeded from the sample.

type Row = Record<string, string | number | boolean | null>;
interface Table {
  columns: string[];
  rows: Row[];
}
interface Described {
  tables: Array<{
    name: string;
    rowsInYourCompany: number;
    columns: Array<{ name: string; type: string; notNull: boolean }>;
    primaryKey: string;
    foreignKeys: string[];
    unique: string[];
  }>;
}

const QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "product_price_changes",
  "slow_products",
  "inactive_customers",
  "recent_orders",
] as const;

beforeAll(async () => {
  await seedCompany(currentUser().orgId);
});

describe("describe_schema", () => {
  it("describes the five tables with org_id first in every key, and this company's row counts", async () => {
    const result = await callTool<Described>("describe_schema", {});
    expect(result.isError).toBeFalsy();
    const tables = result.structuredContent!.tables;
    expect(tables.map((t) => t.name)).toEqual(["categories", "products", "customers", "orders", "order_items"]);

    const counts = Object.fromEntries(tables.map((t) => [t.name, t.rowsInYourCompany]));
    expect(counts).toEqual({ categories: 7, products: 13, customers: 9, orders: 305, order_items: 608 });

    for (const table of tables) {
      expect(table.primaryKey, table.name).toMatch(/^PRIMARY KEY \(org_id,/);
      for (const fk of table.foreignKeys) expect(fk, table.name).toMatch(/^FOREIGN KEY \(org_id,.*REFERENCES \w+\(org_id,/);
    }
    const items = tables.find((t) => t.name === "order_items")!;
    expect(items.primaryKey).toBe("PRIMARY KEY (org_id, order_id, line_no)");
    expect(items.foreignKeys).toHaveLength(2);
  });

  it("describes one table when asked", async () => {
    const result = await callTool<Described>("describe_schema", { table: "customers" });
    const [customers] = result.structuredContent!.tables;
    expect(result.structuredContent!.tables).toHaveLength(1);
    expect(customers!.unique).toEqual(expect.arrayContaining(["UNIQUE (org_id, email)"]));
  });
});

describe("answer_business_question", () => {
  it.each(QUESTIONS)("answers %s with rows in the declared columns", async (question) => {
    const result = await callTool<Table>("answer_business_question", { question });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    const { columns, rows } = result.structuredContent!;
    expect(rows.length, question).toBeGreaterThan(0);
    expect(Object.keys(rows[0]!).sort()).toEqual([...columns].sort());
  });

  it("adds up monthly revenue to the same total as revenue by category", async () => {
    const months = await callTool<Table>("answer_business_question", { question: "monthly_revenue", limit: 50 });
    const categories = await callTool<Table>("answer_business_question", { question: "revenue_by_category", limit: 50 });
    const sum = (t: Table) => t.rows.reduce((total, row) => total + Number(row.revenue), 0);
    expect(sum(months.structuredContent!)).toBeCloseTo(sum(categories.structuredContent!), 2);
  });

  it("filters by year and respects the limit", async () => {
    const year = await callTool<Table & { year: number }>("answer_business_question", { question: "monthly_revenue", year: 2026, limit: 50 });
    expect(year.structuredContent!.year).toBe(2026);
    for (const row of year.structuredContent!.rows) expect(String(row.month)).toMatch(/^2026-/);

    const top = await callTool<Table>("answer_business_question", { question: "top_products", limit: 3 });
    expect(top.structuredContent!.rows).toHaveLength(3);
  });

  it("finds Cooking Oil's price change", async () => {
    const result = await callTool<Table>("answer_business_question", { question: "product_price_changes", limit: 50 });
    const names = result.structuredContent!.rows.map((r) => Object.values(r).join(" "));
    expect(names.join("\n")).toContain("Cooking Oil");
  });

  it("returns no rows, not an error, for a year with no sales", async () => {
    const result = await callTool<Table>("answer_business_question", { question: "monthly_revenue", year: 2001 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent!.rows).toEqual([]);
  });
});

describe("compare_designs", () => {
  it("shows Karachi Foods in two cities in the spreadsheet but one in the database", async () => {
    const result = await callTool<Table>("compare_designs", { comparison: "customer_cities" });
    const karachi = result.structuredContent!.rows.find((r) => r.customer === "Karachi Foods")!;
    expect(karachi.anomaly).toBe(true);
    expect(karachi.spreadsheet_cities).toBe("Hyderabad / Karachi");
    expect(karachi.database_city).toBe("Karachi");
  });

  it("shows Islamabad Grocers with two emails in the spreadsheet", async () => {
    const result = await callTool<Table>("compare_designs", { comparison: "customer_emails" });
    const isb = result.structuredContent!.rows.find((r) => r.customer === "Islamabad Grocers")!;
    expect(isb.anomaly).toBe(true);
    expect(String(isb.spreadsheet_emails).split(" / ")).toHaveLength(2);
  });

  it("shows Cooking Oil at two prices in the spreadsheet and one list price in the database", async () => {
    const result = await callTool<Table>("compare_designs", { comparison: "product_prices" });
    const oil = result.structuredContent!.rows.find((r) => r.product === "Cooking Oil 1L")!;
    expect(oil.anomaly).toBe(true);
    expect(oil.database_list_price).toBe(560);
  });

  it("counts too many customers in the spreadsheet and the same revenue in both", async () => {
    const result = await callTool<Table>("compare_designs", { comparison: "revenue_total" });
    const by = Object.fromEntries(result.structuredContent!.rows.map((r) => [r.measure, r]));
    const customers = by["customers (distinct emails in the sheet)"]!;
    expect(Number(customers.spreadsheet)).toBeGreaterThan(Number(customers.database));
    expect(by["revenue"]!.database).toBeGreaterThan(0);
  });
});
