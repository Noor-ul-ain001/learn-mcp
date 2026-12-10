import { env } from "cloudflare:workers";
import {
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { tenantFrom, type WithAuth } from "../tenant";
import { toolError } from "../tool-errors";
import { noteOutcome } from "./audit";

// Confirmations for destructive tools (step 16), the stateless way.
//
// The server keeps nothing between the two calls. What it needs on the second
// call travels with the client, sealed with an HMAC key the client never sees
// (CONFIRM_STATE_KEY, a Wrangler secret), using MCP SDK v2's
// createRequestStateCodec. The codec signs, checks the expiry and compares in
// constant time; it binds only what WE give it. So, exactly:
//
//   bind(ctx)  = "<orgId>\0<userId>"   from the VERIFIED token and membership,
//                                      so another user, or the same user in
//                                      another company, is refused
//   payload    = { tool, args, phrase } the tool name, a SHA-256 of the
//                                      arguments (without confirmation_token),
//                                      and what the user must type
//   expiry     = 5 minutes             (ttlSeconds)
//
// The payload is signed, not encrypted: the client can read it, so it holds
// nothing secret (a hash of the arguments, not the arguments).
//
// Two ways to confirm, picked by what the client declared on THIS request:
//   1. Elicitation (form mode): the tool returns input_required with a form
//      saying exactly what will happen and asking the user to type the phrase,
//      plus the sealed requestState. The client retries with the answer and
//      the state; the SDK runs verify() before the tool sees anything, and a
//      missing, changed, expired or foreign state never reaches the tool.
//   2. No elicitation: two calls. The first returns a summary and a sealed
//      confirmation_token; the model must show the summary to the user and,
//      only if they agree, call again with the same arguments and the token.
//
// Never a password, token or payment detail in a form: the forms here only
// ask for the order number, email or word the tool names.

const TTL_SECONDS = 300;

interface Confirmation {
  v: 1;
  tool: string;
  /** base64url SHA-256 of the canonical JSON of the arguments. */
  args: string;
  /** What the user must type to confirm. */
  phrase: string;
}

let cached: { key: string; codec: RequestStateCodec<Confirmation> } | undefined;

/** The codec, built once per isolate from the secret. It holds no request data. */
export function confirmationCodec(): RequestStateCodec<Confirmation> {
  const key = env.CONFIRM_STATE_KEY;
  if (typeof key !== "string" || key.length < 32) {
    throw new Error("CONFIRM_STATE_KEY is missing or shorter than 32 characters. Set it with `wrangler secret put CONFIRM_STATE_KEY`.");
  }
  if (cached?.key !== key) {
    cached = {
      key,
      codec: createRequestStateCodec<Confirmation>({
        key,
        ttlSeconds: TTL_SECONDS,
        bind: (ctx) => {
          const tenant = tenantFrom(ctx as WithAuth);
          return `${tenant.orgId}\0${tenant.userId}`;
        },
      }),
    };
  }
  return cached.codec;
}

/** Sorts object keys so the same arguments always give the same hash. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** The arguments' fingerprint, leaving out the confirmation token itself. */
export async function argsDigest(args: Record<string, unknown>): Promise<string> {
  const { confirmation_token: _token, ...rest } = args;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical(rest)))));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Did the client declare form-mode elicitation on this request? */
export function supportsElicitation(ctx: ServerContext): boolean {
  const req = ctx.mcpReq as { envelope?: Record<string, unknown>; _meta?: Record<string, unknown> };
  const caps = (req.envelope?.["io.modelcontextprotocol/clientCapabilities"] ?? req._meta?.["io.modelcontextprotocol/clientCapabilities"]) as
    | { elicitation?: { form?: unknown; url?: unknown } }
    | undefined;
  const elicitation = caps?.elicitation;
  if (!elicitation || typeof elicitation !== "object") return false;
  // {} means form mode (the default); { url: {} } alone means URL mode only.
  return "form" in elicitation || !("url" in elicitation);
}

/** Step 20: did the client declare URL-mode elicitation on this request? */
export function supportsUrlElicitation(ctx: ServerContext): boolean {
  const req = ctx.mcpReq as { envelope?: Record<string, unknown>; _meta?: Record<string, unknown> };
  const caps = (req.envelope?.["io.modelcontextprotocol/clientCapabilities"] ?? req._meta?.["io.modelcontextprotocol/clientCapabilities"]) as
    | { elicitation?: { url?: unknown } }
    | undefined;
  return !!caps?.elicitation && typeof caps.elicitation === "object" && "url" in caps.elicitation;
}

/**
 * Step 20: a sealed marker that this user already opened a URL elicitation
 * for this exact call (the Stripe Checkout page). On the client's retry the
 * SDK has verified it (signature, expiry, company and user) before the tool
 * runs, so the tool can answer instead of opening a second checkout.
 */
export async function mintUrlState(ctx: ServerContext, tool: string, args: Record<string, unknown>): Promise<string> {
  return confirmationCodec().mint({ v: 1, tool, args: await argsDigest(args), phrase: "" }, ctx);
}

