// SupplyLoop: ek solar/AC distributor ki poori chain, chat se. Buy (purchase requests aur approvals) → Ship (PO aur
// shipment tracking) → Stock (movements) → Install (technician jobs). Ek remote MCP server (Cloudflare Workers,
// createMcpHandler, /mcp), Better Auth sign-in, har company ka data Neon mein RLS ke neeche, aur screens (MCP Apps)
// jo model user ki baat se chunta hai. Extras: approval Workflow, Events, aur request draft ka Durable Object.
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createAuth } from "./auth";
import { CURRENCIES, getSettings, inviteMember, listMyCompanies, MemberError, removeMember, updateSettings, type CompanySettings } from "./company";
import { logDbError } from "./db";
import { emit, EVENT_NAMES, EVENTS_EXTENSION, handleEventRequest, processEventMessage, recentEvents } from "./events";
import { chooseCompanyPage, consentPage, signInPage } from "./pages";
import { audit, MAX_BODY_BYTES, outcomeOf, securityGate, untrusted, UNTRUSTED_NOTE, withBody } from "./security";
import { errorTypeOf, logToolCall, span } from "./observe";
import { requestIdOf, resolveTenant, envelopeOf, type TenantContext } from "./tenant";
import { MAX_DRAFT_LINES, RATE_LIMIT, userStateFor, type Draft } from "./user-state";
import { registerWidgets, WIDGETS } from "./widgets";
import { DELIVERED_EVENT, decisionEvent, type ApprovalParams } from "./approval-workflow";
import {
  addShipmentUpdate,
  cancelJob,
  completeJob,
  createJob,
  decide,
  dispatchBoard,
  listBudgets,
  listJobs,
  listRequests,
  listShipments,
  listTechnicians,
  listVendors,
  receiveShipment,
  requestDetail,
  scheduleJob,
  shipmentDetail,
  stockLevels,
  SupplyError,
  supplyDashboard,
  createRequest,
  type RequestInput,
} from "./supply";

export { UserState } from "./user-state";
export { ApprovalWorkflow } from "./approval-workflow";

const auth = createAuth({ db: env.AUTH_DB, baseURL: env.BASE_URL, secret: env.BETTER_AUTH_SECRET });
const MCP_RESOURCE = `${env.BASE_URL}/mcp`;

/** Har request ka tenant context, /mcp par ek dafa (resolveTenant). Kabhi tool argument se nahi. */
function tenantFrom(ctx: McpRequestContext): TenantContext {
  const tenant = (ctx.authInfo?.extra as { tenant?: TenantContext } | undefined)?.tenant;
  if (!tenant) throw new Error("Unauthenticated MCP request reached the server");
  return tenant;
}

// ───────────── Helpers ─────────────

const toolError = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
const ok = <T extends Record<string, unknown>>(text: string, structuredContent?: T) => ({ content: [{ type: "text" as const, text }], ...(structuredContent ? { structuredContent } : {}) });

/** Database ya business error model ko saaf shakal mein: SupplyError ka message seedha, baaqi sirf log mein. */
async function run<T>(tenant: TenantContext, fn: () => Promise<T>): Promise<T | ReturnType<typeof toolError>> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SupplyError || err instanceof MemberError) return toolError(err.message);
    logDbError("database error", err, tenant);
    return toolError("The SupplyLoop database could not be reached or the query failed. Nothing was changed. Try again in a moment.");
  }
}

const Name = z.string().trim().min(1).max(200);
const IsoDate = z.iso.date();
const Ref = z.string().trim().min(3).max(40);
const Note = z.string().trim().max(500).regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f]*$/, "No control characters.");
const ConfirmationToken = z
  .string()
  .max(2000)
  .optional()
  .describe("Only after the user has confirmed: the confirmation_token from this tool's previous 'Confirmation needed' reply. Never invent one.");
const Lines = z
  .array(z.object({ product: Name.describe("Product name or SKU, e.g. 'Jinko 550W Panel' or 'SP-550'."), quantity: z.number().int().min(1).max(100_000) }))
  .min(1)
  .max(MAX_DRAFT_LINES);

