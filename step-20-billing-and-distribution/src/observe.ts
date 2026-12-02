// Step 17: observability. Har tool call ki ek structured JSON log line, aur database, queue aur Workflow calls
// ke gird "spans" (naam + waqt + nateeja). Workers Logs (wrangler.jsonc: observability) har console.log ko JSON
// ke taur par index karta hai, is liye dashboard mein `event = "tool_call"` ya `span = "db.transaction"` se dhoond
// sakte hain. Cloudflare ke automatic traces fetch, D1, KV, Queues aur Durable Objects ko khud dikhate hain; yeh
// spans unke upar hamare apne naam dete hain.
//
// Kabhi log nahi hota: tool ke arguments, emails, customer ke naam, tokens ya connection strings. Sirf IDs,
// tool ka naam, waqt aur nateeja.

export type ToolOutcome = "ok" | "error" | "refused" | "confirmation_requested";

export type ToolCallLog = {
  event: "tool_call";
  tool: string;
  orgId: string;
  userId: string;
  requestId: string;
  durationMs: number;
  outcome: ToolOutcome;
  /** Sirf error ki qism (jaise "tool_error", "jsonrpc_-32602"), kabhi message nahi (us mein data ho sakta hai). */
  errorType?: string;
};

/** Ek tool call ki ek log line. */
export function logToolCall(entry: Omit<ToolCallLog, "event">): void {
  const line: ToolCallLog = { event: "tool_call", ...entry, durationMs: Math.round(entry.durationMs) };
  if (line.outcome === "error") console.error(JSON.stringify(line));
  else console.log(JSON.stringify(line));
}

/** SDK ke jawab se error ki qism, bina message ke. */
export async function errorTypeOf(res: Response): Promise<string | undefined> {
  if (!res.ok) return `http_${res.status}`;
  try {
    const j = (await res.clone().json()) as { error?: { code?: number }; result?: { isError?: boolean } };
    if (j.error) return `jsonrpc_${j.error.code ?? "unknown"}`;
    if (j.result?.isError) return "tool_error";
  } catch {
    // SSE ya khali jawab: koi qism nahi
  }
  return undefined;
}

type SpanAttrs = Record<string, string | number | boolean | undefined>;

/**
 * Ek kaam ke gird span: shuru, khatam, waqt, nateeja. Error dobara phenka jata hai (span sirf dekhta hai).
 * Attributes mein sirf IDs aur ginti, kabhi data.
 */
export async function span<T>(name: string, attrs: SpanAttrs, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    const result = await fn();
    console.log(JSON.stringify({ span: name, ...attrs, durationMs: Math.round(performance.now() - start), ok: true }));
    return result;
  } catch (err) {
    console.error(JSON.stringify({ span: name, ...attrs, durationMs: Math.round(performance.now() - start), ok: false, errorType: (err as Error)?.name ?? "Error" }));
    throw err;
  }
}
