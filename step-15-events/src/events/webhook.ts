import type { EventOccurrence } from "./contracts";

// Webhook delivery for the Events extension (step 15): checking a URL before
// we ever send to it, signing each delivery, and the verification handshake.
//
// We check every URL ourselves rather than trusting the platform to block
// internal addresses (the step's brief, and the extension's SSRF guidance):
//   - https only, port 443, no user name or password in the URL;
//   - the host is not a local name, and neither it nor any address it
//     resolves to is a private, loopback, link-local or other special-purpose
//     address (checked again at every delivery, not only at subscribe time);
//   - redirects are never followed: a 3xx counts as a failed delivery.
// Limit: a Worker's fetch() can't be told to connect to the exact IP we
// checked, so a host that changes its DNS answer between our check and the
// connection (DNS rebinding) is not fully stopped. Cloudflare's own egress
// doesn't reach private networks, which covers that gap in practice.

/** The I/O the webhook code needs, replaceable in tests (no real network there). */
export const webhookIo = {
  fetch: (request: Request): Promise<Response> => fetch(request),
  resolve: resolveWithDoh,
};

/** How long we wait for a receiver to answer. */
const TIMEOUT_MS = 5_000;

// ---------------------------------------------------------------------------
// Addresses that are never a valid webhook target.

const BLOCKED_IPV4: Array<[string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
  return parts.reduce((n, p) => n * 256 + Number(p), 0);
}

function blockedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true;
  return BLOCKED_IPV4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    const start = ipv4ToInt(base)!;
    return n >= start && n < start + size;
  });
}

function blockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "::" || lower === "::1") return true;
  // IPv4-mapped (::ffff:10.0.0.1) and NAT64 (64:ff9b::) addresses: check the IPv4 inside.
  const mapped = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return blockedIpv4(mapped[1]!);
  if (/^::ffff:/.test(lower) || /^64:ff9b:/.test(lower)) return true;
  const first = parseInt(lower.split(":")[0] || "0", 16);
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (first & 0xff00) === 0xff00 || // ff00::/8 multicast
    lower.startsWith("2001:db8:") || // documentation
    lower.startsWith("2001:0db8:")
  );
}

/** True when an address (IPv4 or IPv6) is a private or special-purpose one. */
export function isBlockedAddress(ip: string): boolean {
  return ip.includes(":") ? blockedIpv6(ip) : blockedIpv4(ip);
}

/** Looks a host's A and AAAA records up over DNS over HTTPS. */
async function resolveWithDoh(host: string): Promise<string[]> {
  const answers: string[] = [];
  for (const type of ["A", "AAAA"]) {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
    });
    if (!response.ok) throw new Error(`DNS lookup failed (${response.status})`);
    const body = (await response.json()) as { Answer?: Array<{ type: number; data: string }> };
    for (const answer of body.Answer ?? []) if (answer.type === 1 || answer.type === 28) answers.push(answer.data);
  }
  return answers;
}

/**
 * Checks a webhook URL. Returns the reason it is refused, or null when it may
 * be used. Run at subscribe time AND before every delivery.
 */
export async function checkWebhookUrl(raw: string): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "The webhook URL is not a valid URL.";
  }
  if (url.protocol !== "https:") return "The webhook URL must use https.";
  if (url.username || url.password) return "The webhook URL must not contain a user name or password.";
  if (url.port && url.port !== "443") return "The webhook URL must use the standard https port (443).";
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || /\.(localhost|local|internal|home\.arpa)$/.test(host) || !host.includes(".") && !host.includes(":")) {
    return "The webhook URL must be a public internet host, not a local name.";
  }
  const literal = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":");
  let addresses: string[];
  try {
    addresses = literal ? [host] : await webhookIo.resolve(host);
  } catch {
    return "The webhook host could not be looked up. Check the URL.";
  }
  if (addresses.length === 0) return "The webhook host has no address. Check the URL.";
  if (addresses.some(isBlockedAddress)) return "The webhook URL points to a private or reserved address, which is not allowed.";
  return null;
}

// ---------------------------------------------------------------------------
// Secrets and signatures (Standard Webhooks, as the extension specifies).

/** The secret's bytes, or null when it isn't a valid whsec_ secret of 24 to 64 bytes. */
export function secretBytes(secret: string): Uint8Array | null {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/** v1,<base64 HMAC-SHA256 over "<webhook-id>.<webhook-timestamp>.<body>">. */
export async function sign(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secretBytes(secret)!, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)));
  return `v1,${btoa(String.fromCharCode(...mac))}`;
}

/** Why a POST failed, as one of the extension's fixed categories (never the receiver's own text). */
export type DeliveryError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed" | "blocked_url";

async function post(subscriptionId: string, secret: string, url: string, webhookId: string, body: string): Promise<{ ok: true; response: Response } | { ok: false; error: DeliveryError }> {
  const timestamp = Math.floor(Date.now() / 1000);
  const request = new Request(url, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      "webhook-id": webhookId,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": await sign(secret, webhookId, timestamp, body),
      "x-mcp-subscription-id": subscriptionId,
    },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let response: Response;
  try {
    response = await webhookIo.fetch(request);
  } catch (error) {
    return { ok: false, error: (error as Error).name === "TimeoutError" ? "timeout" : "connection_refused" };
  }
  if (response.status >= 200 && response.status < 300) return { ok: true, response };
  // A redirect is not followed, and counts as a failure.
  return { ok: false, error: response.status >= 500 ? "http_5xx" : "http_4xx" };
}

/**
 * The verification handshake before the first delivery: we POST a random
 * challenge and the receiver must echo it in a 2xx body. Proves the URL's
 * owner asked for these events (nobody can point our webhooks at a stranger).
 */
export async function verifyEndpoint(subscriptionId: string, secret: string, url: string): Promise<DeliveryError | null> {
  const challenge = crypto.randomUUID();
  const sent = await post(subscriptionId, secret, url, `msg_verification_${crypto.randomUUID().replaceAll("-", "")}`, JSON.stringify({ type: "verification", challenge }));
  if (!sent.ok) return sent.error;
  const text = (await sent.response.text().catch(() => "")).slice(0, 2_000);
  let echoed = text.trim();
  try {
    const parsed = JSON.parse(text) as { challenge?: unknown };
    if (typeof parsed.challenge === "string") echoed = parsed.challenge;
  } catch {
    // A plain-text body is fine too.
  }
  return timingSafeEqual(echoed, challenge) ? null : "challenge_failed";
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Delivers one event to one subscription. `webhookId` stays the same on every retry of this delivery. */
export async function deliverEvent(
  subscription: { id: string; url: string; secret: string },
  webhookId: string,
  event: EventOccurrence,
): Promise<DeliveryError | null> {
  if (await checkWebhookUrl(subscription.url)) return "blocked_url";
  const body = JSON.stringify({ eventId: event.eventId, name: event.name, timestamp: event.timestamp, data: event.data, cursor: event.cursor });
  const sent = await post(subscription.id, subscription.secret, subscription.url, webhookId, body);
  return sent.ok ? null : sent.error;
}
