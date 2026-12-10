import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, ToolInputError } from "../db";
import { findProduct } from "../inventory/store";
import { tableText } from "../inventory/text";
import { raisePurchaseOrder } from "../purchasing/start";
import { confirmationTokenSchema, requireConfirmation } from "../security/confirm";
import { DRAFT_TTL_MS, MAX_DRAFT_LINES, type Draft } from "../state/user-state";
import { userState } from "../state/user-state-client";
import { logToolFailure, toolError } from "../tool-errors";
import { poCardSchema, WIDGET_URIS } from "../widgets/contracts";

// A purchase-order draft built over several messages (the "consistent
// per-user state" extra, taught in step 11). It lives in the caller's
// UserState Durable Object (src/state/user-state.ts), named from the verified
// company and user, so it survives between tool calls while /mcp stays
// stateless, and two of the user's chats can't interleave their changes.
// Supplier and product names are checked against the caller's company before
// they go in; costs are read when it is shown and when it is submitted, so
// the draft never holds a price the model could have chosen.

const draftOut = z
  .object({
    supplier: z.string().nullable(),
    lines: z.array(z.object({ sku: z.string(), name: z.string().nullable(), quantity: z.number().int(), unit_cost: z.number().nullable(), line_total: z.number().nullable() })),
    estimated_total: z.number(),
    note: z.string().nullable(),
    expires_at: z.string(),
  })
  .nullable()
  .describe("The draft, or null when there is none.");
type DraftOut = z.infer<typeof draftOut>;
const draftOutput = z.object({ draft: draftOut });

async function describeDraft(ctx: Parameters<typeof userState>[0], draft: Draft | null): Promise<DraftOut> {
  if (!draft) return null;
  const costs = await forTenant(ctx, (query, caller) =>
    query<{ sku: string; name: string; unit_cost: number }>("select sku, name, unit_cost::float8 as unit_cost from products where org_id = $1 and sku = any($2::text[])", [caller.orgId, draft.lines.map((l) => l.sku)]),
  );
  const bySku = new Map(costs.map((c) => [c.sku, c]));
  const lines = draft.lines.map((l) => {
    const p = bySku.get(l.sku);
    return { sku: l.sku, name: p?.name ?? null, quantity: l.quantity, unit_cost: p?.unit_cost ?? null, line_total: p ? Math.round(p.unit_cost * l.quantity * 100) / 100 : null };
  });
  return {
    supplier: draft.supplier,
    lines,
    estimated_total: Math.round(lines.reduce((n, l) => n + (l.line_total ?? 0), 0) * 100) / 100,
    note: draft.note,
    expires_at: new Date(draft.updatedAt + DRAFT_TTL_MS).toISOString(),
  };
}

function draftText(heading: string, draft: DraftOut): string {
  if (!draft) return `${heading}\nThere is no draft purchase order. Start one with add_to_po_draft.`;
  const who = draft.supplier ? `Supplier: ${draft.supplier}.` : "No supplier yet: set one with add_to_po_draft before submitting.";
  return tableText(`${heading}\n${who} Estimated total ${draft.estimated_total.toFixed(2)} at today's costs. Kept until ${draft.expires_at} if unchanged.`, ["sku", "name", "quantity", "unit_cost", "line_total"], draft.lines);
}

