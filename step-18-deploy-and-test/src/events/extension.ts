import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { newSubscriptionId } from "../state/user-state";
import { userState } from "../state/user-state-client";
import { tenantFrom, type WithAuth } from "../tenant";
import { EVENT_DESCRIPTIONS, EVENT_NAMES, EVENTS_EXTENSION, PAYLOAD_SCHEMAS, type EventName } from "./contracts";
import { decodeCursor, encodeCursor, latestSeq, MAX_EVENTS_PER_READ, readEvents, setSubscriber } from "./outbox";
import { checkWebhookUrl, secretBytes, verifyEndpoint } from "./webhook";

// The MCP Events extension (io.modelcontextprotocol/events, Beta), step 15.
//
// Of its three delivery modes this server offers two:
//   poll     events/poll reads the company's outbox from a cursor. No state
//            on the server, so it works for every client that declares the
//            extension, and nothing is ever missed: the outbox keeps it all.
//   webhook  events/subscribe stores a subscription in the user's UserState
//            object; the queue consumer POSTs each new event, signed with the
//            client's secret (src/events/consumer.ts, src/events/webhook.ts).
// push (events/stream, a long-lived SSE stream) is not offered: this server
// is stateless, and a Worker request can't hold a stream open for hours.
// Clients that support neither use the list_recent_events tool.
//
// Every method acts for the signed-in user, in their company only. Event
// names take no arguments: both events are company-wide.

type Ctx = WithAuth;

const INVALID_PARAMS = -32602;
const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const CALLBACK_ENDPOINT_ERROR = -32027;

/** How soon a poller should come back when there was nothing more. */
const NEXT_POLL_MS = 5_000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const noArguments = z.record(z.string(), z.unknown()).optional();
const nameParam = z.string().max(100);

function eventName(name: string): EventName {
  if (!(EVENT_NAMES as readonly string[]).includes(name)) throw new ProtocolError(NOT_FOUND, `No event named "${name}". Call events/list for the events this server emits.`, { kind: "event" });
  return name as EventName;
}

function checkArguments(args: Record<string, unknown> | undefined): void {
  if (args && Object.keys(args).length > 0) throw new ProtocolError(INVALID_PARAMS, "These events take no arguments; send {}.");
}

/** The JSON Schema of an event's payload, from its Zod schema. */
function payloadSchema(name: EventName): Record<string, unknown> {
  const { $schema: _drop, ...schema } = z.toJSONSchema(PAYLOAD_SCHEMAS[name]) as Record<string, unknown>;
  return schema;
}

export function registerEvents(mcp: McpServer): void {
  const server = mcp.server;
  server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  server.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).optional() }, async () => ({
    resultType: "complete",
    events: EVENT_NAMES.map((name) => ({
      name,
      title: EVENT_DESCRIPTIONS[name].title,
      description: EVENT_DESCRIPTIONS[name].description,
      delivery: ["poll", "webhook"],
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      payloadSchema: payloadSchema(name),
    })),
  }));

  server.setRequestHandler(
    "events/poll",
    {
      params: z.object({
        name: nameParam,
        arguments: noArguments,
        cursor: z.string().max(40).nullable().optional(),
        maxAgeMs: z.number().int().min(0).optional(),
        maxEvents: z.number().int().min(1).optional(),
      }),
    },
    async (params, ctx) => {
      const name = eventName(params.name);
      checkArguments(params.arguments);
      const caller = tenantFrom(ctx as Ctx);
      // No cursor: start from now (the extension's rule), returning the cursor to keep.
      if (params.cursor == null) {
        return { resultType: "complete", events: [], cursor: encodeCursor(await latestSeq(caller)), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
      }
      const afterSeq = decodeCursor(params.cursor);
      if (afterSeq === null) throw new ProtocolError(INVALID_PARAMS, "Invalid cursor. Poll with cursor null to start again from now.");
      const read = await readEvents(caller, { afterSeq, name, limit: Math.min(params.maxEvents ?? MAX_EVENTS_PER_READ, MAX_EVENTS_PER_READ), maxAgeMs: params.maxAgeMs });
      return {
        resultType: "complete",
        events: read.events,
        cursor: encodeCursor(read.lastSeq),
        truncated: read.truncated,
        hasMore: read.hasMore,
        nextPollMs: read.hasMore ? 0 : NEXT_POLL_MS,
      };
    },
  );

  server.setRequestHandler(
    "events/subscribe",
    {
      params: z.object({
        name: nameParam,
        arguments: noArguments,
        delivery: z.object({ url: z.string().max(2_000), secret: z.string().max(200), mode: z.literal("webhook").optional() }),
        cursor: z.string().max(40).nullable().optional(),
        maxAgeMs: z.number().int().min(0).optional(),
        ttlMs: z.number().int().min(60_000).optional(),
      }),
    },
    async (params, ctx) => {
      const name = eventName(params.name);
      checkArguments(params.arguments);
      const refused = await checkWebhookUrl(params.delivery.url);
      if (refused) throw new ProtocolError(INVALID_PARAMS, refused);
      if (!secretBytes(params.delivery.secret)) throw new ProtocolError(INVALID_PARAMS, "delivery.secret must be whsec_ followed by 24 to 64 random bytes in base64.");

      const caller = tenantFrom(ctx as Ctx);
      const state = userState(ctx as Ctx);
      const existing = (await state.activeSubscriptions()).find((s) => s.name === name && s.url === params.delivery.url);
      // A new endpoint must prove it wants these events before the first one is sent.
      const id = existing?.id ?? newSubscriptionId();
      if (!existing) {
        const failed = await verifyEndpoint(id, params.delivery.secret, params.delivery.url);
        if (failed) throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, "The webhook endpoint did not pass the verification handshake: it must answer the challenge with a 2xx response that echoes it.", { reason: failed });
      }
      const saved = await state.upsertSubscription({ id, name, url: params.delivery.url, secret: params.delivery.secret, ttlMs: Math.min(params.ttlMs ?? DEFAULT_TTL_MS, MAX_TTL_MS) });
      if (!saved.ok) throw new ProtocolError(RESOURCE_EXHAUSTED, saved.error, { limit: "subscriptions" });
      await setSubscriber(caller, caller.userId, true);
      return {
        resultType: "complete",
        id: saved.subscription.id,
        refreshBefore: new Date(saved.subscription.expiresAt).toISOString(),
        // New events only: delivery starts from now (replay is what events/poll is for).
        cursor: encodeCursor(await latestSeq(caller)),
        truncated: false,
      };
    },
  );

  server.setRequestHandler(
    "events/unsubscribe",
    { params: z.object({ name: nameParam, arguments: noArguments, delivery: z.object({ url: z.string().max(2_000) }) }) },
    async (params, ctx) => {
      const name = eventName(params.name);
      checkArguments(params.arguments);
      const caller = tenantFrom(ctx as Ctx);
      const { removed, remaining } = await userState(ctx as Ctx).removeSubscription(name, params.delivery.url);
      if (!removed) throw new ProtocolError(NOT_FOUND, "You have no such subscription.", { kind: "subscription" });
      if (remaining === 0) await setSubscriber(caller, caller.userId, false);
      return { resultType: "complete" };
    },
  );
}
