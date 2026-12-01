// Step 7 part 3: tenant module. Unit tests for the helpers, and negative tests through /mcp.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../src/auth";
import { envelopeOf, recheckEnvelope, resolveTenant, tenantKey, tenantObjectName, type TenantContext } from "../src/tenant";
import { deleteCompanyData, mcp, orgOf, seedOneSale, signUpAndConnect, tool } from "./helpers";

const ctx: TenantContext = { orgId: "orgA", userId: "userA", role: "member", tier: "shared", databaseBinding: null, requestId: "req-1" };

describe("step 07: tenant helpers", () => {
  it("tenantKey always starts with the company and encodes each part", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctx, "cache", "sales", "2026-11")).toBe("org:orgA:cache:sales:2026-11");
    // A part can't fake extra segments (":"), so it can't look like another key shape.
    expect(tenantKey(ctx, "a:b")).toBe("org:orgA:a%3Ab");
    expect(tenantKey({ orgId: "orgB" }, "settings")).not.toBe(tenantKey(ctx, "settings"));
  });

  it("tenantKey refuses a key with no part, or an empty part", () => {
    expect(() => tenantKey(ctx)).toThrow();
    expect(() => tenantKey(ctx, "")).toThrow();
  });

  it("tenantObjectName names per-user and per-company objects from the verified ids", () => {
    expect(tenantObjectName(ctx)).toBe("org:orgA:user:userA");
    expect(tenantObjectName(ctx, "company")).toBe("org:orgA");
    expect(tenantObjectName({ orgId: "orgB", userId: "userA" })).not.toBe(tenantObjectName(ctx));
  });

  it("envelopeOf carries only company, user and request", () => {
    expect(envelopeOf(ctx)).toEqual({ orgId: "orgA", userId: "userA", requestId: "req-1" });
  });
});

describe("step 07: resolveTenant and recheckEnvelope", () => {
  it("resolves company, user, role and tier (shared when the company has no tenant row)", async () => {
    const ali = await signUpAndConnect("Ali");
    const org = await orgOf(ali.userId);
    const r = await resolveTenant(env.AUTH_DB, { sub: ali.userId, [ORG_CLAIM]: org }, "req-x");
    expect(r).toEqual({ ok: true, ctx: { orgId: org, userId: ali.userId, role: "admin", tier: "shared", databaseBinding: null, requestId: "req-x" } });
  });

  it("reads the tier from the tenant table", async () => {
    const ali = await signUpAndConnect("Ali");
    const org = await orgOf(ali.userId);
    await env.AUTH_DB.prepare(`INSERT INTO tenant (orgId, tier, databaseBinding) VALUES (?, 'enterprise', 'TENANT_DB_TEST')`).bind(org).run();
    const r = await resolveTenant(env.AUTH_DB, { sub: ali.userId, [ORG_CLAIM]: org }, "req-x");
    expect(r.ok && r.ctx.tier).toBe("enterprise");
  });

  it("refuses a token with no company (401) and a company the user doesn't belong to (403)", async () => {
    const ali = await signUpAndConnect("Ali");
    const sara = await signUpAndConnect("Sara");
    const saraOrg = await orgOf(sara.userId);
    expect(await resolveTenant(env.AUTH_DB, { sub: ali.userId }, "r")).toMatchObject({ ok: false, status: 401 });
    expect(await resolveTenant(env.AUTH_DB, { sub: ali.userId, [ORG_CLAIM]: saraOrg }, "r")).toMatchObject({ ok: false, status: 403 });
  });

  it("recheckEnvelope stops background work after removal, and sees a demotion", async () => {
    const sara = await signUpAndConnect("Sara");
    const org = await orgOf(sara.userId);
    const envelope = { orgId: org, userId: sara.userId, requestId: "req-bg" };
    expect((await recheckEnvelope(env.AUTH_DB, envelope))?.role).toBe("admin");
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(sara.userId).run();
    expect((await recheckEnvelope(env.AUTH_DB, envelope))?.role).toBe("member");
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(sara.userId).run();
    expect(await recheckEnvelope(env.AUTH_DB, envelope)).toBeNull();
    // A malformed envelope is refused, not trusted.
    expect(await recheckEnvelope(env.AUTH_DB, { orgId: org })).toBeNull();
  });
});

describe("step 07: tenant context through /mcp (negative tests)", () => {
  it("a removed member's still-valid token is refused on the next call", async () => {
    const sara = await signUpAndConnect("Sara");
    expect((await mcp(sara.token, "tools/list")).res.status).toBe(200);
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(sara.userId).run();
    expect((await mcp(sara.token, "tools/list")).res.status).toBe(403);
  });

  it("a demoted admin loses the admin tool on the next call, with the same token", async () => {
    const sara = await signUpAndConnect("Sara");
    expect((await tool(sara.token, "list_company_members", {})).isError).toBeFalsy();
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(sara.userId).run();
    const res = await tool(sara.token, "list_company_members", {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("403");
  });

  it("a tool argument naming another company is ignored: the token decides", async () => {
    const ali = await signUpAndConnect("Ali");
    const sara = await signUpAndConnect("Sara");
    const aliOrg = await orgOf(ali.userId);
    const saraOrg = await orgOf(sara.userId);
    try {
      await seedOneSale(aliOrg);
      // Sara tries to read Ali's company by passing its id in every likely argument name.
      const sneaky = { question: "best_customers", org_id: aliOrg, orgId: aliOrg, company_id: aliOrg, user_id: ali.userId };
      const res = await tool(sara.token, "answer_business_question", sneaky);
      expect(res.structuredContent?.rows ?? []).toEqual([]);
      expect(JSON.stringify(res)).not.toContain("Test Customer");
    } finally {
      await deleteCompanyData(aliOrg);
      await deleteCompanyData(saraOrg);
    }
  });

  it("no tool accepts a company or user id as input", async () => {
    const ali = await signUpAndConnect("Ali");
    const { body } = await mcp(ali.token, "tools/list");
    for (const t of body.result.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[]) {
      for (const prop of Object.keys(t.inputSchema.properties ?? {})) {
        expect(prop, `${t.name}.${prop}`).not.toMatch(/^(org|organization|company|tenant|user|member)(_?id)?$/i);
      }
    }
  });
});
