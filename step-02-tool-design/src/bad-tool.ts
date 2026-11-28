// ❌ JAAN BOOJH KAR BURA DESIGN (sirf muqable ke liye).
// Yeh tool server mein register NAHI hota. Achha version src/index.ts mein `create_note` hai.
// Dekho TOOL-DESIGN.md: is mein kya ghalat hai aur kyun.
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

export function registerBadNoteTool(server: McpServer) {
  server.registerTool(
    "do_it", // vague naam: model ko pata nahi chalta yeh kya karta hai
    {
      // koi description nahi: model ko nahi pata kab use kare
      inputSchema: z.object({
        data: z.any(), // loose schema: kuch bhi aa sakta hai, koi had nahi
      }),
      // koi annotations nahi: host ko nahi pata yeh data likhta hai ya sirf parhta hai
    },
    async ({ data }) => {
      // koi validation nahi; ghalat input par crash ya kachra save ho sakta hai
      await env.NOTES.put(`note:${Date.now()}`, JSON.stringify(data));
      return { content: [{ type: "text", text: "ok" }] }; // bekaar jawab: na id, na summary
    },
  );
}