/** The verified state on a retry, if it is a URL marker for this tool and these arguments. */
export async function urlStateMatches(ctx: ServerContext, tool: string, args: Record<string, unknown>): Promise<boolean> {
  const state = ctx.mcpReq.requestState<Confirmation>();
  return !!state && typeof state === "object" && state.v === 1 && state.tool === tool && state.phrase === "" && state.args === (await argsDigest(args));
}

/** The schema every confirmation form uses: one short text field. */
export const confirmFormSchema = z.object({
  confirm_text: z.string().max(200).describe("Type the exact text shown above to confirm. Leave it empty or cancel to keep everything as it is."),
});

/** The optional argument every confirmed tool takes, for the two-call fallback. */
export const confirmationTokenSchema = z
  .string()
  .max(2000)
  .optional()
  .describe(
    "Only for the second call of a confirmation, when your client can't show a confirmation form: the confirmation_token the first call returned, after the user agreed. Never make one up.",
  );

export interface ConfirmSpec {
  tool: string;
  args: Record<string, unknown>;
  /** What the user must type, for example the email or the word CLEAR. */
  phrase: string;
  /** One or two sentences saying exactly what will happen. */
  summary: string;
  /** Step 20: a cost confirmation (it spends plan units) rather than an irreversible change. */
  costOnly?: boolean;
}

function refused(detail: string, message: string) {
  return noteOutcome(toolError(`Nothing was changed. ${message}`), "refused", detail);
}

/**
 * Returns null when the user has confirmed this exact call, so the tool goes
 * on. Otherwise returns what the tool must send back instead: the form, the
 * first-call summary, or a refusal.
 */
export async function requireConfirmation(ctx: ServerContext, spec: ConfirmSpec): Promise<unknown | null> {
  const codec = confirmationCodec();
  const digest = await argsDigest(spec.args);
  const matches = (state: Confirmation) => state.v === 1 && state.tool === spec.tool && state.args === digest;

  // The two-call fallback: a token sent back as an argument.
  const token = spec.args.confirmation_token;
  if (typeof token === "string" && token.length > 0) {
    let state: Confirmation;
    try {
      state = await codec.verify(token, ctx);
    } catch (error) {
      // The reason is one of malformed, mac, expired or bind: log it, never echo it.
      const reason = error instanceof Error ? error.message : "invalid";
      return refused(
        `confirmation_${reason}`.replace(/[^a-z_]/g, ""),
        "That confirmation_token is not valid: it has expired, was changed, or was issued to someone else. Call the tool again without confirmation_token to start a new confirmation.",
      );
    }
    if (!matches(state)) {
      return refused("confirmation_mismatch", "That confirmation_token was issued for a different action or different arguments. Call the tool again without it to confirm this action.");
    }
    return null;
  }

  if (supportsElicitation(ctx)) {
    // A retry: the SDK has already verified the sealed state (signature,
    // expiry, company and user) before this handler ran, or refused the call.
    const state = ctx.mcpReq.requestState<Confirmation>();
    if (state && typeof state === "object") {
      if (!matches(state)) return refused("confirmation_mismatch", "This confirmation was for a different action or different arguments. Ask again.");
      const answer = inputResponse(ctx.mcpReq.inputResponses, "confirm");
      if (answer.kind !== "elicit" || answer.action !== "accept") {
        return refused("confirmation_declined", "The user did not confirm, so the action was cancelled.");
      }
      const typed = confirmFormSchema.safeParse(answer.content);
      if (!typed.success || typed.data.confirm_text.trim() !== spec.phrase) {
        return refused("confirmation_text_mismatch", `The text typed did not match "${spec.phrase}", so the action was cancelled. Call the tool again if the user still wants it.`);
      }
      return null;
    }
    const requestState = await codec.mint({ v: 1, tool: spec.tool, args: digest, phrase: spec.phrase }, ctx);
    return noteOutcome(
      inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${spec.summary}${spec.costOnly ? "" : " This can't be undone."} To confirm, type: ${spec.phrase}`,
            requestedSchema: confirmFormSchema,
          }),
        },
        requestState,
      }),
      "confirmation_required",
      "elicitation",
    );
  }

  const confirmationToken = await codec.mint({ v: 1, tool: spec.tool, args: digest, phrase: spec.phrase }, ctx);
  return noteOutcome(
    {
      isError: true,
      content: [
        {
          type: "text",
          text:
            `Confirmation needed, nothing was changed yet. ${spec.summary}${spec.costOnly ? "" : " This can't be undone."}\n` +
            "Show this to the user and ask whether to go ahead. Only if they clearly say yes, call " +
            `${spec.tool} again with exactly the same arguments plus confirmation_token. It works for ${TTL_SECONDS / 60} minutes, only for this user and these arguments.`,
        },
      ],
      structuredContent: { confirmation_required: true, summary: spec.summary, confirmation_token: confirmationToken, expires_in_seconds: TTL_SECONDS },
    },
    "confirmation_required",
    "two_call",
  );
}
