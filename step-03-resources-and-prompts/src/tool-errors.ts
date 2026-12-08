/**
 * Tool errors are returned as results with isError: true, never thrown.
 *
 * A thrown error reaches the model as an opaque failure it can't act on. A
 * returned error is text the model reads, so every message says what went
 * wrong and what to do next (which tool to call, or what to change).
 */
export function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Logs an unexpected failure (for example, Workers KV being unreachable or a
 * stored note that can't be read) for the Workers logs. Only the tool name and
 * the error message are logged, never the note's contents.
 */
export function logToolFailure(tool: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ event: "tool_failure", tool, message }));
}
