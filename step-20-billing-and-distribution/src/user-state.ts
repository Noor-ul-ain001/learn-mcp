// Step 11: UserState Durable Object. Har signed-in user (har company mein alag) ka EK object, naam
// tenantObjectName(ctx) = "org:<orgId>:user:<userId>", hamesha verified token se, kabhi tool input se nahi.
// Is mein do chhoti cheezein jo foran consistent honi chahiyein aur business database mein nahi jaatin:
//   1. draft order, jo user kai messages mein banata hai (submit_draft par hi Neon mein order banta hai)
//   2. rate limit: har user ki write calls, ek minute mein 20 tak
// /mcp handler stateless rehta hai (createMcpHandler); state sirf yahan, Worker ki memory mein kabhi nahi.
// Yeh purane McpAgent pattern (har MCP session ka ek Durable Object) se alag hai: object session ka nahi, user ka hai.
import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const MAX_DRAFT_LINES = 20;
export const RATE_LIMIT = 20; // write calls
export const RATE_WINDOW_MS = 60_000; // per minute
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // untouched draft 24 ghante baad saaf
const SUBMIT_LOCK_MS = 60_000;

export type DraftLine = { product: string; quantity: number };
export type Draft = { customer: string | null; orderDate: string | null; items: DraftLine[]; updatedAt: number };
export type Owner = Pick<TenantContext, "orgId" | "userId">;
/** Step 15: ek webhook subscription (events/subscribe). Secret client ka diya hua (whsec_...), sirf signing ke liye. */
export type WebhookSubscription = {
  id: string;
  name: string;
  argumentsJson: string; // JSON (RPC ke paar "unknown" type nahi jata)
  url: string;
  secret: string;
  expiresAt: number | null;
};
export const MAX_SUBSCRIPTIONS = 10;
export type RateResult = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number };

const EMPTY: Omit<Draft, "updatedAt"> = { customer: null, orderDate: null, items: [] };

/** RPC ke paar Error ki class nahi pohanchti, is liye object saaf result lautata hai: ok, ya model ke liye ek message. */
export type Outcome<T> = ({ ok: true } & T) | { ok: false; error: string };

export class UserState extends DurableObject<Env> {
  /**
   * Har call owner bhejti hai, aur object pehli dafa use yaad rakhta hai. Naam pehle hi company+user se bana hai,
   * yeh doosri hifazat hai: agar kabhi ghalat naam ban jaye to bhi object doosre user ka data nahi deta,
   * balke khaali/mana wala jawab (throw nahi, taake RPC ke paar saaf result jaye).
   */
  private async isOwner(owner: Owner): Promise<boolean> {
    const key = tenantObjectName(owner);
    const saved = await this.ctx.storage.get<string>("owner");
    if (saved === undefined) await this.ctx.storage.put("owner", key);
    return saved === undefined || saved === key;
  }

  async getDraft(owner: Owner): Promise<Draft | null> {
    if (!(await this.isOwner(owner))) return null;
    return (await this.ctx.storage.get<Draft>("draft")) ?? null;
  }

  /** Lines jodo ya badlo (wahi product dobara = quantity badal jati hai, 0 = line hatao), customer/date set karo. */
  async updateDraft(owner: Owner, change: { customer?: string; orderDate?: string; items?: DraftLine[] }, now = Date.now()): Promise<Outcome<{ draft: Draft }>> {
    if (!(await this.isOwner(owner))) return { ok: false, error: "This draft belongs to someone else." };
    const current = (await this.ctx.storage.get<Draft>("draft")) ?? { ...EMPTY, updatedAt: now };
    const items = [...current.items];
    for (const line of change.items ?? []) {
      const i = items.findIndex((x) => x.product.toLowerCase() === line.product.toLowerCase());
      if (line.quantity === 0) {
        if (i >= 0) items.splice(i, 1);
      } else if (i >= 0) items[i] = line;
      else items.push(line);
    }
    if (items.length > MAX_DRAFT_LINES) return { ok: false, error: `A draft can have at most ${MAX_DRAFT_LINES} products. Remove some (quantity 0) first.` };
    const draft: Draft = {
      customer: change.customer ?? current.customer,
      orderDate: change.orderDate ?? current.orderDate,
      items,
      updatedAt: now,
    };
    await this.ctx.storage.put("draft", draft);
    // Har tabdeeli par alarm aage: 24 ghante koi kaam na ho to alarm() draft saaf karta hai.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  async clearDraft(owner: Owner): Promise<boolean> {
    if (!(await this.isOwner(owner))) return false;
    const had = (await this.ctx.storage.get("draft")) !== undefined;
    await this.ctx.storage.delete(["draft", "submitting"]);
    await this.ctx.storage.deleteAlarm();
    return had;
  }

