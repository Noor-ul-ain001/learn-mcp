import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { callerFrom } from "../caller";
import { readOnly } from "../db";
import { logToolFailure, toolError } from "../tool-errors";

// The five business tables, in the order they depend on each other. The list
// is fixed here: the tool reads the live definitions from Postgres's catalog,
// but only for these tables, so it never shows staging or the migration log.
const TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;
type TableName = (typeof TABLES)[number];

const PURPOSE: Record<TableName, string> = {
  categories: "Product groups, such as Grains or Oils.",
  products: "What the company sells, each in one category, with today's list price.",
  customers: "Who buys, each with one email and one city.",
  orders: "One row per order: which customer, on which date.",
  order_items: "One row per line of an order: product, quantity and the price actually charged.",
};

const tableSchema = z.object({
  name: z.enum(TABLES),
  purpose: z.string(),
  rowsInYourCompany: z.number().int().describe("Rows this company owns in the table."),
  columns: z.array(z.object({ name: z.string(), type: z.string(), notNull: z.boolean() })),
  primaryKey: z.string(),
  foreignKeys: z.array(z.string()),
  unique: z.array(z.string()),
  checks: z.array(z.string()),
});
const outputSchema = z.object({ tables: z.array(tableSchema) });
type Output = z.infer<typeof outputSchema>;

interface ColumnRow extends Record<string, unknown> {
  table_name: TableName;
  column_name: string;
  data_type: string;
  not_null: boolean;
}
interface ConstraintRow extends Record<string, unknown> {
  table_name: TableName;
  kind: "p" | "f" | "u" | "c";
  definition: string;
}
interface CountRow extends Record<string, unknown> {
  table_name: TableName;
  n: number;
}

export function registerDescribeSchema(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the sales database: its tables (categories, products, customers, orders, order_items), their columns and types, " +
        "primary keys, foreign keys, UNIQUE and CHECK rules, and how many rows the signed-in user's company has in each. " +
        "Use this when the user asks how the data is organised, what a table or key means, or why every key includes org_id.",
      inputSchema: z.object({
        table: z.enum(TABLES).optional().describe("Describe only this table. Leave out to describe all five."),
      }),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ table }, ctx) => {
      const caller = callerFrom(ctx);
      const wanted: TableName[] = table ? [table] : [...TABLES];

      let columns: ColumnRow[], constraints: ConstraintRow[], counts: CountRow[];
      try {
        [columns, constraints, counts] = await readOnly(async (query) => [
          await query<ColumnRow>(
            `select c.relname as table_name, a.attname as column_name,
                    format_type(a.atttypid, a.atttypmod) as data_type, a.attnotnull as not_null
             from pg_class c
             join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
             join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
             where c.relname = any($1::text[])
             order by c.relname, a.attnum`,
            [wanted],
          ),
          await query<ConstraintRow>(
            `select c.relname as table_name, k.contype as kind, pg_get_constraintdef(k.oid) as definition
             from pg_constraint k
             join pg_class c on c.oid = k.conrelid
             join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
             where c.relname = any($1::text[]) and k.contype in ('p', 'f', 'u', 'c')
             order by c.relname, k.contype, k.conname`,
            [wanted],
          ),
          // Fixed table names, so no name ever comes from input into the SQL.
          await query<CountRow>(
            `select 'categories' as table_name, count(*)::int as n from categories where org_id = $1
             union all select 'products', count(*)::int from products where org_id = $1
             union all select 'customers', count(*)::int from customers where org_id = $1
             union all select 'orders', count(*)::int from orders where org_id = $1
             union all select 'order_items', count(*)::int from order_items where org_id = $1`,
            [caller.orgId],
          ),
        ]);
      } catch (error) {
        logToolFailure("describe_schema", error);
        return toolError("The sales database could not be reached just now. Try describe_schema again in a moment.");
      }

      const output: Output = {
        tables: wanted.map((name) => {
          const mine = constraints.filter((k) => k.table_name === name);
          const of = (kind: ConstraintRow["kind"]) => mine.filter((k) => k.kind === kind).map((k) => k.definition);
          return {
            name,
            purpose: PURPOSE[name],
            rowsInYourCompany: counts.find((c) => c.table_name === name)?.n ?? 0,
            columns: columns
              .filter((c) => c.table_name === name)
              .map((c) => ({ name: c.column_name, type: c.data_type, notNull: c.not_null })),
            primaryKey: of("p")[0] ?? "",
            foreignKeys: of("f"),
            unique: of("u"),
            checks: of("c"),
          };
        }),
      };

      const text = output.tables
        .map(
          (t) =>
            `${t.name} (${t.rowsInYourCompany} rows in your company): ${t.purpose}\n` +
            `  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.notNull ? " not null" : ""}`).join(", ")}\n` +
            `  ${t.primaryKey}` +
            (t.foreignKeys.length ? `\n  ${t.foreignKeys.join("\n  ")}` : "") +
            (t.unique.length ? `\n  ${t.unique.join("\n  ")}` : ""),
        )
        .join("\n\n");
      return {
        content: [{ type: "text", text: `${text}\n\nEvery key starts with org_id, so a row can only point at rows of the same company.` }],
        structuredContent: output,
      };
    },
  );
}
