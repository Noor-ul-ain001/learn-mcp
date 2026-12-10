import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, ToolInputError } from "../db";
import { cancelPurchaseOrder, findPo, listPurchaseOrders, poCard, receiveDelivery, reorderNeeds } from "../inventory/store";
import { tableText } from "../inventory/text";
import { DECISION_EVENT, DELIVERY_EVENT } from "../purchasing/contracts";
import { notifyRun, raisePurchaseOrder } from "../purchasing/start";
import { confirmationTokenSchema, requireConfirmation } from "../security/confirm";
import { readSettings } from "../settings";
import { tenantFrom } from "../tenant";
import { adminOnly, logToolFailure, toolError } from "../tool-errors";
import { MAX_PO_LINES, PO_STATUSES, poCardSchema, reorderFormSchema, WIDGET_URIS, type PoCard } from "../widgets/contracts";

// Purchasing: from "what should we reorder?" to the goods on the shelf.
//
//   open_reorder_form       shows the reorder form (nothing is created)
//   create_purchase_order   raises an order; it waits for a manager's approval
//   decide_purchase_order   a manager approves or rejects it (the Workflow acts on it)
//   receive_delivery        adds the delivery to stock
//   cancel_purchase_order   a manager cancels it
//
// Approval runs in the purchase-order Workflow (src/purchasing/workflow.ts),
// which re-checks the approver's role right before the order is sent.

const UNREACHABLE = "The inventory database could not be reached just now. Nothing was changed. Try again in a moment.";
const poNumber = z.string().trim().regex(/^[Pp][Oo]-\d{4,8}$/).describe('The purchase order\'s number, for example "PO-0007".');

function cardText(heading: string, card: PoCard): string {
  const lines = tableText(`${heading}\n${card.po_number} to ${card.supplier.name}: ${card.status.replace("_", " ")}, total ${card.currency} ${card.total.toFixed(2)}. ${card.next_step}${card.reason ? `\nNote: ${card.reason}` : ""}`, ["line_no", "sku", "name", "quantity", "unit_cost", "line_total", "received"], card.lines);
  return lines;
}

export function registerOpenReorderForm(server: McpServer): void {
  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Open a reorder form listing every product at or below its reorder point (counting what is already on order), grouped by supplier, with a suggested quantity for each. " +
        "The user checks the quantities and presses Raise purchase order, which creates the order through create_purchase_order. Opening the form creates nothing. " +
        'Use it when the user wants to reorder or restock ("let\'s reorder what\'s low", "restock from Karachi FMCG"). Set supplier to open the form on one supplier.',
      inputSchema: z.object({ supplier: z.string().trim().min(1).max(200).optional().describe("The supplier to open the form on (its name, or part of it).") }),
      outputSchema: reorderFormSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.reorderForm } },
    },
    async ({ supplier }, ctx) => {
      try {
        const { settings } = await readSettings(ctx);
        const suppliers = await forTenant(ctx, (query, caller) => reorderNeeds(query, caller.orgId));
        const wanted = supplier?.toLowerCase();
        const selected = (wanted ? suppliers.find((s) => s.name.toLowerCase().includes(wanted)) : suppliers[0])?.name ?? null;
        const output = { currency: settings.currency, suppliers, selected_supplier: selected };
        const text =
          suppliers.length === 0
            ? "Nothing needs reordering: every product is above its reorder point, counting what is already on order."
            : `Reorder form opened${selected ? ` on ${selected}` : ""}. ${suppliers.reduce((n, s) => n + s.lines.length, 0)} product(s) from ${suppliers.length} supplier(s) need reordering:\n` +
              suppliers.map((s) => `- ${s.name}: ${s.lines.map((l) => `${l.name} (${l.on_hand} on hand, suggest ${l.suggested_qty})`).join(", ")}`).join("\n") +
              "\nThe user raises the order from the form. If the form isn't shown, confirm the lines with the user and call create_purchase_order.";
        return { content: [{ type: "text", text }], structuredContent: output };
      } catch (error) {
        logToolFailure("open_reorder_form", error, ctx);
        return toolError(UNREACHABLE);
      }
    },
  );
}

const lineIn = z.strictObject({
  product: z.string().trim().min(1).max(200).describe("The product's SKU, its name, or the user's words for it when they match only one product (no need to look it up first)."),
  quantity: z.number().int().min(1).max(100_000),
});

