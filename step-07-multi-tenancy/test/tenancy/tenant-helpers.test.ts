import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { connectionStringFor, TenantDatabaseMissing } from "../../src/db";
import { settingsKey } from "../../src/settings";
import {
  tenantContextSchema,
  tenantEnvelope,
  tenantEnvelopeSchema,
  tenantFrom,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../../src/tenant";

// The helpers every later step builds on: names that start with the company,
// the envelope background work carries, and the router that picks a database.

const acme: TenantContext = {
  orgId: "org_acme",
  userId: "user_1",
  role: "admin",
  tier: "shared",
  database: null,
  requestId: "req-1",
};
const globex: TenantContext = { ...acme, orgId: "org_globex" };

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(acme, "settings")).toBe("org:org_acme:settings");
    expect(tenantKey(acme, "cache", "orders", "page-2")).toBe("org:org_acme:cache:orders:page-2");
    expect(settingsKey(acme)).toBe("org:org_acme:settings");
  });

  it("gives two companies different keys for the same name", () => {
    expect(tenantKey(acme, "settings")).not.toBe(tenantKey(globex, "settings"));
  });

  it("can't be made to point into another company by a part with a colon in it", () => {
    const forged = tenantKey(acme, "x:org:org_globex:settings");
    expect(forged.startsWith("org:org_acme:")).toBe(true);
    expect(forged).not.toContain("org:org_globex:");
    // An org ID with a colon is encoded too, so it can't fake a longer prefix.
    expect(tenantKey({ orgId: "a:b" }, "settings")).toBe("org:a%3Ab:settings");
  });

  it("refuses an empty part", () => {
    expect(() => tenantKey(acme, "")).toThrow();
  });
});

describe("tenantObjectName", () => {
  it("names per-user state by company and user, and company-wide state by company", () => {
    expect(tenantObjectName(acme)).toBe("org:org_acme:user:user_1");
    expect(tenantObjectName(acme, "company")).toBe("org:org_acme:company");
    // The same user in two companies gets two objects.
    expect(tenantObjectName(acme)).not.toBe(tenantObjectName(globex));
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, user and request, and no role", () => {
    const envelope = tenantEnvelope(acme);
    expect(envelope).toEqual({ orgId: "org_acme", userId: "user_1", requestId: "req-1" });
    expect(tenantEnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect("role" in envelope).toBe(false);
  });

  it("is refused when a field is missing", () => {
    expect(tenantEnvelopeSchema.safeParse({ orgId: "org_acme", userId: "user_1" }).success).toBe(false);
  });
});

describe("tenantFrom", () => {
  it("reads the context the /mcp guard attached", () => {
    expect(tenantFrom({ http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { tenant: acme } } } })).toEqual(acme);
  });

  it("throws when there is no verified tenant (a server bug, never a user error)", () => {
    expect(() => tenantFrom({})).toThrow(/No verified tenant/);
  });

  it("refuses a dedicated tenant without a database, or a shared one with one", () => {
    expect(tenantContextSchema.safeParse({ ...acme, tier: "dedicated", database: null }).success).toBe(false);
    expect(tenantContextSchema.safeParse({ ...acme, tier: "shared", database: "TENANT_DB_ENTERPRISE" }).success).toBe(false);
    expect(tenantContextSchema.safeParse({ ...acme, tier: "dedicated", database: "AUTH_DB" }).success).toBe(false);
  });
});

describe("the tenant router", () => {
  it("sends a shared-tier company to the shared database", () => {
    expect(connectionStringFor({ tier: "shared", database: null })).toBe(env.HYPERDRIVE.connectionString);
  });

  it("sends a dedicated company to its own database, which is not the shared one", () => {
    const own = connectionStringFor({ tier: "dedicated", database: "TENANT_DB_ENTERPRISE" });
    expect(own).toBe(env.TENANT_DB_ENTERPRISE.connectionString);
    expect(own).not.toBe(env.HYPERDRIVE.connectionString);
  });

  it("refuses, and never falls back to the shared database, when the binding is missing or not a tenant database", () => {
    expect(() => connectionStringFor({ tier: "dedicated", database: "TENANT_DB_MISSING" })).toThrow(TenantDatabaseMissing);
    expect(() => connectionStringFor({ tier: "dedicated", database: "HYPERDRIVE" })).toThrow(TenantDatabaseMissing);
    expect(() => connectionStringFor({ tier: "dedicated", database: "AUTH_DB" })).toThrow(TenantDatabaseMissing);
  });
});
