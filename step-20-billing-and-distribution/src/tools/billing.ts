import { env } from "cloudflare:workers";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { inputRequired, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { currentPlan, upsellEnabled } from "../billing/meter";
import { planIdSchema, priceLabel } from "../billing/plans";
import { checkoutDetails, listPlans, recordCheckoutSession } from "../billing/store";
import { billingConfigured, BillingNotConfigured, createCheckoutSession, priceForLookupKey, StripeError } from "../billing/stripe";
import { noteOutcome } from "../security/audit";
import { mintUrlState, supportsUrlElicitation, urlStateMatches } from "../security/confirm";
import { companyUsageFor } from "../state/user-state-client";
import { tenantFrom } from "../tenant";
import { adminOnly, logToolFailure, toolError } from "../tool-errors";
import { myPlanSchema, WIDGET_URIS, type MyPlan } from "../widgets/contracts";

// Step 20: what the company is on, and how an admin moves up.
//
// get_my_plan   read-only; never counted or blocked, so a company at its
//               limit can still see why. Its widget shows plan and usage
//               and has NO checkout in it (book lesson 20.15).
// upgrade_plan  admins only. Creates a Stripe Checkout session on the
//               server for the caller's company, records it, and sends the
//               user to Stripe's own page: a URL-mode elicitation where the
//               client supports it, otherwise a plain link. Card details
//               never pass through the chat, and the plan changes only when
//               Stripe's signed webhook says the payment succeeded.

const baseUrl = () => new URL(env.BETTER_AUTH_URL).origin;

const upgradeOutput = z.object({
  status: z.enum(["checkout_link", "checkout_opened"]).describe("checkout_link: give the user checkout_url; checkout_opened: the user already visited Stripe Checkout."),
  plan: z.enum(["pro", "team"]),
  checkout_url: z.string().url().optional().describe("Stripe's own Checkout page. Show it as a link; never ask for card details in the chat."),
});

export function registerBillingTools(server: McpServer): void {
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "My plan and usage",
      description:
        "Show the signed-in user's company plan (Free, Pro or Team), what it includes, and how many of this month's units are used and left, with the reset date. " +
        "Use it when the user asks about their plan, usage, limits or billing, or after a tool says a monthly limit was reached. It shows a usage meter and a table of the plans. It never counts against the limit.",
      inputSchema: z.object({}),
      outputSchema: myPlanSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.myPlan } },
    },
    async (_args, ctx) => {
      const tenant = tenantFrom(ctx);
      try {
        const [plan, usage, all] = await Promise.all([currentPlan(tenant), companyUsageFor(env, tenant.orgId).usage(), listPlans(ctx)]);
        const offer = upsellEnabled();
        const output: MyPlan = {
          plan: { plan_id: plan.planId, name: plan.name, price: priceLabel(plan.priceUsdCents), monthly_units: plan.monthlyUnits, features: plan.features, status: plan.status },
          usage: {
            period: usage.period,
            used: usage.used,
            limit: plan.monthlyUnits,
            remaining: Math.max(0, plan.monthlyUnits - usage.used),
            resets_at: usage.resetsAt,
          },
          plans: offer ? all.map((p) => ({ plan_id: p.planId, name: p.name, price: priceLabel(p.priceUsdCents), monthly_units: p.monthlyUnits, features: p.features })) : [],
          upgrade_hint: !offer
            ? null
            : tenant.role === "admin"
              ? 'To upgrade, ask: "Upgrade us to Pro" (or Team). Payment happens on Stripe\'s page, outside the chat.'
              : "Only an admin of your company can upgrade the plan.",
        };
        const text =
          `Plan: ${plan.name} (${priceLabel(plan.priceUsdCents)}${plan.status !== "active" ? `, ${plan.status}` : ""}). ` +
          `Used ${usage.used} of ${plan.monthlyUnits} units this month; ${output.usage.remaining} left; resets ${usage.resetsAt.slice(0, 10)} (UTC). ` +
          `Includes: ${plan.features.length ? plan.features.join(", ") : "the core tools only"}.` +
          (output.upgrade_hint ? ` ${output.upgrade_hint}` : "");
        return { content: [{ type: "text", text }], structuredContent: output };
      } catch (error) {
        logToolFailure("get_my_plan", error, ctx);
        return toolError("Your plan could not be read just now. Try get_my_plan again in a moment.");
      }
    },
  );

  // A ChatGPT directory listing may not sell or link to a subscription
  // (OpenAI's plugin guidelines), so with BILLING_UPSELL=off the tool doesn't exist.
  if (!upsellEnabled()) return;

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the plan",
      description:
        "Start an upgrade of the signed-in user's company to the Pro or Team plan. Admins only. Only call it when the user clearly asks to upgrade. " +
        "It opens Stripe Checkout, Stripe's own payment page, in the browser: never ask for card details in the chat. " +
        "The plan changes only after Stripe confirms the payment; then call get_my_plan to check.",
      inputSchema: z.object({ plan: planIdSchema.exclude(["free"]).describe("The plan to move to: pro or team.") }),
      outputSchema: upgradeOutput,
      // It records a Checkout session (a write) and calls Stripe (open world).
      // It changes no plan by itself, so it is not destructive.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      const tenant = tenantFrom(ctx);
      if (tenant.role !== "admin") return noteOutcome(adminOnly("upgrade the company's plan"), "refused", "not_admin");
      // The retry after the user visited the Checkout page.
      if (await urlStateMatches(ctx, "upgrade_plan", args)) {
        return {
          content: [
            {
              type: "text",
              text: "Stripe Checkout was opened. If the payment went through, the plan changes as soon as Stripe confirms it (usually a few seconds). Call get_my_plan to check. If the user closed the page, nothing was charged and nothing changed.",
            },
          ],
          structuredContent: { status: "checkout_opened" as const, plan: args.plan },
        };
      }
      if (!billingConfigured()) {
        return toolError("Upgrades aren't set up on this server yet (no Stripe test keys). Nothing changed. Tell the user to contact Stockroom support.");
      }
      try {
        const { lookupKey, customerId, current } = await checkoutDetails(ctx, args.plan);
        if (current.planId === args.plan && current.status === "active") {
          return toolError(`Your company is already on the ${current.name} plan. Nothing changed. Call get_my_plan to see usage.`);
        }
        const priceId = lookupKey ? await priceForLookupKey(lookupKey) : null;
        if (!priceId) return toolError("This plan has no Stripe price yet (run scripts/stripe-setup.ts). Nothing changed.");
        const session = await createCheckoutSession({
          priceId,
          reference: tenant.orgId,
          customerId,
          successUrl: `${baseUrl()}/billing/done?result=success`,
          cancelUrl: `${baseUrl()}/billing/done?result=cancel`,
        });
        // Recorded against THIS company before the user can pay: the
        // webhook finds the company from this record, and only from it.
        await recordCheckoutSession(ctx, session.id, args.plan);

        const message = `Open Stripe Checkout to move your company to the ${args.plan === "pro" ? "Pro" : "Team"} plan. Payment happens on Stripe's page (test mode), not in this chat.`;
        if (supportsUrlElicitation(ctx)) {
          return noteOutcome(
            inputRequired({
              inputRequests: { checkout: inputRequired.elicitUrl({ message, url: session.url }) },
              requestState: await mintUrlState(ctx, "upgrade_plan", args),
            }),
            "confirmation_required",
            "checkout_url",
          );
        }
        return {
          content: [
            {
              type: "text",
              text:
                `${message}\nCheckout link (opens Stripe in the browser; give it to the user as a link, never ask for card details here): ${session.url}\n` +
                "The plan changes only after Stripe confirms payment. Then call get_my_plan.",
            },
          ],
          structuredContent: { status: "checkout_link" as const, checkout_url: session.url, plan: args.plan },
        };
      } catch (error) {
        logToolFailure("upgrade_plan", error, ctx);
        if (error instanceof BillingNotConfigured) return toolError("Upgrades aren't set up on this server yet. Nothing changed.");
        if (error instanceof StripeError) return toolError("Stripe could not create the checkout page just now. Nothing changed. Try upgrade_plan again in a moment.");
        return toolError("The upgrade could not be started just now. Nothing changed. Try again in a moment.");
      }
    },
  );
}