export function registerCreatePurchaseOrder(server: McpServer): void {
  registerAppTool(
    server,
    "create_purchase_order",
    {
      title: "Raise a purchase order",
      description:
        "Raise a purchase order to one supplier, priced at today's unit costs, and show it as a purchase-order card. It waits for a manager's approval before it is sent; nothing is sent yet. " +
        "Usually called by the reorder form when the user presses Raise purchase order. Call it directly only after the user has confirmed the supplier and every line. " +
        "To build an order over several messages, use add_to_po_draft and submit_po_draft instead. Needs a plan that includes purchasing.",
      inputSchema: z.strictObject({
        supplier: z.string().trim().min(1).max(200).describe("The supplier's exact name (list_suppliers)."),
        lines: z.array(lineIn).min(1).max(MAX_PO_LINES),
        note: z.string().trim().max(500).optional().describe("A note for the approver or the supplier, in the user's words."),
        request_id: z.uuid().optional().describe("Set by the reorder form so a double press raises one order. Leave out otherwise."),
      }),
      outputSchema: poCardSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    },
    async ({ supplier, lines, note, request_id }, ctx) => {
      try {
        const { card, created } = await raisePurchaseOrder(ctx, { supplier, lines, note: note ?? null, requestKey: request_id ?? crypto.randomUUID() });
        return { content: [{ type: "text", text: cardText(created ? "Raised a purchase order. It now waits for a manager's approval." : "This order was already raised:", card) }], structuredContent: card };
      } catch (error) {
        if (error instanceof ToolInputError) return toolError(error.message);
        logToolFailure("create_purchase_order", error, ctx);
        return toolError(UNREACHABLE);
      }
    },
  );
}

export function registerListPurchaseOrders(server: McpServer): void {
  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "List the company's purchase orders, newest first, with supplier, status, expected delivery date, total and whether it is overdue. " +
        "status open (the default) means waiting for approval or sent; use all for every order. For one order's lines and history use get_purchase_order.",
      inputSchema: z.object({
        status: z.enum(["open", "all", ...PO_STATUSES]).optional().describe("Default open."),
        limit: z.number().int().min(1).max(100).optional().describe("Default 20."),
      }),
      outputSchema: z.object({
        purchase_orders: z.array(z.object({ po_number: z.string(), supplier: z.string(), status: z.enum(PO_STATUSES), created_at: z.string(), expected_on: z.string().nullable(), total: z.number(), overdue: z.boolean() })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ status, limit }, ctx) => {
      try {
        const rows = await forTenant(ctx, (query, caller) => listPurchaseOrders(query, caller.orgId, status ?? "open", limit ?? 20));
        return { content: [{ type: "text", text: tableText(`${rows.length} purchase order(s):`, ["po_number", "supplier", "status", "created_at", "expected_on", "total", "overdue"], rows) }], structuredContent: { purchase_orders: rows } };
      } catch (error) {
        logToolFailure("list_purchase_orders", error, ctx);
        return toolError(UNREACHABLE);
      }
    },
  );
}

export function registerGetPurchaseOrder(server: McpServer): void {
  registerAppTool(
    server,
    "get_purchase_order",
    {
      title: "Get a purchase order",
      description:
        "Show one purchase order as a purchase-order card: supplier, lines, total, status, expected delivery, reminders and what happens next. " +
        'Use it when the user asks about one order ("where is PO-0002?", "show me the oil order").',
      inputSchema: z.object({ po_number: poNumber }),
      outputSchema: poCardSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    },
    async ({ po_number }, ctx) => {
      try {
        const { settings } = await readSettings(ctx);
        const card = await forTenant(ctx, (query, caller) => poCard(query, caller, po_number, settings.currency));
        if (!card) return toolError(`No purchase order ${po_number.toUpperCase()} in your company. Use list_purchase_orders to find it.`);
        return { content: [{ type: "text", text: cardText("Purchase order:", card) }], structuredContent: card };
      } catch (error) {
        logToolFailure("get_purchase_order", error, ctx);
        return toolError(UNREACHABLE);
      }
    },
  );
}

const decisionOutput = z.object({ po_number: z.string(), decision: z.enum(["approve", "reject"]), sent_to_approval_process: z.boolean() });

