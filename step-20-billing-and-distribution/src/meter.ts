// Step 20: CompanyMeter Durable Object. Har company ka EK object, naam tenantObjectName(ctx, "company") = "org:<orgId>",
// hamesha verified token (ya hamare apne billing record) se, kabhi tool input se nahi. Is mein do cheezein:
//   1. us company ka plan (limit aur background ki ijazat), Neon se copy. Neon source of truth hai; yahan copy is liye
//      ke har tool call par Neon tak na jana pare.
//   2. is mahine ki usage (tool calls). Durable Object ek waqt mein ek hi request chalata hai, is liye 20 calls ek saath
//      bhi aayein to har ek ginti mein ek ke baad ek aati hai: limit se aage koi nahi nikal sakta.
// Ek company ki usage kabhi doosri company ke object mein nahi jati: naam company se bana hai, aur object pehli call par
// apni company yaad rakhta hai (doosri hifazat, jaise UserState).
import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName } from "./tenant";

export type PlanState = {
  planId: "free" | "pro" | "team";
  name: string;
  monthlyCalls: number;
  background: boolean;
  status: "active" | "past_due" | "canceled";
  /** Aakhri lagaye gaye Stripe event ka waqt: purana setPlan naye plan ko na mitaye. */
  version: number;
};
export type Usage = { period: string; used: number };
export type ConsumeResult =
  | { ok: true; used: number; limit: number; plan: PlanState }
  | { ok: false; reason: "no_plan" }
  | { ok: false; reason: "limit"; used: number; limit: number; plan: PlanState }
  | { ok: false; reason: "wrong_company" };

export class CompanyMeter extends DurableObject<Env> {
  private async isCompany(orgId: string): Promise<boolean> {
    const key = tenantObjectName({ orgId, userId: "" }, "company");
    const saved = await this.ctx.storage.get<string>("org");
    if (saved === undefined) await this.ctx.storage.put("org", key);
    return saved === undefined || saved === key;
  }

  /** Neon se aaya plan. Purana version (pehle ka Stripe event) naye ko nahi badalta. */
  async setPlan(orgId: string, plan: PlanState): Promise<boolean> {
    if (!(await this.isCompany(orgId))) return false;
    const current = await this.ctx.storage.get<PlanState>("plan");
    if (current && current.version > plan.version) return false;
    await this.ctx.storage.put("plan", plan);
    return true;
  }

  async getPlan(orgId: string): Promise<PlanState | null> {
    if (!(await this.isCompany(orgId))) return null;
    return (await this.ctx.storage.get<PlanState>("plan")) ?? null;
  }

  async usage(orgId: string, period: string): Promise<Usage> {
    if (!(await this.isCompany(orgId))) return { period, used: 0 };
    const u = await this.ctx.storage.get<Usage>("usage");
    return u && u.period === period ? u : { period, used: 0 };
  }

  /**
   * Ek tool call ki qeemat (cost) ginti mein jodo, agar plan ki limit ke andar ho. Read aur write ek hi method mein,
   * beech mein koi aur request nahi (Durable Object ka input gate), is liye check aur jodna atomic hai.
   */
  async consume(orgId: string, period: string, cost: number): Promise<ConsumeResult> {
    if (!(await this.isCompany(orgId))) return { ok: false, reason: "wrong_company" };
    const plan = await this.ctx.storage.get<PlanState>("plan");
    if (!plan) return { ok: false, reason: "no_plan" };
    const u = await this.ctx.storage.get<Usage>("usage");
    const used = u && u.period === period ? u.used : 0; // naya mahina = ginti zero se
    if (used + cost > plan.monthlyCalls) return { ok: false, reason: "limit", used, limit: plan.monthlyCalls, plan };
    await this.ctx.storage.put("usage", { period, used: used + cost });
    return { ok: true, used: used + cost, limit: plan.monthlyCalls, plan };
  }
}

/** Company ka meter: naam sirf verified company se (org:<orgId>). */
export function meterFor(orgId: string) {
  return env.COMPANY_METER.get(env.COMPANY_METER.idFromName(tenantObjectName({ orgId, userId: "" }, "company")));
}
