import { env } from "cloudflare:workers";
import { withTenant, type TenantQuery } from "../db";
import { tenantEnvelope, type TenantContext } from "../tenant";
import type { EventName, EventOccurrence, EventsMessage } from "./contracts";
import { inSpan } from "../observability/trace";

// The transactional outbox (step 15). Writes happen inside the transaction
// of the change that caused the event; reads happen under the company's
// row-level security like every other business table.

/** Default monthly sales target when a company has no settings row (matches the column default). */
export const DEFAULT_MONTHLY_SALES_TARGET = 1_000_000;

/** The most events one poll or list returns. */
export const MAX_EVENTS_PER_READ = 50;

interface OutboxRow extends Record<string, unknown> {
  seq: string;
  event_id: string;
  name: EventName;
  data: Record<string, unknown>;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Cursors: opaque to clients. Inside, the last seq the client has seen.

export function encodeCursor(seq: number | string): string {
  return `c1.${String(seq)}`;
}

/** The seq inside a cursor, or null when it isn't one of ours. */
export function decodeCursor(cursor: string): number | null {
  const match = /^c1\.(\d{1,18})$/.exec(cursor);
  return match ? Number(match[1]) : null;
}

// ---------------------------------------------------------------------------
// Writing: called INSIDE the order's transaction.

/**
 * Records the events a newly saved order causes, in the same transaction:
 * always order.created, and sales.threshold_reached when this order moves its
 * month's total from below the company's monthly target to at or above it.
 * A repeat (same order number, same month and target) changes nothing.
 */
export async function recordOrderEvents(
  query: TenantQuery,
  caller: TenantContext,
  order: { order_no: string; order_date: string; total: number; customer: string },
): Promise<void> {
  const insert = (name: EventName, dedupeKey: string, data: Record<string, unknown>) =>
    query(
      `insert into event_outbox (org_id, name, dedupe_key, data, caused_by, request_id)
       values ($1, $2, $3, $4::jsonb, $5, $6)
       on conflict (org_id, name, dedupe_key) do nothing`,
      [caller.orgId, name, dedupeKey, JSON.stringify(data), caller.userId, caller.requestId],
    );

  await insert("order.created", order.order_no, {
    order_no: order.order_no,
    order_date: order.order_date,
    total: order.total,
    // Cut to the schema's limit; it is a stored name, never more than that.
    customer: order.customer.slice(0, 200),
  });

  const month = order.order_date.slice(0, 7);
  const [row] = await query<{ target: string | null; after: string }>(
    `select (select monthly_sales_target from company_settings where org_id = $1) as target,
            coalesce(sum(i.quantity * i.unit_price), 0) as after
     from orders o
     join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
     where o.org_id = $1 and o.order_date >= ($2 || '-01')::date and o.order_date < (($2 || '-01')::date + interval '1 month')`,
    [caller.orgId, month],
  );
  const target = row?.target == null ? DEFAULT_MONTHLY_SALES_TARGET : Number(row.target);
  const after = Number(row?.after ?? 0);
  const before = after - order.total;
  if (target > 0 && before < target && after >= target) {
    await insert("sales.threshold_reached", `${month}:${target}`, { month, total: Math.round(after * 100) / 100, threshold: target });
  }
}

// ---------------------------------------------------------------------------
// After the commit: ask the queue to deliver.

/**
 * Asks the events queue to deliver the company's new events. Called after the
 * order's transaction has committed. If the send fails, nothing is lost: the
 * events are in the outbox, polling clients see them, and the next delivery
 * for the company (or the sweeper) sends them to webhooks.
 */
export async function requestDelivery(caller: TenantContext): Promise<void> {
  const message: EventsMessage = { kind: "deliver-company-events", tenant: tenantEnvelope(caller) };
  try {
    await inSpan("queue.send events", { "stockroom.org": message.tenant.orgId }, () => env.EVENTS.send(message));
  } catch {
    console.log(JSON.stringify({ event: "events_send_failed", orgId: caller.orgId, requestId: caller.requestId }));
  }
}

// ---------------------------------------------------------------------------
// Reading.

function toOccurrence(row: OutboxRow): EventOccurrence {
  return { eventId: row.event_id, name: row.name, timestamp: new Date(row.created_at).toISOString(), data: row.data, cursor: encodeCursor(row.seq) };
}

/** The latest seq in the company's outbox (0 when it has none): "now" for a new poller. */
export async function latestSeq(caller: TenantContext): Promise<number> {
  const [row] = await withTenant(caller, (query, c) => query<{ seq: string | null }>("select max(seq) as seq from event_outbox where org_id = $1", [c.orgId]));
  return Number(row?.seq ?? 0);
}

/**
 * Events after `afterSeq`, oldest first, optionally of one name and no older
 * than `maxAgeMs`. `truncated` is true when events the client hadn't seen were
 * skipped because of maxAgeMs.
 */
export async function readEvents(
  caller: TenantContext,
  options: { afterSeq: number; name?: EventName; limit: number; maxAgeMs?: number },
): Promise<{ events: EventOccurrence[]; hasMore: boolean; truncated: boolean; lastSeq: number }> {
  return withTenant(caller, async (query, c) => {
    const floor = options.maxAgeMs === undefined ? null : new Date(Date.now() - options.maxAgeMs).toISOString();
    const rows = await query<OutboxRow>(
      `select seq, event_id, name, data, created_at from event_outbox
       where org_id = $1 and seq > $2 and ($3::text is null or name = $3) and ($4::timestamptz is null or created_at >= $4)
       order by seq limit $5`,
      [c.orgId, options.afterSeq, options.name ?? null, floor, options.limit + 1],
    );
    let truncated = false;
    if (floor) {
      const [skipped] = await query<{ n: number }>(
        "select count(*)::int as n from event_outbox where org_id = $1 and seq > $2 and ($3::text is null or name = $3) and created_at < $4",
        [c.orgId, options.afterSeq, options.name ?? null, floor],
      );
      truncated = (skipped?.n ?? 0) > 0;
    }
    const page = rows.slice(0, options.limit);
    return {
      events: page.map(toOccurrence),
      hasMore: rows.length > options.limit,
      truncated,
      lastSeq: page.length > 0 ? Number(page[page.length - 1]!.seq) : options.afterSeq,
    };
  });
}

/** The most recent events, newest first (list_recent_events). */
export async function recentEvents(caller: TenantContext, options: { name?: EventName; limit: number }): Promise<EventOccurrence[]> {
  const rows = await withTenant(caller, (query, c) =>
    query<OutboxRow>(
      `select seq, event_id, name, data, created_at from event_outbox
       where org_id = $1 and ($2::text is null or name = $2) order by seq desc limit $3`,
      [c.orgId, options.name ?? null, options.limit],
    ),
  );
  return rows.map(toOccurrence);
}

// ---------------------------------------------------------------------------
// Delivery bookkeeping (the queue consumer).

/** The company's events not yet delivered to webhooks, oldest first. */
export async function unpublishedEvents(caller: TenantContext, limit = MAX_EVENTS_PER_READ): Promise<EventOccurrence[]> {
  const rows = await withTenant(caller, (query, c) =>
    query<OutboxRow>(
      "select seq, event_id, name, data, created_at from event_outbox where org_id = $1 and published_at is null order by seq limit $2",
      [c.orgId, limit],
    ),
  );
  return rows.map(toOccurrence);
}

export async function markPublished(caller: TenantContext, eventIds: string[]): Promise<void> {
  if (eventIds.length === 0) return;
  await withTenant(
    caller,
    (query, c) => query("update event_outbox set published_at = now() where org_id = $1 and event_id = any($2::uuid[]) and published_at is null", [c.orgId, eventIds]),
    { write: true },
  );
}

/** The users of the company who hold webhook subscriptions. */
export async function subscriberIds(caller: TenantContext): Promise<string[]> {
  const rows = await withTenant(caller, (query, c) => query<{ user_id: string }>("select user_id from event_subscribers where org_id = $1 order by user_id", [c.orgId]));
  return rows.map((r) => r.user_id);
}

/** Adds the caller to (or, with `subscribed` false, removes them from) the company's subscriber index. */
export async function setSubscriber(caller: TenantContext, userId: string, subscribed: boolean): Promise<void> {
  await withTenant(
    caller,
    (query, c) =>
      subscribed
        ? query(
            `insert into event_subscribers (org_id, user_id) values ($1, $2)
             on conflict (org_id, user_id) do update set updated_at = now()`,
            [c.orgId, userId],
          )
        : query("delete from event_subscribers where org_id = $1 and user_id = $2", [c.orgId, userId]),
    { write: true },
  );
}
