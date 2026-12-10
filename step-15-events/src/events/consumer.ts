import { DatabaseError, TenantDatabaseMissing } from "../db";
import { userStateFor } from "../state/user-state-client";
import { companyPlacement, currentMembership, type TenantContext, type TenantEnvelope } from "../tenant";
import { eventsMessageSchema, type EventsMessage } from "./contracts";
import { markPublished, MAX_EVENTS_PER_READ, setSubscriber, subscriberIds, unpublishedEvents } from "./outbox";
import { deliverEvent } from "./webhook";

// The events queue's consumer (step 15), in the same Worker as /mcp. One
// message means "deliver this company's unpublished events to its webhook
// subscribers". It runs as the service, not as the person whose order caused
// the event (that order is already committed, a fact), and it checks each
// RECIPIENT instead: a subscriber removed from the company since subscribing
// gets nothing, and their subscriptions are dropped.
//
// Delivery is at least once. Each (subscription, event) delivery is recorded
// in the subscriber's UserState object, so a repeated message, a retry or the
// sweeper never sends the same event to the same subscription twice; a
// failed delivery is retried with the same webhook-id.

/** Tries per message before undeliverable events are given up on (the extension suggests 3 to 5). */
export const MAX_DELIVERY_ATTEMPTS = 4;
/** The service identity in logs and envelopes (book lesson 20.14). */
export const EVENTS_SERVICE = "service:events";

const retryDelay = (attempts: number) => Math.min(600, 30 * 2 ** (attempts - 1));

function log(event: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ event, ...fields }));
}

/** Delivers one company's unpublished events. Returns true when every delivery worked. */
export async function deliverCompanyEvents(env: Env, tenant: TenantEnvelope, finalAttempt: boolean): Promise<{ ok: boolean; delivered: number; duplicates: number; more: boolean } | null> {
  const placement = await companyPlacement(env.AUTH_DB, tenant.orgId);
  if (!placement) return null;
  // The service reads and marks the company's own outbox under its
  // row-level security; it acts for no member, so it has no admin rights.
  const service: TenantContext = { orgId: tenant.orgId, userId: EVENTS_SERVICE, requestId: tenant.requestId, role: "member", ...placement };

  const events = await unpublishedEvents(service);
  if (events.length === 0) return { ok: true, delivered: 0, duplicates: 0, more: false };

  let ok = true;
  let delivered = 0;
  let duplicates = 0;
  for (const userId of await subscriberIds(service)) {
    const state = userStateFor(env, { orgId: tenant.orgId, userId });
    // Authority at delivery time: only CURRENT members receive the company's events.
    if (!(await currentMembership(env.AUTH_DB, userId, tenant.orgId))) {
      await state.dropAllSubscriptions();
      await setSubscriber(service, userId, false);
      log("events_subscriber_removed", { orgId: tenant.orgId, userId, actor: EVENTS_SERVICE });
      continue;
    }
    const subscriptions = await state.activeSubscriptions();
    if (subscriptions.length === 0) {
      await setSubscriber(service, userId, false);
      continue;
    }
    for (const event of events) {
      for (const subscription of subscriptions.filter((s) => s.name === event.name)) {
        const claim = await state.claimDelivery(subscription.id, event.eventId);
        if (claim.duplicate) {
          duplicates++;
          continue;
        }
        const error = await deliverEvent(subscription, claim.webhookId, event);
        if (error === null) {
          await state.completeDelivery(subscription.id, event.eventId);
          delivered++;
        } else {
          ok = false;
          log("event_delivery_failed", { orgId: tenant.orgId, userId, subscriptionId: subscription.id, eventId: event.eventId, error, finalAttempt });
        }
      }
    }
  }

  // Published once delivered everywhere, or when we give up on the receivers
  // that keep failing (the event stays readable by polling and list_recent_events).
  if (ok || finalAttempt) await markPublished(service, events.map((e) => e.eventId));
  return { ok, delivered, duplicates, more: events.length === MAX_EVENTS_PER_READ };
}

export async function handleEventsBatch(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const parsed = eventsMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      log("events_message_malformed", { id: message.id });
      message.ack();
      continue;
    }
    const { tenant } = parsed.data;
    const fields = { orgId: tenant.orgId, requestId: tenant.requestId, attempt: message.attempts, actor: EVENTS_SERVICE };
    try {
      const result = await deliverCompanyEvents(env, tenant, message.attempts >= MAX_DELIVERY_ATTEMPTS);
      if (!result) {
        log("events_company_gone", fields);
        message.ack();
        continue;
      }
      log("events_delivered", { ...fields, ...result });
      if (!result.ok && message.attempts < MAX_DELIVERY_ATTEMPTS) {
        message.retry({ delaySeconds: retryDelay(message.attempts) });
        continue;
      }
      // A full page: there may be more; ask for the next one.
      if (result.more) await env.EVENTS.send({ kind: "deliver-company-events", tenant } satisfies EventsMessage);
      message.ack();
    } catch (error) {
      const kind = error instanceof DatabaseError || error instanceof TenantDatabaseMissing ? (error as Error).name : "Error";
      log("events_retry", { ...fields, error: kind });
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}

/**
 * The events dead-letter queue: a message that failed every retry (the
 * database was down). Nothing is lost, because the events are still in the
 * outbox; the sweeper will ask again. Logged and acknowledged.
 */
export async function handleEventDeadLetters(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const parsed = eventsMessageSchema.safeParse(message.body);
    log("events_dead_letter", { id: message.id, orgId: parsed.success ? parsed.data.tenant.orgId : null, actor: EVENTS_SERVICE });
    message.ack();
  }
}

/**
 * The sweeper (a Cron Trigger): asks for delivery for every company, so an
 * event whose queue send failed after its commit is still delivered. It runs
 * with no person behind it, under its own service identity, and only enqueues;
 * the consumer does the rest.
 */
export async function sweepOutboxes(env: Env): Promise<number> {
  const { results } = await env.AUTH_DB.prepare('SELECT "id" FROM "organization" ORDER BY "id"').all<{ id: string }>();
  const requestId = `sweep-${crypto.randomUUID()}`;
  const messages = results.map((org) => ({ body: { kind: "deliver-company-events", tenant: { orgId: org.id, userId: EVENTS_SERVICE, requestId } } satisfies EventsMessage }));
  for (let i = 0; i < messages.length; i += 100) await env.EVENTS.sendBatch(messages.slice(i, i + 100));
  log("events_sweep", { companies: messages.length, actor: EVENTS_SERVICE });
  return messages.length;
}
