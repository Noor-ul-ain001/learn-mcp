import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { testIp } from "./auth-flow";

// Checks for the fixes from the security review: CORS only on the public
// OAuth endpoints and /mcp, and a sign-in rate limit keyed on Cloudflare's
// own client IP header.

const BASE = "http://localhost:8787";

describe("CORS", () => {
  it("answers a browser preflight on the token endpoint", async () => {
    const response = await exports.default.fetch(
      new Request(`${BASE}/api/auth/oauth2/token`, {
        method: "OPTIONS",
        headers: { origin: "https://app.example.com", "access-control-request-method": "POST" },
      }),
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")).toContain("POST");
  });

  it("lets a browser client read WWW-Authenticate on the /mcp 401", async () => {
    const response = await exports.default.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { origin: "https://app.example.com", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("gives cookie endpoints no CORS headers", async () => {
    const response = await exports.default.fetch(
      new Request(`${BASE}/api/auth/get-session`, { headers: { origin: "https://evil.example.com" } }),
    );
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("rate limit", () => {
  it("blocks a fourth sign-in attempt from the same IP within ten seconds", async () => {
    const ip = testIp();
    const attempt = () =>
      exports.default.fetch(
        new Request(`${BASE}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": ip, origin: BASE },
          body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-123" }),
        }),
      );
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await attempt()).status);
    expect(statuses.slice(0, 3)).not.toContain(429);
    expect(statuses[3]).toBe(429);
  });

  it("does not let a spoofed X-Forwarded-For dodge the limit", async () => {
    const ip = testIp();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const response = await exports.default.fetch(
        new Request(`${BASE}/api/auth/sign-in/email`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": ip,
            "x-forwarded-for": `203.0.113.${i}`,
            origin: BASE,
          },
          body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-123" }),
        }),
      );
      statuses.push(response.status);
    }
    expect(statuses[3]).toBe(429);
  });
});
