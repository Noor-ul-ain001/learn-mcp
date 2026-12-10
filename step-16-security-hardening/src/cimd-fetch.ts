// The network transport Better Auth's CIMD plugin uses to fetch a client's
// Client ID Metadata Document (for example https://chatgpt.com/oauth/client.json)
// and any jwks_uri that document names.
//
// Better Auth ships a Node.js transport that resolves DNS once and pins the
// connection to the checked address. Workers have no DNS or socket API for
// that, so this file is our Workers version. What it can and cannot do:
//
// - It CAN refuse anything that is not HTTPS, carries credentials, or names a
//   loopback, private or special-use host by name or IP literal.
// - It CAN refuse every redirect (301, 302, 303, 307, 308), so a public URL
//   cannot bounce the fetch somewhere else. A 304 Not Modified is not a
//   redirect: the plugin sends If-None-Match to revalidate a cached document,
//   so 304 must pass through.
// - It CANNOT pin the DNS answer, so a hostname that resolves to a private
//   address is not caught here (DNS rebinding). The limit is softer on Workers
//   than on a server: a Worker's fetch leaves from Cloudflare's network, not
//   from a private network of ours, so there is no internal service behind it
//   to reach. We record the gap rather than pretend it is closed.

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Thrown when a URL or response breaks the transport's rules. */
export class CimdFetchRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CimdFetchRefused";
  }
}

// IPv4 ranges from RFC 6890 that must never be fetched: "this network",
// private, carrier-grade NAT, loopback, link-local, IETF protocol assignments,
// documentation ranges, benchmarking, multicast and reserved.
function isSpecialUseIPv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return false;
  }
  const [a, b, c] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

// IPv6 literals arrive in brackets ("[::1]"). We refuse every IPv6 literal
// that is not plainly global unicast (2000::/3), which covers loopback,
// unspecified, IPv4-mapped, unique-local, link-local and multicast addresses.
function isSpecialUseIPv6(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!bare.includes(":")) return false;
  const first = bare.split(":")[0] ?? "";
  const firstGroup = first === "" ? 0 : parseInt(first, 16);
  const isGlobalUnicast = firstGroup >= 0x2000 && firstGroup <= 0x3fff;
  const isDocumentation = bare.startsWith("2001:db8:") || bare.startsWith("2001:0db8:");
  return !isGlobalUnicast || isDocumentation;
}

function isSpecialUseHostname(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name.endsWith(".local") ||
    name.endsWith(".internal") ||
    name.endsWith(".home.arpa") ||
    name.endsWith(".test") ||
    name.endsWith(".invalid") ||
    name.endsWith(".example") ||
    !name.includes(".")
  );
}

/** Throws CimdFetchRefused when the URL must not be fetched. */
export function assertFetchableUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new CimdFetchRefused("Not a valid URL.");
  }
  if (url.protocol !== "https:") throw new CimdFetchRefused("Only HTTPS URLs are fetched.");
  if (url.username || url.password) throw new CimdFetchRefused("URLs with credentials are refused.");
  const host = url.hostname;
  // An IPv6 literal has no dots, so only the IPv6 rule applies to it; the
  // hostname rule would wrongly call it a single-label name.
  const isIPv6Literal = host.startsWith("[");
  const refused = isIPv6Literal
    ? isSpecialUseIPv6(host)
    : isSpecialUseIPv4(host) || isSpecialUseHostname(host);
  if (refused) {
    throw new CimdFetchRefused(`Host ${host} is loopback, private or special-use.`);
  }
  return url;
}

/**
 * Same signature as fetch(). Better Auth passes the method, headers (such as
 * If-None-Match) and an abort signal for its five-second timeout; we keep all
 * three and add redirect: "manual" so a redirect comes back to us unfollowed.
 */
export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const target = input instanceof Request ? input.url : input.toString();
  const url = assertFetchableUrl(target);

  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    throw new CimdFetchRefused("Only GET and HEAD are used to fetch client metadata.");
  }

  const response = await fetch(url, {
    method,
    headers: init?.headers ?? (input instanceof Request ? input.headers : undefined),
    signal: init?.signal ?? null,
    redirect: "manual",
  });

  if (REDIRECT_STATUSES.has(response.status)) {
    // Drain the body so the connection is released, then refuse.
    await response.body?.cancel();
    throw new CimdFetchRefused(`Redirect (${response.status}) refused: the document must be served at its own URL.`);
  }
  // Everything else, including 304 Not Modified, goes back to the plugin,
  // which checks the status, media type, size and the document itself.
  return response;
}