export function registerPoDraftTools(server: McpServer): void {
  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add to the draft purchase order",
      description:
        "Build a purchase order over several messages: set the supplier, add or change lines (quantity 0 removes a line), or add a note, in the user's own draft. " +
        "The draft is kept for a day after its last change, and only the user who made it sees it. Submit it with submit_po_draft. " +
        "Use it when the user is putting an order together bit by bit (\"add 50 bags of rice to the order\"). For a complete order in one go use the reorder form or create_purchase_order.",
      inputSchema: z
        .strictObject({
          supplier: z.string().trim().min(1).max(200).optional().describe("The supplier's exact name (list_suppliers)."),
          lines: z.array(z.strictObject({ product: z.string().trim().min(1).max(200).describe("The SKU, the name, or the user's words for it when they match only one product (no need to look it up first)."), quantity: z.number().int().min(0).max(100_000).describe("The new quantity; 0 removes it.") })).max(MAX_DRAFT_LINES).optional(),
          note: z.string().trim().max(500).optional(),
        })
        .refine((v) => v.supplier !== undefined || (v.lines?.length ?? 0) > 0 || v.note !== undefined, { message: "Give a supplier, at least one line, or a note." }),
      outputSchema: draftOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ supplier, lines, note }, ctx) => {
      try {
        // Check names against the caller's company first, and store SKUs.
        const checked = await forTenant(ctx, async (query, caller) => {
          let supplierName: string | undefined;
          if (supplier) {
            const [row] = await query<{ name: string }>("select name from suppliers where org_id = $1 and lower(name) = lower($2)", [caller.orgId, supplier]);
            if (!row) throw new ToolInputError(`No supplier "${supplier}" in your company. Use list_suppliers to see their exact names.`);
            supplierName = row.name;
          }
          const skus: Array<{ sku: string; quantity: number }> = [];
          for (const line of lines ?? []) {
            const product = await findProduct(query, caller.orgId, line.product);
            if (!product) throw new ToolInputError(`No product "${line.product}" in your company. Use list_products to find its SKU. The draft was not changed.`);
            skus.push({ sku: product.sku, quantity: line.quantity });
          }
          return { supplierName, skus };
        });
        const changed = await userState(ctx).changeDraft({ supplier: checked.supplierName, lines: checked.skus, note });
        if (!changed.ok) return toolError(`${changed.error} The draft was not changed.`);
        const draft = await describeDraft(ctx, changed.draft);
        return { content: [{ type: "text", text: draftText("Draft purchase order updated.", draft) }], structuredContent: { draft } };
      } catch (error) {
        if (error instanceof ToolInputError) return toolError(error.message);
        logToolFailure("add_to_po_draft", error, ctx);
        return toolError("The draft could not be updated just now. Nothing changed. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "view_po_draft",
    {
      title: "View the draft purchase order",
      description: "Show the user's draft purchase order: supplier, lines at today's costs, estimated total and when it expires. Use it when the user asks what is in their draft.",
      inputSchema: z.object({}),
      outputSchema: draftOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (_args, ctx) => {
      try {
        const draft = await describeDraft(ctx, await userState(ctx).getDraft());
        return { content: [{ type: "text", text: draftText("Your draft purchase order:", draft) }], structuredContent: { draft } };
      } catch (error) {
        logToolFailure("view_po_draft", error, ctx);
        return toolError("The draft could not be read just now. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "clear_po_draft",
    {
      title: "Clear the draft purchase order",
      description: "Throw away the user's whole draft purchase order. The user confirms by typing CLEAR. Only call it when the user asks to start over or discard the draft.",
      inputSchema: z.strictObject({ confirmation_token: confirmationTokenSchema }),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const confirmation = await requireConfirmation(ctx, { tool: "clear_po_draft", args, phrase: "CLEAR", summary: "This throws away your whole draft purchase order." });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- an input_required or refusal result, not this tool's output shape
      if (confirmation) return confirmation as any;
      try {
        const cleared = await userState(ctx).clearDraft();
        return { content: [{ type: "text", text: cleared ? "The draft purchase order was cleared." : "There was no draft to clear." }], structuredContent: { cleared } };
      } catch (error) {
        logToolFailure("clear_po_draft", error, ctx);
        return toolError("The draft could not be cleared just now. Try again in a moment.");
      }
    },
  );

  registerAppTool(
    server,
    "submit_po_draft",
    {
      title: "Submit the draft purchase order",
      description:
        "Raise the user's draft as a purchase order (waiting for a manager's approval), show it as a purchase-order card, and clear the draft. " +
        "Submitting the same draft twice raises one order. Only call it after the user has checked the draft and asked to submit it. Needs a plan that includes purchasing.",
      inputSchema: z.object({}),
      outputSchema: poCardSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    },
    async (_args, ctx) => {
      try {
        const state = userState(ctx);
        const draft = await state.getDraft();
        if (!draft || draft.lines.length === 0) return toolError("There is no draft purchase order with lines to submit. Build one with add_to_po_draft.");
        if (!draft.supplier) return toolError("The draft has no supplier yet. Set one with add_to_po_draft, then submit again.");
        // The draft's id is the order's request key: a retry after a lost reply finds the same order.
        const { card } = await raisePurchaseOrder(ctx, { supplier: draft.supplier, lines: draft.lines.map((l) => ({ product: l.sku, quantity: l.quantity })), note: draft.note, requestKey: draft.draftId });
        await state.clearDraft(draft.draftId);
        return { content: [{ type: "text", text: `Submitted the draft as ${card.po_number} to ${card.supplier.name}, total ${card.currency} ${card.total.toFixed(2)}. It now waits for a manager's approval. The draft was cleared.` }], structuredContent: card };
      } catch (error) {
        if (error instanceof ToolInputError) return toolError(`${error.message} The draft was kept.`);
        logToolFailure("submit_po_draft", error, ctx);
        return toolError("The draft could not be submitted just now. It was kept. Try again in a moment.");
      }
    },
  );
}
