import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { SignedInUser } from "./auth-flow";
import { signUpAndConnect } from "./auth-flow";
import { callConfirmedTool, callTool } from "./mcp-client";
import { seedCompany } from "./inventory-db";
import { asSuperuser } from "./pg";
import { asUser, joinAsMember } from "./tenancy/companies";

// The purchase-order approval Workflow (the "multi-step job with waiting"
// extra). Each test raises an order, drives its run with the real tools, and
// checks the run's end and the order's card. Authority is re-checked at run
// time: a manager demoted after pressing approve doesn't send the order, and
// an order whose requester has left is never sent (AGENTS.md, "Authority at
// run time").

type Card = { po_number: string; status: string; reason: string | null; sent_at: string | null; expected_on: string | null; reminders: number; received_at: string | null; lines: Array<{ sku: string; received: number | null }> };

let manager: SignedInUser;
beforeAll(async () => {
  manager = await signUpAndConnect("Maya Manager");
  await seedCompany(manager.orgId);
});

const card = async (user: SignedInUser, po: string) => (await callTool<Card>("get_purchase_order", { po_number: po }, asUser(user))).structuredContent!;
const onHand = async (user: SignedInUser, sku: string) => (await callTool<{ product: { on_hand: number; on_order: number } }>("get_product", { product: sku }, asUser(user))).structuredContent!.product;

/** Raises an order as `user` and returns its number and its run's introspector. */
async function raise(user: SignedInUser, quantity = 24): Promise<string> {
  const raised = await callTool<Card>("create_purchase_order", { supplier: "Punjab Oil Mills", lines: [{ product: "OIL-1L", quantity }] }, asUser(user));
  expect(raised.isError, raised.content[0]?.text).toBeFalsy();
  expect(raised.structuredContent!.status).toBe("pending_approval");
  return raised.structuredContent!.po_number;
}

describe("approval, sending and delivery", () => {
  it("approve → sent with an expected date → received adds the stock once and ends the run", async () => {
    const runs = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await runs.modifyAll(async (m) => m.disableRetryDelays());
      const before = await onHand(manager, "OIL-1L");
      const po = await raise(manager, 36);
      expect((await onHand(manager, "OIL-1L")).on_order).toBe(before.on_order + 36);
      const [run] = await runs.get();
      await run!.waitForStepResult({ name: "check the requester" });

      const approved = await callConfirmedTool("decide_purchase_order", { po_number: po, decision: "approve" }, asUser(manager));
      expect(approved.isError, approved.content[0]?.text).toBeFalsy();
      await run!.waitForStepResult({ name: "apply decision 1" });
      const sent = await card(manager, po);
      expect(sent.status).toBe("sent");
      expect(sent.sent_at).not.toBeNull();
      expect(sent.expected_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const received = await callTool<Card>("receive_delivery", { po_number: po, note: "DN-1001" }, asUser(manager));
      expect(received.isError, received.content[0]?.text).toBeFalsy();
      expect(received.structuredContent!.status).toBe("received");
      expect(received.structuredContent!.lines[0]!.received).toBe(36);
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ poNumber: po, end: "sent_and_received" });

      const after = await onHand(manager, "OIL-1L");
      expect(after.on_hand).toBe(before.on_hand + 36);
      expect(after.on_order).toBe(before.on_order);
      // Receiving again adds nothing (idempotent): the order is no longer sent.
      expect((await callTool("receive_delivery", { po_number: po }, asUser(manager))).isError).toBe(true);
      expect((await onHand(manager, "OIL-1L")).on_hand).toBe(after.on_hand);
    } finally {
      await runs.dispose();
    }
  });

  it("records a short delivery as received, line by line", async () => {
    const runs = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await runs.modifyAll(async (m) => m.disableRetryDelays());
      const po = await raise(manager, 20);
      const [run] = await runs.get();
      await run!.waitForStepResult({ name: "check the requester" });
      await callConfirmedTool("decide_purchase_order", { po_number: po, decision: "approve" }, asUser(manager));
      await run!.waitForStepResult({ name: "apply decision 1" });
      const before = (await onHand(manager, "OIL-1L")).on_hand;
      const received = await callTool<Card>("receive_delivery", { po_number: po, received: [{ product: "OIL-1L", quantity: 18 }] }, asUser(manager));
      expect(received.structuredContent!.lines[0]!.received).toBe(18);
      expect((await onHand(manager, "OIL-1L")).on_hand).toBe(before + 18);
      await run!.waitForStatus("complete");
    } finally {
      await runs.dispose();
    }
  });

  it("a rejection closes the order with the manager's reason, and nothing is sent", async () => {
    const runs = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await runs.modifyAll(async (m) => m.disableRetryDelays());
      const po = await raise(manager);
      const [run] = await runs.get();
      await run!.waitForStepResult({ name: "check the requester" });
      await callTool("decide_purchase_order", { po_number: po, decision: "reject", reason: "We have enough oil" }, asUser(manager));
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ poNumber: po, end: "rejected" });
      expect(await card(manager, po)).toMatchObject({ status: "rejected", sent_at: null, reason: "We have enough oil" });
    } finally {
      await runs.dispose();
    }
  });

  it("expires an order nobody decides on, after the approval wait times out", async () => {
    const runs = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await runs.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.forceEventTimeout({ name: "wait for a decision 1" });
      });
      const po = await raise(manager);
      const [run] = await runs.get();
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ poNumber: po, end: "expired" });
      expect(await card(manager, po)).toMatchObject({ status: "expired", reason: expect.stringContaining("No manager approved it") });
    } finally {
      await runs.dispose();
    }
  });

  it("records a reminder when the delivery is late, and marks the order overdue in the card's words", async () => {
    const runs = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await runs.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.forceEventTimeout({ name: "wait for the delivery 1" });
      });
      const po = await raise(manager);
      const [run] = await runs.get();
      await run!.waitForStepResult({ name: "check the requester" });
      await callConfirmedTool("decide_purchase_order", { po_number: po, decision: "approve" }, asUser(manager));
      await run!.waitForStepResult({ name: "reminder 1" });
      const late = await card(manager, po);
      expect(late.reminders).toBe(1);
      expect(late.reason).toContain("Reminder 1 of 5");
      // The delivery arrives after the reminder: the run ends normally.
      await callTool("receive_delivery", { po_number: po }, asUser(manager));
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ poNumber: po, end: "sent_and_received" });
    } finally {
      await runs.dispose();
    }
  });

  it("cancelling an order waiting for approval wakes its run, which ends without sending", async () => {
    const runs = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await runs.modifyAll(async (m) => m.disableRetryDelays());
      const po = await raise(manager);
      const [run] = await runs.get();
      await run!.waitForStepResult({ name: "check the requester" });
      const cancelled = await callConfirmedTool("cancel_purchase_order", { po_number: po, reason: "Supplier closed for Eid" }, asUser(manager));
      expect(cancelled.isError, cancelled.content[0]?.text).toBeFalsy();
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ poNumber: po, end: "cancelled" });
      expect(await card(manager, po)).toMatchObject({ status: "cancelled", sent_at: null });
    } finally {
      await runs.dispose();
    }
  });
});

