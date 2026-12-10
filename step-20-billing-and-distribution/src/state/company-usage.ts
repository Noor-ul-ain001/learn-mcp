import { DurableObject } from "cloudflare:workers";
import { periodResetsAt, usagePeriod, type CompanyPlan } from "../billing/plans";

// One CompanyUsage object per company, named org:<orgId>:company with the
// tenant helper (src/state/user-state-client.ts). It counts the company's
// units this month and keeps a short-lived copy of its plan.
//
// Why a Durable Object: every call for one company reaches this one object,
// and it handles them one at a time. Twenty calls at once each read and add
// to the same counter in turn, so together they can never pass the limit. A
// KV counter can't promise that (two reads can see the same old number).
//
// It is per COMPANY, not per user: plans and limits belong to the company,
// and one company's usage never counts against another's, because another
// company is another object.
//
// The plan copy: the source of truth is Neon (company_plan). The object keeps
// it for PLAN_TTL_MS so most calls need no database round trip. The Stripe
// webhook replaces it as soon as a plan changes; an expired copy is reloaded
// from Neon by the meter (src/billing/meter.ts).

export const PLAN_TTL_MS = 5 * 60 * 1000;

interface Counter {
  period: string;
  used: number;
}

interface StoredPlan {
  plan: CompanyPlan;
  loadedAt: number;
}

export type UsageDecision = { allowed: boolean; used: number; limit: number; resetsAt: string };

export interface UsageView {
  period: string;
  used: number;
  resetsAt: string;
}

const COUNTER = "counter";
const PLAN = "plan";

export class CompanyUsage extends DurableObject<Env> {
  private async counter(now: number): Promise<Counter> {
    const period = usagePeriod(now);
    const stored = await this.ctx.storage.get<Counter>(COUNTER);
    // A new month starts from zero.
    return stored && stored.period === period ? stored : { period, used: 0 };
  }

  /** The plan copy, or null if there is none or it is older than PLAN_TTL_MS. */
  async cachedPlan(now: number = Date.now()): Promise<CompanyPlan | null> {
    const stored = await this.ctx.storage.get<StoredPlan>(PLAN);
    return stored && now - stored.loadedAt <= PLAN_TTL_MS ? stored.plan : null;
  }

  /** Stores a plan freshly read from Neon, or just changed by the Stripe webhook. */
  async setPlan(plan: CompanyPlan, now: number = Date.now()): Promise<void> {
    await this.ctx.storage.put<StoredPlan>(PLAN, { plan, loadedAt: now });
  }

  /**
   * Takes `units` if they fit under `limit` this month. Read, compare and
   * write happen in one turn of this object, with no other call in between,
   * so concurrent calls can't both take the last units.
   */
  async take(units: number, limit: number, now: number = Date.now()): Promise<UsageDecision> {
    const c = await this.counter(now);
    const resetsAt = periodResetsAt(now);
    if (c.used + units > limit) return { allowed: false, used: c.used, limit, resetsAt };
    await this.ctx.storage.put<Counter>(COUNTER, { period: c.period, used: c.used + units });
    return { allowed: true, used: c.used + units, limit, resetsAt };
  }

  /** This month's usage, for get_my_plan. Takes nothing. */
  async usage(now: number = Date.now()): Promise<UsageView> {
    const c = await this.counter(now);
    return { period: c.period, used: c.used, resetsAt: periodResetsAt(now) };
  }
}
