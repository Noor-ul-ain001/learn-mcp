import * as workers from "cloudflare:workers";

// Custom spans (step 17), on top of the spans Cloudflare records by itself
// when traces are on in wrangler.jsonc (the request, fetch, D1, KV, queues,
// Workflows, Durable Objects).
//
// We add a span around each piece of OUR work that a slow or failing request
// could be stuck in: the tool call, the Postgres transaction, a queue send, a
// Workflow call, a Workers AI embedding. Each span carries attributes that let
// you filter one company's traces without reading anyone's data: the tool,
// the company id, the tier, whether it wrote. Never arguments, rows, tokens
// or secrets.
//
// `tracing` is read through a namespace import so that a runtime without it
// (the Vitest pool, an older workerd) simply runs the work with no span.

type Attributes = Record<string, string | number | boolean | undefined>;

const tracer = (workers as { tracing?: Tracing }).tracing;

/** Runs `work` inside a span named `name`, ending it however `work` ends. */
export async function inSpan<T>(name: string, attributes: Attributes, work: () => Promise<T>): Promise<T> {
  if (!tracer || typeof tracer.startActiveSpan !== "function") return work();
  return tracer.startActiveSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      const result = await work();
      span.setStatus({ code: "ok" });
      return result;
    } catch (error) {
      // The error's class only: its message can hold row values.
      const errorName = error instanceof Error ? error.name : "Error";
      span.setStatus({ code: "error", message: errorName });
      span.recordException({ name: errorName });
      throw error;
    } finally {
      span.end();
    }
  });
}

/** Marks the current span as having ended in a tool error (isError: true). */
export function markActiveSpan(attributes: Attributes): void {
  tracer?.getActiveSpan?.()?.setAttributes(attributes);
}
