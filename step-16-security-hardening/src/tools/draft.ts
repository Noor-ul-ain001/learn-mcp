import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, ToolInputError } from "../db";
import { requestDelivery } from "../events/outbox";
import { tenantFrom } from "../tenant";
import { dateSchema, todayUtc } from "../sales/filters";
import { tableText } from "../sales/table-result";
import { DRAFT_TTL_MS, MAX_DRAFT_LINES, type Draft } from "../state/user-state";
import { userState } from "../state/user-state-client";
import { logToolFailure, toolError } from "../tool-errors";
import { createdOrderSchema } from "../widgets/contracts";
import { confirmationTokenSchema, requireConfirmation } from "../security/confirm";
import { saveOrder } from "./create-order";

// A draft order built over several messages (step 11). The draft lives in
// the caller's UserState Durable Object (src/state/user-state.ts), named from
// the verified company and user, so it survives between tool calls while the
// /mcp handler stays stateless. Names are checked against the caller's
// company before they go into the draft; prices are read at view and submit
// time, so the draft never holds a price the model could have chosen.

const draftLineOut = z.object({
  product: z.string(),
  quantity: z.number().int(),
  unit_price: z.number().nullable().describe("Today's list price; null if the product no longer exists."),
  line_total: z.number().nullable(),
});
const draftOut = z
  .object({
    customer: z.string().nullable(),
    lines: z.array(draftLineOut),
    estimated_total: z.number().describe("At today's list prices; the order is priced again when it is submitted."),
    updated_at: z.string().describe("ISO time of the last change."),
    expires_at: z.string().describe("ISO time the draft is cleared if nothing changes it."),
  })
  .nullable()
  .describe("The draft, or null when there is none.");
const draftOutput = z.object({ draft: draftOut });
type DraftOut = z.infer<typeof draftOut>;

const lineIn = z.strictObject({
  product: z.string().trim().min(1).max(200).describe('The exact name of an existing product, for example "Cooking Oil 1L". Case doesn\'t matter.'),
  quantity: z.number().int().min(0).max(10_000).describe("The new quantity for this product in the draft; 0 removes it."),
});

/** Prices the draft's lines with today's list prices from the caller's company. */
async function describeDraft(ctx: Parameters<typeof userState>[0], draft: Draft | null): Promise<DraftOut> {
  if (!draft) return null;
  const prices = await forTenant(ctx, (query, caller) =>
    query<{ name: string; list_price: number }>("select name, list_price::float8 as list_price from products where org_id = $1 and name = any($2::text[])", [
      caller.orgId,
      draft.lines.map((l) => l.product),
    ]),
  );
  const byName = new Map(prices.map((p) => [p.name, p.list_price]));
  const lines = draft.lines.map((l) => {
    const price = byName.get(l.product) ?? null;
    return { product: l.product, quantity: l.quantity, unit_price: price, line_total: price === null ? null : Math.round(price * l.quantity * 100) / 100 };
  });
  return {
    customer: draft.customer,
    lines,
    estimated_total: Math.round(lines.reduce((sum, l) => sum + (l.line_total ?? 0), 0) * 100) / 100,
    updated_at: new Date(draft.updatedAt).toISOString(),
    expires_at: new Date(draft.updatedAt + DRAFT_TTL_MS).toISOString(),
  };
}

function draftText(heading: string, draft: DraftOut): string {
  if (!draft) return `${heading}\nThere is no draft order. Start one with add_to_draft.`;
  const who = draft.customer ? `Customer: ${draft.customer}.` : "No customer yet: set one with add_to_draft before submitting.";
  return `${tableText(`${heading}\n${who} Estimated total ${draft.estimated_total.toFixed(2)} at today's prices. Kept until ${draft.expires_at} if unchanged.`, ["product", "quantity", "unit_price", "line_total"], draft.lines)}`;
}

