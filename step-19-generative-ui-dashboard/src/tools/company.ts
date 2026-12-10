import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { readSettings, settingsSchema, updateSettings } from "../settings";
import { roleSchema, tenantFrom, tierSchema } from "../tenant";
import { adminOnly, logToolFailure, toolError } from "../tool-errors";

// The company tools: which companies the user belongs to, and the current
// company's settings. None of them takes a company: the current company is
// the one in the verified token, and there is no tool to change it. To work
// in another company the user connects again and picks it (lesson 18.10).

// ---------------------------------------------------------------------------
// list_my_companies

const MAX_COMPANIES = 50;

const companySchema = z.object({
  name: z.string(),
  role: roleSchema.describe("The user's role in that company."),
  tier: tierSchema.describe("shared: the shared database; dedicated: the company's own database."),
  current: z.boolean().describe("True for the company this connection is working in."),
});
const companiesOutput = z.object({
  companies: z.array(companySchema).describe("Every company the user belongs to, the one they joined first first."),
  howToSwitch: z.string(),
});

const HOW_TO_SWITCH =
  "This connection works in one company only. To work in another, disconnect this connector (or remove and add it again) " +
  "and connect again; the sign-in page asks which company to use.";

export function registerListMyCompanies(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the signed-in user belongs to, with their role in each, and which one this connection is working in. " +
        "No tool switches company: to work in another company the user must reconnect and choose it on the sign-in page.",
      inputSchema: z.object({}),
      outputSchema: companiesOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (_args, ctx) => {
      const tenant = tenantFrom(ctx);
      let rows: Array<{ id: string; name: string; role: string; tier: string | null }>;
      try {
        // Only the user's own memberships: the user comes from the token.
        const result = await env.AUTH_DB.prepare(
          `SELECT o."id", o."name", m."role", t."tier"
             FROM "member" m
             JOIN "organization" o ON o."id" = m."organizationId"
             LEFT JOIN "tenant" t ON t."org_id" = o."id"
            WHERE m."userId" = ?
            ORDER BY m."createdAt"
            LIMIT ?`,
        )
          .bind(tenant.userId, MAX_COMPANIES)
          .all<{ id: string; name: string; role: string; tier: string | null }>();
        rows = result.results;
      } catch (error) {
        logToolFailure("list_my_companies", error, ctx);
        return toolError("Your companies could not be read just now. Try list_my_companies again in a moment.");
      }
      // Company IDs stay out of the reply: no tool takes one, so the model
      // has no use for them.
      const companies = rows.map((row) => ({
        name: row.name,
        role: /\b(admin|owner)\b/.test(row.role) ? ("admin" as const) : ("member" as const),
        tier: row.tier === "dedicated" ? ("dedicated" as const) : ("shared" as const),
        current: row.id === tenant.orgId,
      }));
      const lines = companies.map((c) => `- ${c.name}: ${c.role}${c.current ? " (this connection)" : ""}`);
      return {
        content: [{ type: "text", text: `You belong to ${companies.length} company(ies):\n${lines.join("\n")}\n${HOW_TO_SWITCH}` }],
        structuredContent: { companies, howToSwitch: HOW_TO_SWITCH },
      };
    },
  );
}

// ---------------------------------------------------------------------------
// get_company_settings

const settingsOutput = z.object({ settings: settingsSchema });

function settingsText(heading: string, s: z.infer<typeof settingsSchema>): string {
  return `${heading}\n- currency: ${s.currency}\n- fiscal year starts in month ${s.fiscalYearStartMonth}\n- large-order threshold: ${s.salesThreshold} ${s.currency}\n- monthly sales target (sales.threshold_reached event): ${s.monthlySalesTarget} ${s.currency}`;
}

export function registerGetCompanySettings(server: McpServer): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Show the current company's settings: its currency, the month its financial year starts, the order total at which an order counts as large, and the monthly sales target that sends the sales.threshold_reached event. " +
        "Use the currency when reporting amounts from the other sales tools.",
      inputSchema: z.object({}),
      outputSchema: settingsOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (_args, ctx) => {
      try {
        const { settings } = await readSettings(ctx);
        return { content: [{ type: "text", text: settingsText("Your company's settings:", settings) }], structuredContent: { settings } };
      } catch (error) {
        logToolFailure("get_company_settings", error, ctx);
        return toolError("The company's settings could not be read just now. Try get_company_settings again in a moment.");
      }
    },
  );
}

// ---------------------------------------------------------------------------
// update_company_settings

const updateInput = z
  .strictObject({
    currency: settingsSchema.shape.currency.optional(),
    fiscalYearStartMonth: settingsSchema.shape.fiscalYearStartMonth.optional(),
    salesThreshold: settingsSchema.shape.salesThreshold.max(1_000_000_000).optional(),
    monthlySalesTarget: z.number().min(0).max(100_000_000_000).optional().describe(settingsSchema.shape.monthlySalesTarget.description ?? ""),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "Give at least one setting to change." });

export function registerUpdateCompanySettings(server: McpServer): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change one or more of the current company's settings: currency (ISO code such as PKR or USD), fiscalYearStartMonth (1 to 12), salesThreshold or monthlySalesTarget. " +
        "Settings you leave out stay as they are. Admins only: for a member this returns a permission error, so don't retry it. " +
        "Only call it when the user has asked for the change.",
      inputSchema: updateInput,
      outputSchema: settingsOutput,
      // Overwrites values, but the same call twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (change, ctx) => {
      // The role was read from the membership table for this very request.
      if (tenantFrom(ctx).role !== "admin") return adminOnly("change its settings");
      try {
        const settings = await updateSettings(ctx, change);
        return { content: [{ type: "text", text: settingsText("Saved. Your company's settings are now:", settings) }], structuredContent: { settings } };
      } catch (error) {
        logToolFailure("update_company_settings", error, ctx);
        return toolError("The settings were not saved: the database could not be reached. Nothing changed. Try again in a moment.");
      }
    },
  );
}
