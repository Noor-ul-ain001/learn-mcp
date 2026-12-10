import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { readSettings } from "../settings";
import { logToolFailure, toolError } from "../tool-errors";
import { MAX_ORDER_LINES, orderFormSchema, WIDGET_URIS, type OrderForm } from "../widgets/contracts";

// Opens the OrderForm widget. The tool itself writes nothing: it returns the
// caller's company's customers and products (the form's pick lists) and the
// model's best guess at the order, matched to real names. The order is only
// created when the USER presses "Create order" in the widget, which calls
// create_order through the host with the same access token, so create_order
// resolves the company from the token again, exactly as for the model.

/** A company has a few dozen customers and products in this bootcamp; cap the lists so the payload stays small. */
const MAX_CHOICES = 200;

const inputSchema = z.object({
  customer: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("The customer the user mentioned, if any, to pre-select. Leave out if they didn't say."),
  items: z
    .array(
      z.strictObject({
        product: z.string().trim().min(1).max(200).describe("A product the user mentioned, to pre-fill a line."),
        quantity: z.number().int().min(1).max(10_000).optional().describe("Its quantity, if the user said. Default 1."),
      }),
    )
    .max(MAX_ORDER_LINES)
    .optional()
    .describe("Products and quantities the user mentioned, to pre-fill the form. Leave out if they didn't say."),
});

interface CustomerRow extends Record<string, unknown> {
  name: string;
  city: string;
}
interface ProductRow extends Record<string, unknown> {
  name: string;
  sku: string | null;
  list_price: number;
}

/** The one choice that matches a name: an exact match (any case), else the only one containing it. */
function matchName<T extends { name: string }>(choices: T[], wanted: string): T | undefined {
  const w = wanted.toLowerCase();
  const exact = choices.find((c) => c.name.toLowerCase() === w);
  if (exact) return exact;
  const partial = choices.filter((c) => c.name.toLowerCase().includes(w));
  return partial.length === 1 ? partial[0] : undefined;
}

export function registerOpenOrderForm(server: McpServer): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Show an interactive order-entry form for the signed-in user's company, with its customers and products to pick from and today's prices, " +
        "pre-filled with any customer, products and quantities the user already mentioned. The user checks the order and presses Create order themselves; " +
        "nothing is saved until they do. Use it when the user wants to enter, place or draft an order (\"I need to put in an order\", \"new order for Karachi Foods\"). " +
        "To create an order the user has already fully confirmed in the chat, call create_order directly.",
      inputSchema,
      outputSchema: orderFormSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.orderForm } },
    },
    async ({ customer, items }, ctx) => {
      let customers: CustomerRow[], products: ProductRow[], currency: string;
      try {
        [customers, products] = await forTenant(ctx, async (query, caller) => [
          await query<CustomerRow>("select name, city from customers where org_id = $1 order by name limit $2", [caller.orgId, MAX_CHOICES]),
          await query<ProductRow>(
            "select name, sku, list_price::float8 as list_price from products where org_id = $1 order by name limit $2",
            [caller.orgId, MAX_CHOICES],
          ),
        ]);
        currency = (await readSettings(ctx)).settings.currency;
      } catch (error) {
        logToolFailure("open_order_form", error, ctx);
        return toolError("The sales database could not be reached just now, so the order form can't be filled. Try open_order_form again in a moment.");
      }

      // Match the model's guesses to this company's real names. Anything that
      // matches nothing is reported, never invented and never looked up elsewhere.
      const unmatched: string[] = [];
      const draftCustomer = customer ? (matchName(customers, customer)?.name ?? null) : null;
      if (customer && !draftCustomer) unmatched.push(customer);
      const draftItems: OrderForm["draft"]["items"] = [];
      for (const item of items ?? []) {
        const product = matchName(products, item.product);
        if (!product) unmatched.push(item.product);
        else if (!draftItems.some((d) => d.product === product.name)) draftItems.push({ product: product.name, quantity: item.quantity ?? 1 });
      }

      const output: OrderForm = {
        currency,
        customers,
        products,
        draft: { customer: draftCustomer, items: draftItems },
        unmatched,
      };
      const prefilled =
        draftCustomer || draftItems.length > 0
          ? ` Pre-filled: ${draftCustomer ?? "no customer"}; ${draftItems.map((d) => `${d.quantity} × ${d.product}`).join(", ") || "no lines"}.`
          : "";
      const notFound = unmatched.length > 0 ? ` Not found in this company, so not pre-filled: ${unmatched.map((u) => `"${u}"`).join(", ")}.` : "";
      const text =
        `Opened the order form with ${customers.length} customer(s) and ${products.length} product(s), prices in ${currency}.${prefilled}${notFound} ` +
        "Nothing is saved until the user presses Create order in the form. If no form is shown, ask the user for the customer, products and quantities, confirm them, then call create_order.";
      return { content: [{ type: "text", text }], structuredContent: output };
    },
  );
}
