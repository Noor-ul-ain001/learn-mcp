import { DurableObject } from "cloudflare:workers";
import type { EventName, WebhookSubscription } from "../events/contracts";

// One UserState object per signed-in user IN ONE COMPANY, named
// org:<orgId>:user:<userId> with the tenant helper (src/state/user-state-client.ts).
// It holds the small, per-user state that must be exact and must survive
// between tool calls, which the stateless /mcp handler can't keep:
//
//   - the user's draft order, built over several messages (add_to_draft…);
//   - the user's write rate limit (every write tool asks it first).
//
// Every call for one name reaches this one object, and it handles them one
// at a time, so two simultaneous calls can't both read the same count.
// Storage is the object's own SQLite database (the free plan's backend),
// used here through its simple key-value API. Business records never live
// here: a submitted order goes to Neon, and the draft is then cleared.
//
// The object knows nothing about who may call it: the Worker resolves the
// tenant from the verified token and only then opens the object by name.

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_LINES = 20;

export interface DraftLine {
  product: string;
  quantity: number;
}

export interface Draft {
  /** A new random id for every new draft: the idempotency key of its order (db/migrations/0012). */
  draftId: string;
  customer: string | null;
  lines: DraftLine[];
  createdAt: number;
  updatedAt: number;
}

export interface DraftChange {
  /** Set or replace the customer. */
  customer?: string;
  /** Each product's new quantity; 0 removes the line. Names are already the company's own. */
  lines?: DraftLine[];
}

export type RateDecision = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number; limit: number };

interface Bucket {
  tokens: number;
  updatedAt: number;
}

const DRAFT = "draft";
const BUCKET = "write-bucket";
// Step 15: the user's webhook subscriptions, and one record per delivery.
const SUBSCRIPTIONS = "event-subscriptions";
const DELIVERY = "delivery:";

/** A new subscription id (sent to receivers as X-MCP-Subscription-Id). */
export function newSubscriptionId(): string {
  return `sub_${crypto.randomUUID().replaceAll("-", "")}`;
}

/** At most this many webhook subscriptions per user. */
export const MAX_SUBSCRIPTIONS = 10;
/** How long delivery records are kept to recognise a duplicate. */
const DELIVERY_RECORD_MS = 7 * 24 * 60 * 60 * 1000;

interface DeliveryRecord {
  /** The webhook-id this delivery uses on every attempt. */
  webhookId: string;
  done: boolean;
  at: number;
}

export class UserState extends DurableObject<Env> {
  // -------------------------------------------------------------------------
  // The draft order

