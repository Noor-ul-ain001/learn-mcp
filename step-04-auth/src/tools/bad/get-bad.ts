// ⚠️ DELIBERATELY BAD TOOL DESIGN — for comparison only (see TOOL-DESIGN.md).
//
// This is get_note done badly. It is NOT registered in src/server.ts, so it is
// never offered to Claude or ChatGPT. Do not copy it: every line below breaks
// one of the rules that src/tools/get-note.ts follows.

import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

export function registerBadGet(server: McpServer): void {
  server.registerTool(
    // Vague name: get what? Collides with every other "get" a host knows.
    "get",
    {
      // No title, no description, no annotations, no output schema.
      // Loose schema: any string, an unexplained name, no format, no limit.
      inputSchema: z.object({ q: z.string() }),
    },
    async ({ q }) => {
      // Trusts the input as a raw KV key, so "q" could be any key at all.
      const value = await env.NOTES.get(q);
      // Throws instead of returning a recoverable error the model can act on.
      if (value === null) throw new Error("not found");
      // Raw stored JSON as text: no summary, no structured content.
      return { content: [{ type: "text", text: value }] };
    },
  );
}
