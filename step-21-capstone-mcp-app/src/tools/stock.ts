import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, ToolInputError } from "../db";
import { dashboardData, findProduct, lowStockCount, recentMovements, recordMovement, stockOf, stockPage } from "../inventory/store";
import { containsPattern, decodeCursor, encodeCursor, tableText } from "../inventory/text";
import { readSettings } from "../settings";
import { logToolFailure, toolError } from "../tool-errors";
import { dashboardSchema, stockListSchema, stockRowSchema, WIDGET_URIS, type StockList } from "../widgets/contracts";

// Stock: what is on the shelf, how it changed, and the at-a-glance dashboard.
// Every handler reaches Neon only through forTenant() (src/db.ts), so the
// company comes from the verified token and row-level security is on.

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const UNREACHABLE = "The inventory database could not be reached just now. Nothing was changed. Try again in a moment.";

const productRef = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe('The product\'s SKU (for example "OIL-1L"), its name ("Cooking Oil 1L"), or the user\'s own words for it ("basmati rice") when they match only one product. Pass it straight through: no need to look the product up first. If several products match, the call is refused and you should ask which one.');

const stockColumns = ["sku", "name", "on_hand", "reorder_point", "on_order", "status", "supplier"];

export function registerListProducts(server: McpServer): void {
  registerAppTool(
    server,
    "list_products",
    {
      title: "List products and stock",
      description:
        "List the company's products with their stock on hand, reorder point, units already on order and status (ok, low or out), most urgent first, " +
        "and show them as an interactive stock table. Use it when the user asks what is in stock, what is running low, or for one supplier's products " +
        '("what\'s low?", "show me the rice stock", "what do we buy from Punjab Oil Mills?"). ' +
        "Filter with search (name or SKU), supplier, or status low (includes out) / out. When nextCursor is not null, call again with cursor for the next page. " +
        "For one product's history use get_product; to reorder, use open_reorder_form.",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(100).optional().describe("Only products whose name or SKU contains this text."),
        supplier: z.string().trim().min(1).max(200).optional().describe("Only products from suppliers whose name contains this text."),
        status: z.enum(["all", "low", "out"]).optional().describe("low: at or below the reorder point (including out of stock); out: none left. Default all."),
        limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`Products per page. Default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}.`),
        cursor: z.string().min(1).max(100).optional().describe("nextCursor from the previous list_products result, with the same filters. Leave out for the first page."),
      }),
      outputSchema: stockListSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.stockTable } },
    },
    async ({ search, supplier, status, limit, cursor }, ctx) => {
      const offset = cursor === undefined ? 0 : decodeCursor(cursor);
      if (offset === null) return toolError("That cursor isn't one list_products made. Call list_products again without a cursor.");
      const pageSize = limit ?? DEFAULT_LIMIT;
      try {
        const { settings } = await readSettings(ctx);
        const output: StockList = await forTenant(ctx, async (query, caller) => {
          const page = await stockPage(query, caller.orgId, { search: containsPattern(search), supplier: containsPattern(supplier), status: status ?? "all", limit: pageSize, offset });
          return {
            currency: settings.currency,
            products: page.rows,
            low_stock_count: await lowStockCount(query, caller.orgId),
            nextCursor: page.more ? encodeCursor(offset + pageSize) : null,
          };
        });
        const heading = `${output.products.length} product(s), most urgent first. ${output.low_stock_count} product(s) in the company are at or below their reorder point.`;
        const more = output.nextCursor ? `\nMore: call list_products again with cursor "${output.nextCursor}" and the same filters.` : "";
        return { content: [{ type: "text", text: tableText(heading, stockColumns, output.products) + more }], structuredContent: output };
      } catch (error) {
        logToolFailure("list_products", error, ctx);
        return toolError(UNREACHABLE);
      }
    },
  );
}

const productOutput = z.object({
  product: stockRowSchema,
  movements: z.array(z.object({ at: z.string(), quantity: z.number().int(), kind: z.string(), note: z.string().nullable(), po_number: z.string().nullable() })).describe("The latest 10, newest first."),
});