export function registerDecidePurchaseOrder(server: McpServer): void {
  server.registerTool(
    "decide_purchase_order",
    {
      title: "Approve or reject a purchase order",
      description:
        "A manager approves or rejects a purchase order that is waiting for approval. Approving commits the company's money: the user confirms by typing the order number. " +
        "The approval process then checks the manager's role again and sends the order to the supplier, within a few seconds: check it with get_purchase_order. " +
        "Managers only. Only call it when the manager has said to approve or reject this order.",
      inputSchema: z.strictObject({
        po_number: poNumber,
        decision: z.enum(["approve", "reject"]),
        reason: z.string().trim().max(300).optional().describe("Why, for a rejection, in the manager's words."),
        confirmation_token: confirmationTokenSchema,
      }),
      outputSchema: decisionOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (args, ctx) => {
      const caller = tenantFrom(ctx);
      if (caller.role !== "admin") return adminOnly("approve or reject a purchase order");
      try {
        const { settings } = await readSettings(ctx);
        const card = await forTenant(ctx, (query) => poCard(query, caller, args.po_number, settings.currency));
        if (!card) return toolError(`No purchase order ${args.po_number.toUpperCase()} in your company. Use list_purchase_orders to find it.`);
        if (card.status !== "pending_approval") return toolError(`${card.po_number} is ${card.status.replace("_", " ")}, so there is nothing to decide.`);
        if (args.decision === "approve") {
          // Spends money: the user types the order number (src/security/confirm.ts).
          const confirmation = await requireConfirmation(ctx, {
            tool: "decide_purchase_order",
            args,
            phrase: card.po_number,
            summary: `This approves ${card.po_number} to ${card.supplier.name} for ${card.currency} ${card.total.toFixed(2)} and sends it to the supplier.`,
          });
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- an input_required or refusal result, not this tool's output shape
          if (confirmation) return confirmation as any;
        }
        const row = await forTenant(ctx, (query) => findPo(query, caller.orgId, card.po_number));
        const sent = await notifyRun(row?.workflow_id ?? null, { type: DECISION_EVENT, payload: { decision: args.decision, by: caller.userId, reason: args.reason ?? null } });
        if (!sent) return toolError(`${card.po_number} has no approval process running (it may have been raised before purchasing was set up). Cancel it with cancel_purchase_order and raise it again.`);
        const verb = args.decision === "approve" ? "Approved" : "Rejected";
        return {
          content: [{ type: "text", text: `${verb} ${card.po_number}. The approval process records it within a few seconds${args.decision === "approve" ? " and sends the order to the supplier" : ""}. Check with get_purchase_order.` }],
          structuredContent: { po_number: card.po_number, decision: args.decision, sent_to_approval_process: true },
        };
      } catch (error) {
        logToolFailure("decide_purchase_order", error, ctx);
        return toolError(UNREACHABLE);
      }
    },
  );
}

export function registerReceiveDelivery(server: McpServer): void {
  registerAppTool(
    server,
    "receive_delivery",
    {
      title: "Receive a delivery",
      description:
        "Record the delivery of a sent purchase order and show the updated purchase-order card: each line's quantity is added to stock and the order is marked received. By default every line arrived in full; " +
        "give received for any line that arrived short or over. Receiving the same order twice adds nothing. Only call it when the user says the goods have arrived.",
      inputSchema: z.strictObject({
        po_number: poNumber,
        received: z.array(z.strictObject({ product: z.string().trim().min(1).max(200).describe("SKU or exact name of a line on the order."), quantity: z.number().int().min(0).max(200_000) })).max(MAX_PO_LINES).optional().describe("Only the lines that differ from what was ordered."),
        note: z.string().trim().max(500).optional().describe("For example the delivery note number."),
      }),
      outputSchema: poCardSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    },
    async ({ po_number, received, note }, ctx) => {
      try {
        const { settings } = await readSettings(ctx);
        const { card, workflowId } = await forTenant(
          ctx,
          async (query, caller) => {
            const done = await receiveDelivery(query, caller, po_number, received ?? [], note ?? null);
            return { card: (await poCard(query, caller, done.po.po_number, settings.currency))!, workflowId: done.po.workflow_id };
          },
          { write: true },
        );
        // Stops the delivery reminders. The stock is already recorded, so a failure here changes nothing.
        await notifyRun(workflowId, { type: DELIVERY_EVENT, payload: { by: tenantFrom(ctx).userId } });
        return { content: [{ type: "text", text: cardText("Delivery recorded and added to stock.", card) }], structuredContent: card };
      } catch (error) {
        if (error instanceof ToolInputError) return toolError(error.message);
        logToolFailure("receive_delivery", error, ctx);
        return toolError(UNREACHABLE);
      }
    },
  );
}

export function registerCancelPurchaseOrder(server: McpServer): void {
  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order",
      description:
        "Cancel a purchase order that is waiting for approval or sent (for example the supplier can't deliver). The user confirms by typing the order number. " +
        "Managers only. Only call it when the manager asks to cancel this order.",
      inputSchema: z.strictObject({
        po_number: poNumber,
        reason: z.string().trim().min(1).max(300).describe("Why, in the manager's words."),
        confirmation_token: confirmationTokenSchema,
      }),
      outputSchema: z.object({ po_number: z.string(), cancelled: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const caller = tenantFrom(ctx);
      if (caller.role !== "admin") return adminOnly("cancel a purchase order");
      const number = args.po_number.toUpperCase();
      const confirmation = await requireConfirmation(ctx, { tool: "cancel_purchase_order", args, phrase: number, summary: `This cancels ${number}. The supplier must be told separately if it was already sent.` });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- an input_required or refusal result, not this tool's output shape
      if (confirmation) return confirmation as any;
      try {
        const before = await forTenant(ctx, (query) => cancelPurchaseOrder(query, caller, number, args.reason), { write: true });
        // Wake the run so it ends now instead of waiting out its timeout.
        await notifyRun(
          before.workflow_id,
          before.status === "pending_approval" ? { type: DECISION_EVENT, payload: { decision: "cancelled", by: caller.userId, reason: args.reason } } : { type: DELIVERY_EVENT, payload: { by: caller.userId } },
        );
        return { content: [{ type: "text", text: `Cancelled ${number}.${before.status === "sent" ? ` It had been sent to ${before.supplier}: tell them it is cancelled.` : ""}` }], structuredContent: { po_number: number, cancelled: true } };
      } catch (error) {
        if (error instanceof ToolInputError) return toolError(error.message);
        logToolFailure("cancel_purchase_order", error, ctx);
        return toolError(UNREACHABLE);
      }
    },
  );
}