  /**
   * submit_draft ka pehla qadam: draft lo aur "submitting" lock lagao, taake do ek saath aane wali submits
   * ek hi draft se do orders na banayein. Lock 60 second baad khud khatam (agar Worker beech mein ruk jaye).
   */
  async beginSubmit(owner: Owner, now = Date.now()): Promise<Outcome<{ draft: Draft; token: string }>> {
    if (!(await this.isOwner(owner))) return { ok: false, error: "This draft belongs to someone else." };
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (!draft || draft.items.length === 0) return { ok: false, error: "Your draft is empty. Add products with add_to_draft first." };
    if (!draft.customer) return { ok: false, error: "The draft has no customer yet. Set one with add_to_draft (customer)." };
    const lock = await this.ctx.storage.get<{ token: string; at: number }>("submitting");
    if (lock && now - lock.at < SUBMIT_LOCK_MS) return { ok: false, error: "This draft is already being submitted. Wait a moment, then check with view_draft." };
    const token = crypto.randomUUID();
    await this.ctx.storage.put("submitting", { token, at: now });
    return { ok: true, draft, token };
  }

  /** Order Neon mein save ho gaya: ab hi draft saaf karo. */
  async finishSubmit(owner: Owner, token: string): Promise<void> {
    if (!(await this.isOwner(owner))) return;
    const lock = await this.ctx.storage.get<{ token: string }>("submitting");
    if (lock?.token !== token) return;
    await this.ctx.storage.delete(["draft", "submitting"]);
    await this.ctx.storage.deleteAlarm();
  }

  /** Order save nahi hua: draft waisa hi rehta hai, sirf lock hatao. */
  async abortSubmit(owner: Owner, token: string): Promise<void> {
    if (!(await this.isOwner(owner))) return;
    const lock = await this.ctx.storage.get<{ token: string }>("submitting");
    if (lock?.token === token) await this.ctx.storage.delete("submitting");
  }

  /**
   * Step 16: confirmation (sealed requestState ya confirmation_token) sirf EK dafa chale. HMAC sirf yeh batata hai
   * ke token hamara bana hua hai; dobara bhejna (replay) rokne ke liye istemal shuda nonce yahan yaad rehte hain,
   * apni expiry tak. true = pehli dafa (chalao), false = pehle istemal ho chuka.
   */
  async claimConfirmation(owner: Owner, nonce: string, expiresAt: number, now = Date.now()): Promise<boolean> {
    if (!(await this.isOwner(owner))) return false;
    const used = (await this.ctx.storage.get<Record<string, number>>("usedConfirmations")) ?? {};
    for (const [n, exp] of Object.entries(used)) if (exp < now) delete used[n];
    if (nonce in used) return false;
    used[nonce] = expiresAt;
    await this.ctx.storage.put("usedConfirmations", used);
    return true;
  }