export function registerDraftTools(server: McpServer): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Build the signed-in user's draft order over several messages: set the customer, and add products or change their quantities (quantity 0 removes a product). " +
        `The draft is kept for the user between messages, up to ${MAX_DRAFT_LINES} lines, and cleared after a day without changes. Nothing is ordered until submit_draft. ` +
        "Use it when the user is putting an order together step by step; to record a complete, confirmed order in one go, use create_order.",
      inputSchema: z
        .object({
          customer: z.string().trim().min(1).max(200).optional().describe('The exact name of an existing customer, for example "Karachi Foods".'),
          items: z.array(lineIn).min(1).max(MAX_DRAFT_LINES).optional().describe("Products to add or change."),
        })
        .refine((v) => v.customer !== undefined || v.items !== undefined, { message: "Give a customer, items, or both." }),
      outputSchema: draftOutput,
      // Sets quantities rather than adding to them, so the same call twice
      // leaves the same draft.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ customer, items }, ctx) => {
      try {
        // Check every name against the caller's company and use its exact
        // spelling. Another company's customer is "not found", like a made-up one.
        const checked = await forTenant(ctx, async (query, caller) => {
          let customerName: string | undefined;
          if (customer !== undefined) {
            const [row] = await query<{ name: string }>("select name from customers where org_id = $1 and lower(name) = lower($2)", [caller.orgId, customer]);
            if (!row) throw new ToolInputError(`No customer named "${customer}" in your company. Check the exact name with list_orders, then try again.`);
            customerName = row.name;
          }
          const lines: Array<{ product: string; quantity: number }> = [];
          if (items) {
            const rows = await query<{ name: string }>("select name from products where org_id = $1 and lower(name) = any($2::text[])", [
              caller.orgId,
              items.map((i) => i.product.toLowerCase()),
            ]);
            const byLower = new Map(rows.map((r) => [r.name.toLowerCase(), r.name]));
            const missing = items.filter((i) => !byLower.has(i.product.toLowerCase())).map((i) => `"${i.product}"`);
            if (missing.length > 0) throw new ToolInputError(`No product named ${missing.join(", ")} in your company. Check the names with find_products, then try again.`);
            for (const i of items) lines.push({ product: byLower.get(i.product.toLowerCase())!, quantity: i.quantity });
          }
          return { customer: customerName, lines };
        });
        const changed = await userState(ctx).changeDraft({ ...(checked.customer ? { customer: checked.customer } : {}), lines: checked.lines });
        if (!changed.ok) return toolError(`${changed.error} Nothing was changed. Submit or clear the draft first, or remove a line (quantity 0).`);
        const draft = await describeDraft(ctx, changed.draft);
        return { content: [{ type: "text", text: draftText("Draft updated.", draft) }], structuredContent: { draft } };
      } catch (error) {
        if (error instanceof ToolInputError) return toolError(error.message);
        logToolFailure("add_to_draft", error, ctx);
        return toolError("The draft could not be updated just now. Nothing changed. Try add_to_draft again in a moment.");
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description: "Show the signed-in user's draft order: its customer, lines, today's prices and estimated total, and when it expires. Read-only.",
      inputSchema: z.object({}),
      outputSchema: draftOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (_args, ctx) => {
      try {
        const draft = await describeDraft(ctx, await userState(ctx).getDraft());
        return { content: [{ type: "text", text: draftText("Your draft order.", draft) }], structuredContent: { draft } };
      } catch (error) {
        logToolFailure("view_draft", error, ctx);
        return toolError("The draft could not be read just now. Try view_draft again in a moment.");
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throw away the signed-in user's draft order without ordering anything. Only call it when the user asks to discard the draft; it can't be undone. " +
        "The user confirms first: their client shows a form, or this tool returns a summary and a confirmation_token to send back once they agree.",
      inputSchema: z.object({ confirmation_token: confirmationTokenSchema }),
      outputSchema: z.object({ cleared: z.boolean().describe("False when there was no draft.") }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      // Step 16: destructive, so the user types CLEAR to confirm (src/security/confirm.ts).
      const confirmation = await requireConfirmation(ctx, {
        tool: "clear_draft",
        args,
        phrase: "CLEAR",
        summary: "This throws away your whole draft order.",
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- an input_required or refusal result, not this tool's output shape
      if (confirmation) return confirmation as any;
      try {
        const cleared = await userState(ctx).clearDraft();
        return { content: [{ type: "text", text: cleared ? "The draft order was cleared." : "There was no draft order to clear." }], structuredContent: { cleared } };
      } catch (error) {
        logToolFailure("clear_draft", error, ctx);
        return toolError("The draft could not be cleared just now. Try clear_draft again in a moment.");
      }
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Turn the signed-in user's draft order into a real order, priced at today's list prices, exactly as create_order would; the draft is cleared once the order is saved. " +
        "Only call it after showing the user the draft (view_draft) and they have confirmed it. Safe to retry: a draft that was already saved returns the same order, never a second one.",
      inputSchema: z.object({ order_date: dateSchema.optional().describe("The order date, YYYY-MM-DD, not in the future. Leave out for today.") }),
      outputSchema: createdOrderSchema.extend({ already_submitted: z.boolean().describe("True when this draft had already been saved by an earlier call.") }),
      // Not idempotent in general, but this draft's id makes a retry return the same order.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ order_date }, ctx) => {
      const date = order_date ?? todayUtc();
      if (date > todayUtc()) return toolError(`The order date ${date} is in the future. Use today (${todayUtc()}) or an earlier date.`);
      if (date < "2000-01-01") return toolError("The order date must be 2000-01-01 or later.");
      const state = userState(ctx);
      try {
        const draft = await state.getDraft();
        if (!draft || draft.lines.length === 0) return toolError("There is no draft order with products to submit. Build one with add_to_draft first.");
        if (!draft.customer) return toolError("The draft has no customer yet. Set one with add_to_draft (customer), then submit again.");

        // 1. Save the order in Neon, with the draft's id as its idempotency key.
        const { alreadySaved, ...order } = await forTenant(
          ctx,
          (query, caller) => saveOrder(query, caller, { customer: draft.customer!, items: draft.lines, date, draftId: draft.draftId }),
          { write: true },
        );
        // 2. Only now clear the draft, and only if it is still this draft. If
        //    this step fails, the order is safe and a retry returns it.
        await state.clearDraft(draft.draftId);
        // 3. Step 15: deliver the new order's events (a repeat made none).
        if (!alreadySaved) await requestDelivery(tenantFrom(ctx));

        const heading = alreadySaved
          ? `This draft was already submitted as order ${order.order_no}; no second order was made. The draft is now cleared.`
          : `Submitted the draft as order ${order.order_no} for ${order.customer} (${order.city}) on ${order.order_date}, total ${order.total.toFixed(2)}. The draft is cleared.`;
        return {
          content: [{ type: "text", text: tableText(heading, ["line_no", "product", "quantity", "unit_price", "line_total"], order.lines) }],
          structuredContent: { ...order, already_submitted: alreadySaved },
        };
      } catch (error) {
        if (error instanceof ToolInputError) return toolError(`${error.message} The draft is unchanged; fix it with add_to_draft.`);
        logToolFailure("submit_draft", error, ctx);
        return toolError("The order may not have been saved: the database could not be reached. The draft is kept. Try submit_draft again; it won't create a second order.");
      }
    },
  );
}
