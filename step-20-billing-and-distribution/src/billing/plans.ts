import { z } from "zod";

// Plans and what each tool call costs (step 20, book lesson 17.9).
//
// The plans themselves (units, price, features) live in Neon's billing_plan
// table (db/migrations/0018), so a price change is data, not a deploy. What a
// tool costs is code, here, because it is part of how the server works.
//
// A "unit" is the server's measure of work. Almost every call is 1 unit. Work
// that costs Stockroom real money (a Workflow that reads a year of orders, a
// queue import of hundreds of rows) costs more, and needs a paid plan.

export const PLAN_IDS = ["free", "pro", "team"] as const;
export const planIdSchema = z.enum(PLAN_IDS);
export type PlanId = z.infer<typeof planIdSchema>;

export const FEATURES = ["reports", "imports"] as const;
export const featureSchema = z.enum(FEATURES);
export type Feature = z.infer<typeof featureSchema>;

export const FEATURE_NAMES: Record<Feature, string> = {
  reports: "year-end sales reports",
  imports: "bulk order imports",
};

/** A company's plan as the server uses it: the catalogue row plus the company's status. */
export const companyPlanSchema = z.object({
  planId: planIdSchema,
  name: z.string(),
  monthlyUnits: z.number().int().positive(),
  priceUsdCents: z.number().int().nonnegative(),
  features: z.array(featureSchema),
  /** active, past_due (still served while Stripe retries), or canceled (served as free). */
  status: z.enum(["active", "past_due", "canceled"]),
  /** True when the company has no billing row and runs on the server's default plan. */
  isDefault: z.boolean(),
});
export type CompanyPlan = z.infer<typeof companyPlanSchema>;

interface ToolRule {
  /** Units one call uses. */
  units: number;
  /** A feature the company's plan must include. */
  feature?: Feature;
}

/**
 * The tools that cost more than 1 unit, or need a paid feature. Every other
 * tool costs 1. Keep this short: each entry is a promise to the customer
 * about what a call costs.
 */
const RULES: Record<string, ToolRule> = {
  // A Workflow that reads every order of one or more years (steps 13, 14).
  start_sales_report: { units: 150, feature: "reports" },
  generate_sales_report: { units: 150, feature: "reports" },
  // A queue job of up to 500 rows (step 12).
  bulk_import_orders: { units: 25, feature: "imports" },
};

/**
 * Tools that are never counted or blocked: the company must always be able
 * to see its plan and upgrade it, even at its limit.
 */
export const UNMETERED_TOOLS: ReadonlySet<string> = new Set(["get_my_plan", "upgrade_plan"]);

export function ruleFor(tool: string): ToolRule {
  return RULES[tool] ?? { units: 1 };
}

/**
 * When one call uses at least this share of the plan's monthly units, the
 * user confirms first (a form-mode elicitation, or the two-call fallback).
 */
export const CONFIRM_SHARE = 0.05;

/** The month that usage is counted in, in UTC: "2026-12". */
export function usagePeriod(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** When the period containing `now` ends: the first moment of next month, UTC. */
export function periodResetsAt(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

/** "$19.00 a month", or "free". */
export function priceLabel(cents: number): string {
  return cents === 0 ? "free" : `$${(cents / 100).toFixed(2)} a month`;
}