describe("authority at run time", () => {
  // A company of its own: the earlier tests used most of the first manager's
  // 20 writes a minute.
  beforeAll(async () => {
    manager = await signUpAndConnect("Rana Manager");
    await seedCompany(manager.orgId);
  });

  it("a member can raise an order but not approve it", async () => {
    const staff = await joinAsMember(manager, "Sam Staff");
    const runs = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await runs.modifyAll(async (m) => m.disableRetryDelays());
      const po = await raise(staff);
      const refused = await callTool("decide_purchase_order", { po_number: po, decision: "approve" }, asUser(staff));
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain("Forbidden (403)");
      expect((await card(staff, po)).status).toBe("pending_approval");
      // The manager can.
      const [run] = await runs.get();
      await run!.waitForStepResult({ name: "check the requester" });
      await callConfirmedTool("decide_purchase_order", { po_number: po, decision: "reject" }, asUser(manager));
      await run!.waitForStatus("complete");
    } finally {
      await runs.dispose();
    }
  });

  it("ignores an approval from a manager demoted after pressing it: the order is not sent", async () => {
    const second = await joinAsMember(manager, "Dee Demoted");
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = \'admin\' WHERE "userId" = ? AND "organizationId" = ?').bind(second.userId, manager.orgId).run();
    const runs = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await runs.modifyAll(async (m) => m.disableRetryDelays());
      const po = await raise(manager);
      const [run] = await runs.get();
      await run!.waitForStepResult({ name: "check the requester" });
      // Pressed approve (the tool checked the role then), then demoted before the run acts on it.
      const instance = await env.PO_APPROVAL.get((await asSuperuser(async (c) => (await c.query("select workflow_id from purchase_orders where org_id = $1 and po_number = $2", [manager.orgId, po])).rows[0].workflow_id)) as string);
      await env.AUTH_DB.prepare('UPDATE "member" SET "role" = \'member\' WHERE "userId" = ? AND "organizationId" = ?').bind(second.userId, manager.orgId).run();
      await instance.sendEvent({ type: "po-decision", payload: { decision: "approve", by: second.userId, reason: null } });
      await run!.waitForStepResult({ name: "apply decision 1" });
      const after = await card(manager, po);
      expect(after.status).toBe("pending_approval");
      expect(after.sent_at).toBeNull();
      expect(after.reason).toContain("no longer a manager");
      // The run is still waiting for a real manager's decision.
      await callTool("decide_purchase_order", { po_number: po, decision: "reject", reason: "Too much oil" }, asUser(manager));
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ poNumber: po, end: "rejected" });
    } finally {
      await runs.dispose();
    }
  });

  it("never sends an order whose requester was removed before the approval", async () => {
    const leaver = await joinAsMember(manager, "Lee Leaver");
    const runs = await introspectWorkflow(env.PO_APPROVAL);
    try {
      await runs.modifyAll(async (m) => m.disableRetryDelays());
      const po = await raise(leaver);
      const [run] = await runs.get();
      await run!.waitForStepResult({ name: "check the requester" });
      expect((await callConfirmedTool<{ removed: boolean }>("remove_member", { email: leaver.email }, asUser(manager))).structuredContent!.removed).toBe(true);
      await callConfirmedTool("decide_purchase_order", { po_number: po, decision: "approve" }, asUser(manager));
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ poNumber: po, end: "rejected" });
      expect(await card(manager, po)).toMatchObject({ status: "rejected", sent_at: null, reason: expect.stringContaining("no longer a member") });
    } finally {
      await runs.dispose();
    }
  });
});