  /** The current draft, or null when there is none (or it expired). */
  async getDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>(DRAFT)) ?? null;
  }

  /**
   * Applies a change to the draft (starting a new one if needed) and returns
   * it. Refuses more than MAX_DRAFT_LINES lines, changing nothing.
   */
  async changeDraft(change: DraftChange, now = Date.now()): Promise<{ ok: true; draft: Draft } | { ok: false; error: string }> {
    const draft: Draft = (await this.getDraft()) ?? { draftId: crypto.randomUUID(), customer: null, lines: [], createdAt: now, updatedAt: now };
    const lines = new Map(draft.lines.map((l) => [l.product, l.quantity]));
    for (const line of change.lines ?? []) {
      if (line.quantity === 0) lines.delete(line.product);
      else lines.set(line.product, line.quantity);
    }
    if (lines.size > MAX_DRAFT_LINES) return { ok: false, error: `A draft can have at most ${MAX_DRAFT_LINES} lines.` };
    const next: Draft = {
      ...draft,
      customer: change.customer ?? draft.customer,
      lines: [...lines].map(([product, quantity]) => ({ product, quantity })),
      updatedAt: now,
    };
    await this.ctx.storage.put(DRAFT, next);
    // Clean up after a day of no changes (see alarm()). Setting it again
    // replaces the old alarm, so it is always a day after the last change.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft: next };
  }

  /**
   * Clears the draft. With an id, clears it only if it is still that draft:
   * submit_draft passes the id it saved, so a draft started meanwhile (in
   * another chat) is never thrown away by mistake.
   */
  async clearDraft(draftId?: string): Promise<boolean> {
    const draft = await this.getDraft();
    if (!draft || (draftId && draft.draftId !== draftId)) return false;
    await this.ctx.storage.delete(DRAFT);
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  /**
   * Runs when the alarm fires, even if no request arrives: clears a draft
   * left untouched for DRAFT_TTL_MS. Between requests and alarms the object
   * isn't running at all (it is evicted from memory and costs nothing); its
   * storage stays, and the alarm wakes it up.
   */
  async alarm(): Promise<void> {
    const draft = await this.getDraft();
    if (!draft) return;
    const due = draft.updatedAt + DRAFT_TTL_MS;
    if (Date.now() >= due) await this.ctx.storage.delete(DRAFT);
    else await this.ctx.storage.setAlarm(due); // Changed since the alarm was set.
  }

  // -------------------------------------------------------------------------
  // The write rate limit: a token bucket, exact per user.

  /**
   * Takes one write from the user's allowance: `limit` writes per `windowMs`,
   * refilled smoothly (a token bucket), so a burst of `limit` is allowed and
   * then one more every windowMs / limit. Answers in order, one call at a
   * time, so simultaneous calls can't overspend it.
   */
  async takeWrite(limit: number, windowMs: number, now = Date.now()): Promise<RateDecision> {
    const ratePerMs = limit / windowMs;
    const saved = await this.ctx.storage.get<Bucket>(BUCKET);
    const tokens = Math.min(limit, (saved?.tokens ?? limit) + (saved ? (now - saved.updatedAt) * ratePerMs : 0));
    if (tokens < 1) {
      await this.ctx.storage.put(BUCKET, { tokens, updatedAt: now });
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - tokens) / ratePerMs / 1000)), limit };
    }
    await this.ctx.storage.put(BUCKET, { tokens: tokens - 1, updatedAt: now });
    return { allowed: true, remaining: Math.floor(tokens - 1) };
  }
  // -------------------------------------------------------------------------
  // Step 15: webhook subscriptions to the Events extension. Kept here, per
  // user, because they are small, belong to one person and must change
  // consistently (a subscribe and an unsubscribe can't interleave). A
  // company-wide event finds these users through the event_subscribers index
  // in Neon (src/events/outbox.ts).

  /** The user's subscriptions that haven't expired (expired ones are removed). */
  async activeSubscriptions(now = Date.now()): Promise<WebhookSubscription[]> {
    const all = (await this.ctx.storage.get<WebhookSubscription[]>(SUBSCRIPTIONS)) ?? [];
    const live = all.filter((s) => s.expiresAt > now);
    if (live.length !== all.length) await this.ctx.storage.put(SUBSCRIPTIONS, live);
    return live;
  }

  /**
   * Adds or refreshes a subscription (the same event name and URL is the same
   * subscription: calling subscribe again only renews it). Refuses more than
   * MAX_SUBSCRIPTIONS.
   */
  async upsertSubscription(
    input: { id?: string; name: EventName; url: string; secret: string; ttlMs: number },
    now = Date.now(),
  ): Promise<{ ok: true; subscription: WebhookSubscription } | { ok: false; error: string }> {
    const live = await this.activeSubscriptions(now);
    const existing = live.find((s) => s.name === input.name && s.url === input.url);
    if (!existing && live.length >= MAX_SUBSCRIPTIONS) return { ok: false, error: `You can have at most ${MAX_SUBSCRIPTIONS} webhook subscriptions.` };
    const subscription: WebhookSubscription = {
      id: existing?.id ?? input.id ?? newSubscriptionId(),
      name: input.name,
      url: input.url,
      secret: input.secret,
      createdAt: existing?.createdAt ?? now,
      expiresAt: now + input.ttlMs,
    };
    await this.ctx.storage.put(SUBSCRIPTIONS, [...live.filter((s) => s !== existing), subscription]);
    return { ok: true, subscription };
  }

  /** Removes one subscription. Returns how many the user still has. */
  async removeSubscription(name: EventName, url: string): Promise<{ removed: boolean; remaining: number }> {
    const live = await this.activeSubscriptions();
    const kept = live.filter((s) => !(s.name === name && s.url === url));
    await this.ctx.storage.put(SUBSCRIPTIONS, kept);
    return { removed: kept.length !== live.length, remaining: kept.length };
  }

  /** Removes every subscription (the user left the company). */
  async dropAllSubscriptions(): Promise<void> {
    await this.ctx.storage.delete(SUBSCRIPTIONS);
  }

  /**
   * Starts (or resumes) the delivery of one event to one subscription.
   * `duplicate` is true when it was already delivered: the queue delivers at
   * least once, so a second copy of a message must not send the event again.
   * A delivery that failed before keeps its webhook-id, so the receiver can
   * recognise our retry.
   */
  async claimDelivery(subscriptionId: string, eventId: string, now = Date.now()): Promise<{ duplicate: boolean; webhookId: string }> {
    const key = `${DELIVERY}${subscriptionId}:${eventId}`;
    const record = await this.ctx.storage.get<DeliveryRecord>(key);
    if (record?.done) return { duplicate: true, webhookId: record.webhookId };
    const webhookId = record?.webhookId ?? `msg_${crypto.randomUUID().replaceAll("-", "")}`;
    if (!record) await this.ctx.storage.put(key, { webhookId, done: false, at: now } satisfies DeliveryRecord);
    return { duplicate: false, webhookId };
  }

  /** Records a delivery as done, and forgets records older than a week. */
  async completeDelivery(subscriptionId: string, eventId: string, now = Date.now()): Promise<void> {
    const key = `${DELIVERY}${subscriptionId}:${eventId}`;
    const record = await this.ctx.storage.get<DeliveryRecord>(key);
    await this.ctx.storage.put(key, { webhookId: record?.webhookId ?? "", done: true, at: now } satisfies DeliveryRecord);
    const old = await this.ctx.storage.list<DeliveryRecord>({ prefix: DELIVERY, limit: 200 });
    const expired = [...old].filter(([, r]) => now - r.at > DELIVERY_RECORD_MS).map(([k]) => k);
    if (expired.length > 0) await this.ctx.storage.delete(expired);
  }
}
