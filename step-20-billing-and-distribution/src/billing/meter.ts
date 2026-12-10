import { env } from "cloudflare:workers";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { noteOutcome } from "../security/audit";
import { confirmationTokenSchema, requireConfirmation } from "../security/confirm";
import { companyUsageFor } from "../state/user-state-client";
import { tenantContextSchema, type TenantContext, type WithAuth } from "../tenant";
import { logToolFailure, toolError } from "../tool-errors";
import { CONFIRM_SHARE, FEATURE_NAMES, ruleFor, UNMETERED_TOOLS, type CompanyPlan, type Feature } from "./plans";
import { loadPlan } from "./store";

// The plan check on EVERY tool call (step 20, book lesson 17.9: "a plan check
// on every call"). The server decides, never the model or a widget.
//
// Installed in src/server.ts before any tool is registered, like the guard
// and the write limit, so a tool added later can't skip it. For each call:
//   1. the company's plan (the usage object's copy, or Neon);
//   2. a paid feature the tool needs (reports, imports) must be in the plan;
//   3. a call that uses CONFIRM_SHARE or more of the monthly units asks the
//      user first, with a form that states the cost (the two-call fallback
//      for clients without elicitation);
//   4. the units are taken from the company's CompanyUsage object, which can't
//      be raced past the limit; at the limit the call is refused with a clear,
//      recoverable message.
// get_my_plan and upgrade_plan are never counted or blocked.

/** Show upgrade links and plan names in refusals? "off" for a ChatGPT directory listing (DISTRIBUTION.md). */
export function upsellEnabled(): boolean {
  // A string, not the literal type wrangler infers from this config: a listing deploy sets "off".
  return (env.BILLING_UPSELL as string) !== "off";
}

function baseUrl(): string {
  return new URL(env.BETTER_AUTH_URL).origin;
}

/** The company's plan: the usage object's fresh copy, or Neon (then cached). */
export async function currentPlan(tenant: TenantContext): Promise<CompanyPlan> {
  const usage = companyUsageFor(env, tenant.orgId);
  const cached = await usage.cachedPlan();
  if (cached) return cached;
  const plan = await loadPlan(tenant);
  await usage.setPlan(plan);
  return plan;
}

function day(iso: string): string {
  return iso.slice(0, 10);
}

/** The refusal at the limit: what happened, when it resets, and (if allowed) how to upgrade. */
export function limitReached(plan: CompanyPlan, used: number, limit: number, units: number, resetsAt: string) {
  const upgrade = upsellEnabled()
    ? ` To keep going now, an admin can upgrade: call upgrade_plan, which opens Stripe Checkout in the browser, outside this chat (plans: ${baseUrl()}/billing/plans).`
    : "";
  return noteOutcome(
    toolError(
      `Monthly limit reached: your company's ${plan.name} plan includes ${limit} units a month, ${used} are used, and this call needs ${units}. ` +
        `Nothing was done. Usage resets on ${day(resetsAt)} (UTC).${upgrade} get_my_plan shows the usage. Tell the user, and don't retry this call.`,
    ),
    "refused",
    "plan_limit",
  );
}

function featureMissing(plan: CompanyPlan, feature: Feature) {
  const upgrade = upsellEnabled() ? ` The Pro and Team plans include it: an admin can call upgrade_plan (payment happens on Stripe's page, outside this chat).` : "";
  return noteOutcome(
    toolError(`Your company's ${plan.name} plan doesn't include ${FEATURE_NAMES[feature]}, so nothing was started.${upgrade} Don't retry this call.`),
    "refused",
    "plan_feature",
  );
}

type AnyHandler = (...args: unknown[]) => unknown;
type Config = { inputSchema?: unknown; annotations?: { readOnlyHint?: boolean } } & Record<string, unknown>;

export function meterTools(server: McpServer): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  // `any` because registerTool is overloaded and generic; the wrapper passes
  // every argument through and only wraps the handler (and, for a costly
  // tool, adds the optional confirmation_token argument).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).registerTool = (name: string, config: Config, handler: AnyHandler) => {
    if (UNMETERED_TOOLS.has(name)) return register(name, config, handler);
    const rule = ruleFor(name);
    let cfg = config;
    if (rule.units > 1 && config.inputSchema instanceof z.ZodObject && !("confirmation_token" in config.inputSchema.shape)) {
      cfg = { ...config, inputSchema: config.inputSchema.extend({ confirmation_token: confirmationTokenSchema }) };
    }

    const metered: AnyHandler = async (...args) => {
      // The handler's context is its last argument (after the input, if any).
      const ctx = args.at(-1) as WithAuth & ServerContext;
      const parsed = tenantContextSchema.safeParse(ctx?.http?.authInfo?.extra?.tenant);
      if (!parsed.success) return handler(...args);
      const tenant = parsed.data;
      const input = args.length > 1 ? ((args[0] ?? {}) as Record<string, unknown>) : {};

      let plan: CompanyPlan;
      try {
        plan = await currentPlan(tenant);
      } catch (error) {
        // Fail closed, as the write limit does: an unchecked call is an unpaid one.
        logToolFailure(`${name}:plan_check`, error, ctx);
        return noteOutcome(toolError("The plan check could not be done just now, so nothing was done. Try again in a moment."), "error", "plan_check_failed");
      }

      if (rule.feature && !plan.features.includes(rule.feature)) return featureMissing(plan, rule.feature);

      if (rule.units > 1 && rule.units >= plan.monthlyUnits * CONFIRM_SHARE) {
        const share = Math.round((rule.units / plan.monthlyUnits) * 1000) / 10;
        const confirmation = await requireConfirmation(ctx, {
          tool: name,
          args: input,
          phrase: "CONFIRM",
          costOnly: true,
          summary: `This uses ${rule.units} of your ${plan.name} plan's ${plan.monthlyUnits} monthly units (${share}%).`,
        });
        if (confirmation) return confirmation;
      }

      let decision;
      try {
        decision = await companyUsageFor(env, tenant.orgId).take(rule.units, plan.monthlyUnits);
      } catch (error) {
        logToolFailure(`${name}:usage`, error, ctx);
        return noteOutcome(toolError("Usage could not be counted just now, so nothing was done. Try again in a moment."), "error", "usage_unavailable");
      }
      if (!decision.allowed) return limitReached(plan, decision.used, decision.limit, rule.units, decision.resetsAt);
      return handler(...args);
    };
    return register(name, cfg, metered);
  };
}
