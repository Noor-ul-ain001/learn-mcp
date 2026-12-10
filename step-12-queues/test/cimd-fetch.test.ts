import { afterEach, describe, expect, it, vi } from "vitest";
import { assertFetchableUrl, CimdFetchRefused, fetchClientMetadataResource } from "../src/cimd-fetch";

// The CIMD transport must refuse redirects but let 304 Not Modified through,
// because Better Auth revalidates a cached client document with If-None-Match.
// The network is replaced with a stub, so these tests never leave the machine.

const DOC_URL = "https://client.example.com/oauth/client.json";

function stubNetwork(status: number, headers: Record<string, string> = {}) {
  const body = status === 200 ? JSON.stringify({ client_id: DOC_URL }) : null;
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, { status, headers }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CIMD fetcher: redirects and revalidation", () => {
  it.each([301, 302, 303, 307, 308])("refuses a %i redirect instead of following it", async (status) => {
    stubNetwork(status, { location: "https://169.254.169.254/latest/meta-data" });
    await expect(fetchClientMetadataResource(DOC_URL)).rejects.toThrow(CimdFetchRefused);
    await expect(fetchClientMetadataResource(DOC_URL)).rejects.toThrow(`Redirect (${status}) refused`);
  });

  it("asks fetch not to follow redirects itself", async () => {
    const network = stubNetwork(200);
    await fetchClientMetadataResource(DOC_URL);
    expect(network.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual", method: "GET" });
  });

  it("passes 304 Not Modified back to the plugin, with the If-None-Match header sent", async () => {
    const network = stubNetwork(304, { etag: '"v1"' });
    const response = await fetchClientMetadataResource(DOC_URL, { headers: { "if-none-match": '"v1"' } });
    expect(response.status).toBe(304);
    const sentHeaders = new Headers(network.mock.calls[0]?.[1]?.headers);
    expect(sentHeaders.get("if-none-match")).toBe('"v1"');
  });

  it("passes a 200 document back unchanged", async () => {
    stubNetwork(200);
    const response = await fetchClientMetadataResource(DOC_URL);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ client_id: DOC_URL });
  });

  it("keeps the abort signal, so the plugin's timeout still works", async () => {
    const network = stubNetwork(200);
    const controller = new AbortController();
    await fetchClientMetadataResource(DOC_URL, { signal: controller.signal });
    expect(network.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });

  it("only uses GET and HEAD", async () => {
    const network = stubNetwork(200);
    await expect(fetchClientMetadataResource(DOC_URL, { method: "POST" })).rejects.toThrow("Only GET and HEAD");
    expect(network).not.toHaveBeenCalled();
  });
});

describe("CIMD fetcher: which URLs may be fetched", () => {
  it.each([
    ["http://client.example.com/client.json", "Only HTTPS"],
    ["https://user:pass@client.example.com/client.json", "credentials"],
    ["https://localhost/client.json", "special-use"],
    ["https://127.0.0.1/client.json", "special-use"],
    ["https://10.0.0.5/client.json", "special-use"],
    ["https://192.168.1.10/client.json", "special-use"],
    ["https://169.254.169.254/latest/meta-data", "special-use"],
    ["https://[::1]/client.json", "special-use"],
    ["https://[fd00::1]/client.json", "special-use"],
    ["https://intranet/client.json", "special-use"],
    ["https://printer.local/client.json", "special-use"],
  ])("refuses %s", (url, reason) => {
    expect(() => assertFetchableUrl(url)).toThrow(reason);
  });

  it.each(["https://chatgpt.com/oauth/client.json", "https://claude.ai/oauth/client.json", "https://[2606:4700::1111]/c.json"])(
    "allows %s",
    (url) => {
      expect(assertFetchableUrl(url).href).toBe(new URL(url).href);
    },
  );

  it("refuses a bad URL before touching the network", async () => {
    const network = stubNetwork(200);
    await expect(fetchClientMetadataResource("https://127.0.0.1/client.json")).rejects.toThrow(CimdFetchRefused);
    expect(network).not.toHaveBeenCalled();
  });
});