export function registerGetProduct(server: McpServer): void {
  server.registerTool(
    "get_product",
    {
      title: "Get one product",
      description:
        "Show one product's stock on hand, reorder rule, supplier, units on order, and its last 10 stock movements (sales, receipts, adjustments, counts). " +
        "Use it when the user asks about one product's stock or why it changed.",
      inputSchema: z.object({ product: productRef }),
      outputSchema: productOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ product }, ctx) => {
      try {
        const result = await forTenant(ctx, async (query, caller) => {
          const found = await findProduct(query, caller.orgId, product);
          if (!found) return null;
          return { product: (await stockOf(query, caller.orgId, found.product_id))!, movements: await recentMovements(query, caller.orgId, found.product_id) };
        });
        if (!result) return toolError(`No product "${product}" in your company. Use list_products with search to find it.`);
        const p = result.product;
        const text = tableText(
          `${p.name} (${p.sku}): ${p.on_hand} ${p.unit} on hand, status ${p.status}. Reorder at ${p.reorder_point}, usual order ${p.reorder_qty}. On order: ${p.on_order}. Supplier: ${p.supplier ?? "none set"}.\nLatest movements:`,
          ["at", "kind", "quantity", "po_number", "note"],
          result.movements,
        );
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        logToolFailure("get_product", error, ctx);
        return toolError(UNREACHABLE);
      }
    },
  );
}

const movementOutput = z.object({
  sku: z.string(),
  name: z.string(),
  kind: z.enum(["sale", "adjustment", "count"]),
  change: z.number().int(),
  on_hand_before: z.number().int(),
  on_hand_after: z.number().int(),
});

export function registerRecordStockMovement(server: McpServer): void {
  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Record a change to one product's stock: a sale (quantity taken out), an adjustment (a positive or negative correction, for example damaged goods: -3), " +
        "or a count (the quantity actually on the shelf; the difference is recorded). Stock can't go below zero. " +
        "Deliveries against a purchase order are recorded with receive_delivery instead. Only call it when the user has told you the movement.",
      inputSchema: z.strictObject({
        product: productRef,
        kind: z.enum(["sale", "adjustment", "count"]),
        quantity: z.number().int().min(-1_000_000).max(1_000_000).describe("sale: units sold (1 or more). adjustment: signed change, not 0. count: units counted on the shelf (0 or more)."),
        note: z.string().trim().max(500).optional().describe("Why, in the user's words, for example \"3 bottles damaged in the store room\"."),
      }),
      outputSchema: movementOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ product, kind, quantity, note }, ctx) => {
      if (kind === "count" && quantity < 0) return toolError("A count is the number on the shelf, so it can't be negative.");
      try {
        const result = await forTenant(ctx, (query, caller) => recordMovement(query, caller, { product, kind, quantity, note: note ?? null }), { write: true });
        const text =
          result.change === 0
            ? `${result.name}: the count matches the system (${result.on_hand_after}), so nothing was recorded.`
            : `Recorded a ${kind} of ${result.change > 0 ? "+" : ""}${result.change} for ${result.name} (${result.sku}). Stock is now ${result.on_hand_after} (was ${result.on_hand_before}).`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        if (error instanceof ToolInputError) return toolError(error.message);
        logToolFailure("record_stock_movement", error, ctx);
        return toolError(UNREACHABLE);
      }
    },
  );
}

export function registerShowInventoryDashboard(server: McpServer): void {
  registerAppTool(
    server,
    "show_inventory_dashboard",
    {
      title: "Show the inventory dashboard",
      description:
        "Show an at-a-glance inventory dashboard: stock value, how many products are low or out, open and overdue purchase orders, the most urgent products to reorder, " +
        "and units in and out per day for the last 14 days. Use it for overview questions (\"how is the stockroom doing?\", \"give me today's stock summary\", \"what needs attention?\"). " +
        "For a list of products use list_products; for one purchase order use get_purchase_order.",
      inputSchema: z.object({}),
      outputSchema: dashboardSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.dashboard } },
    },
    async (_args, ctx) => {
      try {
        const { settings } = await readSettings(ctx);
        const data = await forTenant(ctx, (query, caller) => dashboardData(query, caller.orgId));
        const output = { currency: settings.currency, ...data };
        const k = output.kpis;
        const text =
          `Inventory dashboard: stock worth ${settings.currency} ${k.stock_value.toFixed(2)} across ${k.products} products. ` +
          `${k.low_stock} low and ${k.out_of_stock} out of stock. ${k.open_pos} open purchase order(s), ${k.overdue_pos} overdue.\n` +
          tableText("Most urgent to reorder:", ["sku", "name", "on_hand", "reorder_point", "on_order", "status"], output.low_stock);
        return { content: [{ type: "text", text }], structuredContent: output };
      } catch (error) {
        logToolFailure("show_inventory_dashboard", error, ctx);
        return toolError(UNREACHABLE);
      }
    },
  );
}