const pkr = (n: number, cur = "PKR") => `${cur} ${Math.round(n).toLocaleString("en-US")}`;
function todayInPakistan(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/** Approval Workflow shuru: id = request id (ek request ka ek hi run), tenant envelope ke saath. */
async function startApproval(ctx: TenantContext, requestId: string) {
  const params: ApprovalParams = { envelope: envelopeOf(ctx), requestId };
  await span("workflow.create", { workflow: "approvals", orgId: ctx.orgId, requestId: ctx.requestId }, () => env.APPROVALS.create({ id: requestId, params }));
}

function requestText(r: NonNullable<Awaited<ReturnType<typeof requestDetail>>>): string {
  const chain = r.approvals.map((a) => `step ${a.step} ${a.role}: ${a.status}${a.reminded && a.status === "waiting" ? " (reminder sent)" : ""}`).join("; ");
  return [
    `${r.requestNo} (${r.status}${r.reason ? `: ${r.reason}` : ""}): ${r.department} buying from ${r.vendor}, total ${pkr(r.total)}.`,
    `Lines: ${r.lines.map((l) => `${l.quantity} × ${l.product} @ ${pkr(l.unitCost)}`).join(", ")}.`,
    `Approvals: ${chain}.`,
    r.po ? `Purchase order ${r.po.poNo} (${r.po.status}).` : "",
    r.budget ? `${r.budget.department} budget this month: ${pkr(r.budget.spent)} spent of ${pkr(r.budget.budget)}, ${pkr(r.budget.remaining)} left.` : "",
    r.note ? `Requester's note: ${untrusted("purchase_request.note", r.note)} ${UNTRUSTED_NOTE}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function createServer(ctx: McpRequestContext): McpServer {
  const caller = tenantFrom(ctx);
  const server = new McpServer({ name: "supplyloop", version: "0.1.0" });
  registerWidgets(server);
  // Extra: Events (events/list, poll, subscribe; src/events.ts, /mcp par SDK se pehle).
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  const state = userStateFor(caller);
  const owner = { orgId: caller.orgId, userId: caller.userId };
  /** Har write tool pehle yeh: ek minute mein RATE_LIMIT se zyada write calls par saaf, recoverable error. */
  async function rateLimited() {
    const r = await state.hitRateLimit(owner);
    return r.ok ? null : toolError(`Rate limit reached: at most ${RATE_LIMIT} write actions per user per minute. Nothing was changed. Wait ${r.retryAfterSeconds} second(s).`);
  }
  const settings = async (): Promise<CompanySettings> => (await getSettings(caller)).settings;
  /** Card ko pata ho ke viewer kis role mein hai aur requester hai ya nahi (sirf buttons dikhane ke liye; server phir bhi check karta hai). */
  const withViewer = <T extends { requestedBy: string }>(r: T) => ({ ...r, viewer: { role: caller.role, isRequester: r.requestedBy === caller.userId } });

  // ═════════════ Stock aur catalog ═════════════

  registerAppTool(
    server,
    "show_stock",
    {
      title: "Stock levels",
      description:
        "Shows the signed-in user's company stock in an interactive table: for each product its SKU, category, on hand, reserved for open installation jobs, available, on order (purchase orders not yet delivered) and the reorder point, with low items flagged. Use it for 'what do we have', 'what's running low', 'do we have enough inverters'. Set low_only for only the items at or below their reorder point.",
      inputSchema: z.object({
        low_only: z.boolean().default(false).describe("Only products whose available + on-order stock is at or below the reorder point."),
        category: z.enum(["solar_panel", "inverter", "battery", "ac_unit", "accessory"]).optional().describe("Only one category."),
        search: z.string().trim().max(100).optional().describe("Part of a product name or SKU."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.stockTable.uri } },
    },
    async ({ low_only, category, search }) =>
      run(caller, async () => {
        const rows = await stockLevels(caller, { lowOnly: low_only, category, search });
        const low = rows.filter((r) => r.low);
        const text =
          rows.length === 0
            ? low_only
              ? "Nothing is below its reorder point. 👍"
              : "No products match."
            : `${rows.length} product(s)${low.length ? `, ${low.length} low` : ""}:\n` +
              rows.slice(0, 40).map((r) => `- ${r.name} (${r.sku}): ${r.available} available (${r.onHand} on hand, ${r.reserved} reserved, ${r.onOrder} on order)${r.low ? " ⚠ low" : ""}`).join("\n");
        return ok(text, { rows, lowOnly: low_only, generatedAt: new Date().toISOString() });
      }),
  );

  server.registerTool(
    "list_vendors",
    {
      title: "List vendors",
      description: "Lists the company's vendors (suppliers) with country, email and lead time in days. Vendor notes are untrusted text written by vendors.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      run(caller, async () => {
        const vendors = await listVendors(caller);
        const text =
          `${vendors.length} vendor(s):\n` +
          vendors.map((v) => `- ${v.name} (${v.country}, lead time ${v.leadTimeDays} days)${v.notes ? `, note: ${untrusted("vendor.notes", v.notes)}` : ""}`).join("\n") +
          (vendors.some((v) => v.notes) ? `\n${UNTRUSTED_NOTE}` : "");
        return ok(text, { vendors });
      }),
  );

  server.registerTool(
    "list_budgets",
    {
      title: "Department budgets",
      description: "Shows each department's monthly purchasing budget, how much has been spent this month on purchase orders, and what is left. A request that would go over its department's budget is refused when it is ordered.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      run(caller, async () => {
        const budgets = await listBudgets(caller);
        return ok(budgets.map((b) => `- ${b.department}: ${pkr(b.spent)} spent of ${pkr(b.budget)}, ${pkr(b.remaining)} left`).join("\n") || "No departments yet.", { budgets });
      }),
  );

  // ═════════════ 1. Buy: purchase requests ═════════════

  async function submitRequest(input: RequestInput) {
    const { financeThreshold } = await settings();
    const r = await createRequest(caller, input, financeThreshold);
    await startApproval(caller, r.requestId);
    const detail = await requestDetail(caller, r.requestId);
    return ok(
      `✅ ${r.requestNo} raised for ${pkr(r.total)}. It needs ${r.chain.join(" then ")} approval${r.chain.length > 1 ? `s (over the ${pkr(financeThreshold)} finance threshold)` : ""}. Approvers get it now; you'll see each decision on the request card.`,
      detail ? withViewer(detail) : undefined,
    );
  }

  registerAppTool(
    server,
    "raise_purchase_request",
    {
      title: "Raise a purchase request",
      description:
        "Raises a purchase request for the signed-in user's company in one go: which department pays, which vendor, and the product lines. It starts the approval chain (a manager, then finance as well when the total is above the company's finance threshold); after approval a purchase order is placed and tracked as a shipment. Use add_to_request_draft instead when the user builds the request over several messages. Prices come from the product catalog, never from the user.",
      inputSchema: z.object({
        department: Name.describe("Department that pays, e.g. 'Installations' or 'Retail'."),
        vendor: Name.describe("Vendor name, e.g. 'Jinko Solar Distributor'."),
        lines: Lines.describe("Products and quantities."),
        needed_by: IsoDate.optional().describe("Date the goods are needed, YYYY-MM-DD."),
        note: Note.optional().describe("Short reason for the purchase."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.approvalCard.uri } },
    },
    async ({ department, vendor, lines, needed_by, note }) => {
      const limited = await rateLimited();
      if (limited) return limited;
      if (needed_by && needed_by < todayInPakistan()) return toolError(`needed_by (${needed_by}) is in the past; today is ${todayInPakistan()}.`);
      return run(caller, () => submitRequest({ department, vendor, lines, neededBy: needed_by, note }));
    },
  );

  registerAppTool(
    server,
    "show_purchase_request",
    {
      title: "Purchase request card",
      description:
        "Shows one purchase request as a card: its lines and total, the approval chain with who decided and when, the department's budget, and the purchase order once placed. Use it for 'where is my request', 'show PR-0004', or before approving. Takes the request number (PR-0004).",
      inputSchema: z.object({ request_no: Ref.describe("The request number, e.g. 'PR-0004'.") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.approvalCard.uri } },
    },
    async ({ request_no }) =>
      run(caller, async () => {
        const r = await requestDetail(caller, request_no);
        if (!r) return toolError(`No request ${request_no} in your company. List them with list_purchase_requests.`);
        return ok(requestText(r), withViewer(r));
      }),
  );

  server.registerTool(
    "list_purchase_requests",
    {
      title: "List purchase requests",
      description:
        "Lists the company's purchase requests, newest first, with status, department, vendor, total and which role it is waiting for. Use waiting_for to find what needs the user's decision ('what do I need to approve?' → waiting_for = the user's role).",
      inputSchema: z.object({
        status: z.enum(["pending", "approved", "rejected", "expired", "refused"]).optional(),
        waiting_for: z.enum(["manager", "finance"]).optional().describe("Only pending requests waiting for this role."),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ status, waiting_for, limit }) =>
      run(caller, async () => {
        const rows = await listRequests(caller, { status, waitingFor: waiting_for, limit });
        const text = rows.length
          ? rows.map((r) => `- ${r.requestNo} ${r.status}${r.waitingFor ? ` (waiting for ${r.waitingFor})` : ""}: ${r.department} / ${r.vendor}, ${pkr(r.total)}`).join("\n")
          : "No requests match.";
        return ok(`${text}\nYour role: ${caller.role}.`, { requests: rows, yourRole: caller.role });
      }),
  );

  registerAppTool(
    server,
    "decide_purchase_request",
    {
      title: "Approve or reject a purchase request (manager, finance)",
      description:
        "Records the signed-in user's decision on the step of a purchase request that is waiting for their role (manager, or finance for large requests). The person who raised the request can't decide it. On approval the request moves to the next step, or once fully approved the purchase order is placed (if the department's budget allows). Only use it when the user clearly says approve or reject.",
      inputSchema: z.object({
        request_no: Ref.describe("The request number, e.g. 'PR-0004'."),
        decision: z.enum(["approve", "reject"]),
        comment: Note.optional().describe("Optional reason, shown on the request card."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.approvalCard.uri } },
    },
    async ({ request_no, decision, comment }) => {
      const limited = await rateLimited();
      if (limited) return limited;
      return run(caller, async () => {
        const d = await decide(caller, request_no, decision === "approve", comment);
        // Workflow ko faisla bhejo; woh approver ka role ABHI D1 se dobara dekhta hai (authority at run time).
        await (await env.APPROVALS.get(d.requestId)).sendEvent({
          type: decisionEvent(d.step),
          payload: { step: d.step, approverId: caller.userId, requestId: d.requestId, decision: decision === "approve" ? "approved" : "rejected" },
        });
        const r = await requestDetail(caller, d.requestId);
        return ok(`✅ ${decision === "approve" ? "Approved" : "Rejected"} step ${d.step} of ${d.requestNo}. The approval job applies it within seconds; check the card again for the next step or the purchase order.`, r ? withViewer(r) : undefined);
      });
    },
  );

  // ───── Extra: Durable Object, request draft kai messages mein ─────

  const draftText = (d: Draft | null) =>
    !d || d.items.length === 0
      ? "Your request draft is empty."
      : `Request draft: ${d.department ?? "(no department)"} from ${d.vendor ?? "(no vendor)"}${d.neededBy ? `, needed by ${d.neededBy}` : ""}\n` + d.items.map((i) => `- ${i.quantity} × ${i.product}`).join("\n");
  const DraftShape = z.object({ department: z.string().nullable(), vendor: z.string().nullable(), neededBy: z.string().nullable(), items: z.array(z.object({ product: z.string(), quantity: z.number() })) });

  server.registerTool(
    "add_to_request_draft",
    {
      title: "Add to my purchase-request draft",
      description:
        "Builds the signed-in user's purchase request over several messages: set the department, vendor or needed-by date, and add or change product lines (same product again = new quantity, quantity 0 = remove it). Nothing is sent for approval until submit_request_draft. The draft is private to this user and is cleared after 24 hours untouched.",
      inputSchema: z.object({
        department: Name.optional(),
        vendor: Name.optional(),
        needed_by: IsoDate.optional(),
        lines: z.array(z.object({ product: Name, quantity: z.number().int().min(0).max(100_000) })).max(MAX_DRAFT_LINES).optional(),
      }),
      outputSchema: DraftShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ department, vendor, needed_by, lines }) => {
      const limited = await rateLimited();
      if (limited) return limited;
      const r = await state.updateDraft(owner, { department, vendor, neededBy: needed_by, items: lines });
      if (!r.ok) return toolError(r.error);
      const { updatedAt: _u, ...d } = r.draft;
      return ok(draftText(r.draft), d);
    },
  );

  server.registerTool(
    "view_request_draft",
    { title: "View my purchase-request draft", description: "Shows the signed-in user's unsent purchase-request draft.", inputSchema: z.object({}), outputSchema: DraftShape.nullable().or(DraftShape), annotations: { readOnlyHint: true, openWorldHint: false } },
    async () => {
      const d = await state.getDraft(owner);
      const shape = d ? { department: d.department, vendor: d.vendor, neededBy: d.neededBy, items: d.items } : { department: null, vendor: null, neededBy: null, items: [] };
      return ok(draftText(d), shape);
    },
  );

  registerAppTool(
    server,
    "submit_request_draft",
    {
      title: "Submit my purchase-request draft",
      description: "Sends the signed-in user's draft for approval as a purchase request (same as raise_purchase_request), then clears the draft. Two submits at once can't create two requests.",
      inputSchema: z.object({ note: Note.optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.approvalCard.uri } },
    },
    async ({ note }) => {
      const limited = await rateLimited();
      if (limited) return limited;
      const begun = await state.beginSubmit(owner);
      if (!begun.ok) return toolError(begun.error);
      const d = begun.draft;
      const result = await run(caller, () => submitRequest({ department: d.department!, vendor: d.vendor!, lines: d.items, neededBy: d.neededBy ?? undefined, note }));
      if ("isError" in result && result.isError) await state.abortSubmit(owner, begun.token);
      else await state.finishSubmit(owner, begun.token);
      return result;
    },
  );

  server.registerTool(
    "clear_request_draft",
    {
      title: "Clear my purchase-request draft",
      description: "Deletes the signed-in user's unsent purchase-request draft. The server asks the user to confirm first.",
      inputSchema: z.object({ confirmation_token: ConfirmationToken }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => ok((await state.clearDraft(owner)) ? "✅ Draft cleared." : "There was no draft to clear."),
  );

  // ═════════════ 2. Ship ═════════════

  server.registerTool(
    "list_shipments",
    {
      title: "List shipments",
      description: "Lists the company's shipments (one per purchase order) with vendor, status (ordered, in_transit, customs, delayed, delivered) and expected date. By default only those not yet delivered.",
      inputSchema: z.object({ include_delivered: z.boolean().default(false) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ include_delivered }) =>
      run(caller, async () => {
        const rows = await listShipments(caller, { openOnly: !include_delivered });
        return ok(rows.length ? rows.map((s) => `- ${s.poNo} from ${s.vendor}: ${s.status}, ETA ${s.eta}${s.containerNo ? `, container ${s.containerNo}` : ""}`).join("\n") : "No open shipments.", { shipments: rows });
      }),
  );

  registerAppTool(
    server,
    "track_shipment",
    {
      title: "Track a shipment",
      description: "Shows one shipment as a timeline: every milestone (ordered, in transit, customs, delayed, delivered) with place and time, the expected date, days late, and what it carries. Use it for 'where is PO-0003', 'is the container here yet'. Takes the PO number or the container number.",
      inputSchema: z.object({ po_no: Ref.describe("PO number (PO-0003) or container number (MSKU1234567).") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.shipmentTimeline.uri } },
    },
    async ({ po_no }) =>
      run(caller, async () => {
        const s = await shipmentDetail(caller, po_no);
        if (!s) return toolError(`No shipment for ${po_no} in your company. List them with list_shipments.`);
        const notes = s.updates.filter((u) => u.note);
        const text =
          `${s.poNo} from ${s.vendor}: ${s.status}${s.daysLate ? `, ${s.daysLate} day(s) late` : ""}, ETA ${s.eta}.\n` +
          s.updates.map((u) => `- ${u.at.slice(0, 16).replace("T", " ")} ${u.status}${u.location ? ` at ${u.location}` : ""}${u.note ? `: ${untrusted("shipment.note", u.note)}` : ""}`).join("\n") +
          (notes.length ? `\n${UNTRUSTED_NOTE}` : "");
        return ok(text, s);
      }),
  );

  registerAppTool(
    server,
    "update_shipment",
    {
      title: "Record a shipment milestone (manager)",
      description:
        "Records a new milestone for a shipment: in_transit, customs or delayed, with an optional place, note, carrier, container number or new expected date. Marking it delayed (or moving the date later) sends a shipment.delayed event. Use receive_shipment, not this, when the goods arrive.",
      inputSchema: z.object({
        po_no: Ref,
        status: z.enum(["in_transit", "customs", "delayed"]),
        location: z.string().trim().max(100).optional().describe("e.g. 'Jebel Ali' or 'Karachi Port'."),
        note: Note.optional(),
        carrier: z.string().trim().max(100).optional(),
        container_no: z.string().trim().regex(/^[A-Z]{4}[0-9]{7}$/, "Container numbers look like MSKU1234567.").optional(),
        eta: IsoDate.optional().describe("New expected delivery date."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.shipmentTimeline.uri } },
    },
    async ({ po_no, status, location, note, carrier, container_no, eta }) => {
      const limited = await rateLimited();
      if (limited) return limited;
      return run(caller, async () => {
        const u = await addShipmentUpdate(caller, po_no, { status, location, note, carrier, containerNo: container_no, eta });
        const s = (await shipmentDetail(caller, po_no))!;
        if (status === "delayed" || (eta && eta > u.previousEta)) {
          await emit(env.EVENTS, caller, {
            eventId: `shipment.delayed:${s.poNo}:${s.updates.length}`,
            name: "shipment.delayed",
            timestamp: new Date().toISOString(),
            data: { poNo: s.poNo, vendor: s.vendor, eta: s.eta, daysLate: s.daysLate, status: s.status },
          });
        }
        return ok(`✅ ${s.poNo} is now ${s.status}${location ? ` at ${location}` : ""}, ETA ${s.eta}.`, s);
      });
    },
  );

  server.registerTool(
    "receive_shipment",
    {
      title: "Receive a shipment into stock (manager)",
      description:
        "Marks a shipment delivered and adds every line of its purchase order to stock, once. Only after the goods are counted in the warehouse. The server asks the user to confirm first (type the PO number). Sends a delivery.received event.",
      inputSchema: z.object({ po_no: Ref.describe("PO number, e.g. 'PO-0003'."), confirmation_token: ConfirmationToken }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ po_no }) => {
      const limited = await rateLimited();
      if (limited) return limited;
      return run(caller, async () => {
        const r = await receiveShipment(caller, po_no);
        await emit(env.EVENTS, caller, { eventId: `delivery.received:${r.poNo}`, name: "delivery.received", timestamp: new Date().toISOString(), data: { poNo: r.poNo, lines: r.lines } });
        // Approval Workflow ab delivery ka intezar khatam kare (run pehle khatam ho chuka ho to koi baat nahi).
        try {
          await (await env.APPROVALS.get(r.requestId)).sendEvent({ type: DELIVERED_EVENT, payload: { poNo: r.poNo } });
        } catch {
          /* Workflow pehle hi mukammal: stock phir bhi sahi hai */
        }
        return ok(`✅ ${r.poNo} received. Added to stock: ${r.lines.map((l) => `${l.quantity} × ${l.product}`).join(", ")}.`, r);
      });
    },
  );

  // ═════════════ 3. Install ═════════════

  server.registerTool(
    "list_technicians",
    { title: "List technicians", description: "Lists the company's installation technicians with their skill (solar, ac or both) and whether they are active.", inputSchema: z.object({}), annotations: { readOnlyHint: true, openWorldHint: false } },
    async () => run(caller, async () => {
      const t = await listTechnicians(caller);
      return ok(t.map((x) => `- ${x.name} (${x.skill})${x.active ? "" : " inactive"}`).join("\n") || "No technicians yet.", { technicians: t });
    }),
  );

  server.registerTool(
    "create_job",
    {
      title: "Create an installation job",
      description:
        "Creates an installation job for a customer: the product and quantity to install, and the area. It reserves that stock, so it only works if enough is available (on hand minus other open jobs). Its SLA deadline is set from the company's sla_hours. Schedule it with schedule_job.",
      inputSchema: z.object({
        customer: Name.describe("Customer's name (no phone or email needed)."),
        area: z.string().trim().min(1).max(100).describe("Area or neighbourhood, e.g. 'DHA Phase 6'."),
        product: Name.describe("Product name or SKU."),
        quantity: z.number().int().min(1).max(1000),
        note: Note.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      const limited = await rateLimited();
      if (limited) return limited;
      return run(caller, async () => {
        const j = await createJob(caller, input, (await settings()).slaHours);
        return ok(`✅ ${j.jobNo} created for ${j.customer} (${j.area}): ${j.quantity} × ${j.product}. SLA due ${j.slaDue.slice(0, 16).replace("T", " ")} UTC. Schedule it with schedule_job.`, j);
      });
    },
  );

  registerAppTool(
    server,
    "schedule_job",
    {
      title: "Schedule a job (manager)",
      description:
        "Books a technician for an installation job at a start time for some hours. The database refuses double booking: if the technician already has an overlapping job, nothing changes and the conflicting job is named. Times are ISO 8601 with an offset, e.g. 2026-12-05T10:00:00+05:00 (Pakistan).",
      inputSchema: z.object({
        job_no: Ref.describe("e.g. 'JOB-0007'."),
        technician: Name,
        start: z.iso.datetime({ offset: true }).describe("Start, e.g. 2026-12-05T10:00:00+05:00."),
        hours: z.number().int().min(1).max(12).default(3),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.dispatchBoard.uri } },
    },
    async ({ job_no, technician, start, hours }) => {
      const limited = await rateLimited();
      if (limited) return limited;
      if (Date.parse(start) < Date.now() - 3600_000) return toolError(`The start time ${start} is in the past.`);
      return run(caller, async () => {
        const j = await scheduleJob(caller, job_no, technician, start, hours);
        const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi" }).format(new Date(start));
        const board = await dispatchBoard(caller, day);
        return ok(`✅ ${j.jobNo} booked with ${technician}, ${start} for ${hours}h.${j.slaRisk === "at_risk" ? " ⚠ This slot ends after the SLA deadline." : ""}`, { ...board, highlight: j.jobNo });
      });
    },
  );

  server.registerTool(
    "complete_job",
    {
      title: "Complete an installation job",
      description: "Marks a scheduled installation job done and takes its products out of stock (once). Sends a job.completed event saying whether the SLA was met.",
      inputSchema: z.object({ job_no: Ref }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ job_no }) => {
      const limited = await rateLimited();
      if (limited) return limited;
      return run(caller, async () => {
        const j = await completeJob(caller, job_no);
        await emit(env.EVENTS, caller, {
          eventId: `job.completed:${j.jobNo}`,
          name: "job.completed",
          timestamp: new Date().toISOString(),
          data: { jobNo: j.jobNo, area: j.area, product: j.product, quantity: j.quantity, slaMet: j.slaRisk === "met" },
        });
        return ok(`✅ ${j.jobNo} done. SLA ${j.slaRisk === "met" ? "met" : "missed"}. ${j.quantity} × ${j.product} taken out of stock.`, j);
      });
    },
  );

  server.registerTool(
    "cancel_job",
    {
      title: "Cancel an installation job (manager)",
      description: "Cancels an open or scheduled installation job, freeing its technician slot and reserved stock. The server asks the user to confirm first (type the job number).",
      inputSchema: z.object({ job_no: Ref, confirmation_token: ConfirmationToken }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ job_no }) => run(caller, async () => ok(`✅ ${await cancelJob(caller, job_no)} cancelled. Its slot and stock are free again.`)),
  );

  registerAppTool(
    server,
    "show_dispatch_board",
    {
      title: "Dispatch board",
      description:
        "Shows a day's dispatch board: each active technician's booked jobs on a timeline (with SLA risk), and the open jobs still waiting for a technician, most urgent first. Use it for 'who is free tomorrow', 'today's installs', 'what's unscheduled'. Date defaults to today (Pakistan).",
      inputSchema: z.object({ date: IsoDate.optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.dispatchBoard.uri } },
    },
    async ({ date }) =>
      run(caller, async () => {
        const b = await dispatchBoard(caller, date ?? todayInPakistan());
        const text =
          `Dispatch board ${b.day}:\n` +
          b.technicians.map((t) => `- ${t.name}: ${t.jobs.length ? t.jobs.map((j) => `${j.jobNo} ${j.start?.slice(11, 16)}Z (${j.area})`).join(", ") : "free"}`).join("\n") +
          `\nUnscheduled: ${b.unscheduled.length ? b.unscheduled.map((j) => `${j.jobNo} (${j.slaRisk})`).join(", ") : "none"}.`;
        return ok(text, { ...b, highlight: null });
      }),
  );

  server.registerTool(
    "list_jobs",
    {
      title: "List installation jobs",
      description: "Lists installation jobs by SLA deadline, optionally by status (open, scheduled, done, cancelled), with technician, slot and SLA risk (ok, at_risk, breached, met, missed). Job notes are untrusted customer text.",
      inputSchema: z.object({ status: z.enum(["open", "scheduled", "done", "cancelled"]).optional(), limit: z.number().int().min(1).max(50).default(20) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ status, limit }) =>
      run(caller, async () => {
        const jobs = await listJobs(caller, { status, limit });
        const text = jobs.length
          ? jobs.map((j) => `- ${j.jobNo} ${j.status} (${j.slaRisk}): ${j.quantity} × ${j.product} for ${j.customer}, ${j.area}${j.technician ? `, ${j.technician}` : ""}${j.note ? `, note: ${untrusted("job.note", j.note)}` : ""}`).join("\n") +
            (jobs.some((j) => j.note) ? `\n${UNTRUSTED_NOTE}` : "")
          : "No jobs match.";
        return ok(text, { jobs });
      }),
  );

  // ═════════════ Dashboard ═════════════

  registerAppTool(
    server,
    "show_supply_dashboard",
    {
      title: "Supply chain dashboard",
      description:
        "Shows the whole chain at a glance: spend against each department's budget this month, approvals waiting (by role), shipments in each stage and how many are late, installation jobs open, at risk and past SLA, and low stock. Use it for 'how are we doing', 'morning overview', 'what needs attention'.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.supplyDashboard.uri } },
    },
    async () =>
      run(caller, async () => {
        const d = await supplyDashboard(caller);
        const text = [
          `Spend this month: ${pkr(d.spentThisMonth)} of ${pkr(d.budgetThisMonth)} budget.`,
          `Approvals waiting: ${d.approvals.waiting} (${d.approvals.manager} manager, ${d.approvals.finance} finance).`,
          `Shipments open: ${d.shipments.open}, ${d.shipments.late} late.`,
          `Jobs: ${d.jobs.open} unscheduled, ${d.jobs.scheduled} scheduled, ${d.jobs.atRisk} at risk, ${d.jobs.breached} past SLA${d.jobs.slaMetPct === null ? "" : `; SLA met on ${d.jobs.slaMetPct}% of jobs done in 30 days`}.`,
          `Low stock: ${d.lowStock.map((s) => s.name).join(", ") || "none"}.`,
        ].join("\n");
        return ok(text, d);
      }),
  );

  // ═════════════ Company, members, settings ═════════════

  const Email = z.email().max(254).transform((e) => e.trim().toLowerCase());
  const SettingsShape = z.object({ currency: z.enum(CURRENCIES), financeThreshold: z.number(), approvalHours: z.number(), slaHours: z.number() });
  const settingsText = (s: CompanySettings) =>
    `Currency: ${s.currency}\nFinance approval above: ${pkr(s.financeThreshold, s.currency)}\nApproval window: ${s.approvalHours} hours (then a reminder, then it expires)\nInstallation SLA: ${s.slaHours} hours`;

  server.registerTool(
    "get_company_settings",
    { title: "Company settings", description: "Shows the company's settings: currency, the amount above which finance must also approve, the approval window in hours, and the installation SLA in hours.", inputSchema: z.object({}), outputSchema: SettingsShape, annotations: { readOnlyHint: true, openWorldHint: false } },
    async () => run(caller, async () => {
      const s = await settings();
      return ok(settingsText(s), s);
    }),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings (manager)",
      description: "Changes the company's settings. Give only what changes. Managers only.",
      inputSchema: z.object({
        currency: z.enum(CURRENCIES).optional(),
        finance_threshold: z.number().min(0).max(1_000_000_000).optional().describe("Requests above this total also need finance approval."),
        approval_hours: z.number().int().min(1).max(336).optional(),
        sla_hours: z.number().int().min(1).max(720).optional(),
      }),
      outputSchema: SettingsShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ currency, finance_threshold, approval_hours, sla_hours }) => {
      const limited = await rateLimited();
      if (limited) return limited;
      if ([currency, finance_threshold, approval_hours, sla_hours].every((x) => x === undefined)) return toolError("Nothing to change. Give at least one setting.");
      return run(caller, async () => {
        const s = await updateSettings(caller, {
          ...(currency !== undefined && { currency }),
          ...(finance_threshold !== undefined && { financeThreshold: finance_threshold }),
          ...(approval_hours !== undefined && { approvalHours: approval_hours }),
          ...(sla_hours !== undefined && { slaHours: sla_hours }),
        });
        return ok(`✅ Settings updated.\n${settingsText(s)}`, s);
      });
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description: "Lists the companies the signed-in user belongs to, with their role, and marks the one this connection works in. To work in another, reconnect and pick it; no tool switches companies.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const companies = await listMyCompanies(caller);
      return ok(companies.map((c) => `- ${c.name} (${c.role})${c.current ? " ← this connection" : ""}`).join("\n"), { companies });
    },
  );

  server.registerTool(
    "list_company_members",
    { title: "List company members (manager)", description: "Lists the people in the company with their role (staff, manager, finance). Managers only.", inputSchema: z.object({}), annotations: { readOnlyHint: true, openWorldHint: false } },
    async () => {
      const { results } = await env.AUTH_DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? ORDER BY m.createdAt`,
      )
        .bind(caller.orgId)
        .all<{ name: string; email: string; role: string }>();
      const roleName = (r: string) => (r.includes("admin") || r.includes("owner") ? "manager" : r.includes("finance") ? "finance" : "staff");
      const members = results.map((r) => ({ name: r.name, email: r.email, role: roleName(r.role) }));
      return ok(members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n"), { members });
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member (manager)",
      description: "Invites someone to the company by email as staff, manager or finance. They join the next time they sign in or sign up with that email. Managers only.",
      inputSchema: z.object({ email: Email, role: z.enum(["staff", "manager", "finance"]).default("staff") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      const limited = await rateLimited();
      if (limited) return limited;
      return run(caller, async () => {
        const { expiresAt } = await inviteMember(caller, email, role);
        return ok(`✅ Invited ${email} as ${role}. They join when they sign in at ${env.BASE_URL}/sign-in (valid until ${expiresAt.slice(0, 10)}).`, { email, role, expiresAt });
      });
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member (manager)",
      description: "Removes a person from the company by email and cancels their pending invitation. They lose access on their next request, and an approval they give later is refused. The last manager can't be removed. The server asks the user to confirm first.",
      inputSchema: z.object({ email: Email, confirmation_token: ConfirmationToken }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }) =>
      run(caller, async () => {
        const r = await removeMember(caller, email);
        if (!r.removed && r.invitationsCancelled === 0) return toolError(`${email} is not a member of your company and has no pending invitation.`);
        return ok(r.removed ? `✅ Removed ${email}. They lose access on their next request.` : `✅ Cancelled the pending invitation for ${email}.`, { email, ...r });
      }),
  );

  // Events ka fallback: jo client Events extension nahi samajhta, woh yahan se dekhe.
  server.registerTool(
    "list_recent_events",
    {
      title: "Recent events",
      description: "Lists the company's most recent events (po.approved, shipment.delayed, delivery.received, job.completed, approval.overdue), newest first. Use it in clients without the Events extension, or for 'what happened today'.",
      inputSchema: z.object({ name: z.enum(EVENT_NAMES).optional(), limit: z.number().int().min(1).max(50).default(20) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name, limit }) =>
      run(caller, async () => {
        const events = await recentEvents(caller, name, limit);
        return ok(events.length ? events.map((e) => `- ${e.timestamp.slice(0, 16).replace("T", " ")} ${e.name}: ${JSON.stringify(e.data)}`).join("\n") : "No events yet.", { events });
      }),
  );

  return server;
}

// ───────────── Request handling ─────────────

const handler = createMcpHandler(createServer);
const EXEC = new WeakMap<Request, ExecutionContext>();

const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const result = await resolveTenant(env.AUTH_DB, claims, requestIdOf(request));
    if (!result.ok) return jsonRpcError(result.status, result.message);
    const started = performance.now();
    const exec = EXEC.get(request);
    const waitUntil = (p: Promise<unknown>) => (exec ? exec.waitUntil(p) : p);
    type Rpc = { method?: string; params?: { name?: unknown } };
    let rpc = null as Rpc | null;
    if (request.method === "POST") {
      let body = await request.clone().json().catch(() => null);
      // Role policy aur confirmations (src/security.ts), SDK se pehle.
      const gate = await securityGate(body, result.ctx);
      if (gate.kind === "respond") {
        logToolCall({ tool: gate.tool, orgId: result.ctx.orgId, userId: result.ctx.userId, requestId: result.ctx.requestId, durationMs: performance.now() - started, outcome: gate.outcome });
        await waitUntil(audit(result.ctx, "tools/call", gate.tool, gate.outcome));
        return gate.response;
      }
      if (gate.changed) {
        body = gate.body;
        request = withBody(request, body);
      }
      rpc = body as Rpc | null;
      const eventsHandled = await handleEventRequest(body, result.ctx, (url, init) => fetch(url, init));
      if (eventsHandled) return eventsHandled;
    }
    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
    const res = await handler.fetch(request, {
      authInfo: { token: "", clientId: String(claims.azp ?? ""), scopes, expiresAt: claims.exp, resource: new URL(MCP_RESOURCE), extra: { tenant: result.ctx } },
    });
    if (rpc?.method === "tools/call") {
      const tool = typeof rpc.params?.name === "string" ? rpc.params.name : null;
      const outcome = await outcomeOf(res);
      logToolCall({ tool: tool ?? "unknown", orgId: result.ctx.orgId, userId: result.ctx.userId, requestId: result.ctx.requestId, durationMs: performance.now() - started, outcome, errorType: await errorTypeOf(res) });
      await waitUntil(audit(result.ctx, "tools/call", tool, outcome));
    }
    return res;
  },
  { resource: MCP_RESOURCE, issuer: `${env.BASE_URL}/api/auth` },
);

function jsonRpcError(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, { status });
}

const CORS_PATHS = ["/mcp", "/api/auth/oauth2/token", "/api/auth/oauth2/register", "/api/auth/jwks"];
const isCorsPath = (p: string) => CORS_PATHS.includes(p) || p.startsWith("/.well-known/");
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, DPoP, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};
function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS_HEADERS)) out.headers.set(k, v);
  return out;
}

async function tooLarge(request: Request): Promise<boolean> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return true;
  if (request.method !== "POST" || request.headers.has("content-length")) return false;
  return (await request.clone().arrayBuffer()).byteLength > MAX_BODY_BYTES;
}

async function route(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/mcp") {
    if (await tooLarge(request)) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `Request body is larger than ${MAX_BODY_BYTES} bytes.` } }, { status: 413 });
    return protectedMcp(request);
  }
  if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return auth.handler(request);
  if (pathname === "/sign-in") return signInPage();
  if (pathname === "/consent") return consentPage();
  if (pathname === "/choose-company") return chooseCompanyPage();
  if (pathname === "/") return new Response("SupplyLoop MCP server. Connect your MCP client to /mcp.", { headers: { "Content-Type": "text/plain" } });
  return new Response("Not found", { status: 404 });
}

export default {
  /** Events queue (aur uski DLQ, jo sirf store karti hai taake poll aur list_recent_events mein mile). */
  async queue(batch) {
    for (const msg of batch.messages) {
      const outcome = await processEventMessage(env.AUTH_DB, msg.body, { deliver: !batch.queue.endsWith("-dlq"), fetchFn: (url, init) => fetch(url, init) });
      if (outcome === "ack") msg.ack();
      else msg.retry();
    }
  },
  async fetch(request, _env, ctx) {
    EXEC.set(request, ctx);
    const { pathname } = new URL(request.url);
    if (!isCorsPath(pathname)) return route(request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    return withCors(await route(request));
  },
} satisfies ExportedHandler<Env>;
