import { DurableObject } from "cloudflare:workers";

// One UserState object per signed-in user IN ONE COMPANY, named
// org:<orgId>:user:<userId> with the tenant helper (src/state/user-state-client.ts).
// It holds the small, per-user state that must be exact and must survive
// between tool calls, which the stateless /mcp handler can't keep:
//
//   - the user's draft purchase order, built over several messages (add_to_po_draft…);
//   - the user's write rate limit (every write tool asks it first).
//
// Every call for one name reaches this one object, and it handles them one
// at a time, so two simultaneous calls can't both read the same count.
// Storage is the object's own SQLite database (the free plan's backend),
// used here through its simple key-value API. Business records never live
// here: a submitted purchase order goes to Neon, and the draft is then cleared.
//
// The object knows nothing about who may call it: the Worker resolves the
// tenant from the verified token and only then opens the object by name.

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_LINES = 20;

export interface DraftLine {
  /** The product's SKU (checked against the company's products before it is added). */
  sku: string;
  quantity: number;
}

export interface Draft {
  /** A new random id for every new draft: the idempotency key of its purchase order. */
  draftId: string;
  supplier: string | null;
  lines: DraftLine[];
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DraftChange {
  /** Set or replace the supplier (its exact name, already checked). */
  supplier?: string;
  /** Each product's new quantity; 0 removes the line. */
  lines?: DraftLine[];
  note?: string;
}

export type RateDecision = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number; limit: number };

interface Bucket {
  tokens: number;
  updatedAt: number;
}

const DRAFT = "draft";
const BUCKET = "write-bucket";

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
    const draft: Draft = (await this.getDraft()) ?? { draftId: crypto.randomUUID(), supplier: null, lines: [], note: null, createdAt: now, updatedAt: now };
    const lines = new Map(draft.lines.map((l) => [l.sku, l.quantity]));
    for (const line of change.lines ?? []) {
      if (line.quantity === 0) lines.delete(line.sku);
      else lines.set(line.sku, line.quantity);
    }
    if (lines.size > MAX_DRAFT_LINES) return { ok: false, error: `A draft can have at most ${MAX_DRAFT_LINES} lines.` };
    const next: Draft = {
      ...draft,
      supplier: change.supplier ?? draft.supplier,
      note: change.note ?? draft.note,
      lines: [...lines].map(([sku, quantity]) => ({ sku, quantity })),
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
   * submit_po_draft passes the id it saved, so a draft started meanwhile (in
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
}