  /**
   * Sliding window: pichhle 60 second ki write calls ke waqt. Ek user ki saari calls isi ek object par aati hain,
   * aur object ek waqt mein ek hi request chalata hai, is liye do calls purana count nahi parh saktin.
   */
  async hitRateLimit(owner: Owner, now = Date.now()): Promise<RateResult> {
    if (!(await this.isOwner(owner))) return { ok: false, retryAfterSeconds: 60 };
    const recent = ((await this.ctx.storage.get<number[]>("writes")) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length >= RATE_LIMIT) {
      await this.ctx.storage.put("writes", recent);
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((recent[0]! + RATE_WINDOW_MS - now) / 1000)) };
    }
    recent.push(now);
    await this.ctx.storage.put("writes", recent);
    return { ok: true, remaining: RATE_LIMIT - recent.length };
  }

  // ───────────── Step 15: event subscriptions (user object) aur company registry (company object) ─────────────

  /** User ke webhook subscriptions (key = name + arguments + url). Mude hue (expired) yahin saaf ho jaate hain. */
  async listSubscriptions(owner: Owner, now = Date.now()): Promise<WebhookSubscription[]> {
    if (!(await this.isOwner(owner))) return [];
    const subs = (await this.ctx.storage.get<Record<string, WebhookSubscription>>("subscriptions")) ?? {};
    const live = Object.fromEntries(Object.entries(subs).filter(([, s]) => s.expiresAt === null || s.expiresAt > now));
    if (Object.keys(live).length !== Object.keys(subs).length) await this.ctx.storage.put("subscriptions", live);
    return Object.values(live);
  }

  /** Subscribe ya refresh (wahi key = wahi subscription: secret aur TTL naye). Hadd: ek user ke MAX_SUBSCRIPTIONS. */
  async putSubscription(owner: Owner, sub: WebhookSubscription): Promise<Outcome<{ count: number }>> {
    if (!(await this.isOwner(owner))) return { ok: false, error: "This subscription store belongs to someone else." };
    const subs = (await this.ctx.storage.get<Record<string, WebhookSubscription>>("subscriptions")) ?? {};
    if (!(sub.id in subs) && Object.keys(subs).length >= MAX_SUBSCRIPTIONS) return { ok: false, error: `At most ${MAX_SUBSCRIPTIONS} webhook subscriptions per user.` };
    subs[sub.id] = sub;
    await this.ctx.storage.put("subscriptions", subs);
    return { ok: true, count: Object.keys(subs).length };
  }

  async removeSubscription(owner: Owner, id: string): Promise<{ removed: boolean; remaining: number }> {
    if (!(await this.isOwner(owner))) return { removed: false, remaining: 0 };
    const subs = (await this.ctx.storage.get<Record<string, WebhookSubscription>>("subscriptions")) ?? {};
    const removed = id in subs;
    delete subs[id];
    await this.ctx.storage.put("subscriptions", subs);
    return { removed, remaining: Object.keys(subs).length };
  }

  /** Company object: "is company ke kin users ke paas webhook subscriptions hain". Object sirf apni company ka. */
  private async isCompany(orgId: string): Promise<boolean> {
    const key = tenantObjectName({ orgId, userId: "" }, "company");
    const saved = await this.ctx.storage.get<string>("owner");
    if (saved === undefined) await this.ctx.storage.put("owner", key);
    return saved === undefined || saved === key;
  }

  async setSubscriber(orgId: string, userId: string, present: boolean): Promise<void> {
    if (!(await this.isCompany(orgId))) return;
    const users = new Set((await this.ctx.storage.get<string[]>("subscribers")) ?? []);
    if (present) users.add(userId);
    else users.delete(userId);
    await this.ctx.storage.put("subscribers", [...users]);
  }

  async listSubscribers(orgId: string): Promise<string[]> {
    if (!(await this.isCompany(orgId))) return [];
    return (await this.ctx.storage.get<string[]>("subscribers")) ?? [];
  }

  /**
   * sales.threshold_reached ka "pehle bhej chuke?": har mahine aur har threshold par sirf ek dafa true.
   * Object ek waqt mein ek request chalata hai, is liye do orders ek saath aayein to bhi sirf ek ko true milta hai.
   */
  async claimThreshold(orgId: string, month: string, threshold: number): Promise<boolean> {
    if (!(await this.isCompany(orgId))) return false;
    const key = `${month}:${threshold}`;
    const sent = (await this.ctx.storage.get<string>("lastThreshold")) ?? null;
    if (sent === key) return false;
    await this.ctx.storage.put("lastThreshold", key);
    return true;
  }

  /**
   * Alarm: 24 ghante se untouched draft saaf. Koi request na aaye to object memory se nikal jata hai (evict),
   * lekin storage aur alarm qaim rehte hain; alarm ke waqt Cloudflare object ko dobara jaga kar yeh chalata hai.
   */
  async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (!draft) return;
    const due = draft.updatedAt + DRAFT_TTL_MS;
    if (Date.now() >= due) await this.ctx.storage.delete(["draft", "submitting"]);
    else await this.ctx.storage.setAlarm(due); // beech mein draft badla tha: naya waqt
  }
}

/** Company ka object (company-wide state: subscribers ki list, threshold). Naam sirf verified company se. */
export function companyStateFor(orgId: string): DurableObjectStub<UserState> {
  return env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName({ orgId, userId: "" }, "company")));
}

/** Signed-in user ka object. Naam sirf verified company aur user se; tool input ka is mein koi hissa nahi. */
export function userStateFor(ctx: Owner): DurableObjectStub<UserState> {
  return env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(ctx)));
}
