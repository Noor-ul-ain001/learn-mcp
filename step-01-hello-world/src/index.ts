import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Factory: har request par naya McpServer banta hai aur tools register hote hain.
// Server stateless hai, is liye kisi request ki cheez module scope mein nahi rakhi jati.
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  // Tool 1: greet — naam le kar friendly salam karta hai.
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greets a person by name with a warm welcome message from Noor's MCP server. Use when the user asks to say hello to someone.",
      inputSchema: z.object({
        name: z.string().min(1).max(100).describe("The name of the person to greet, e.g. 'Ali'"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const message = `👋 Hello, ${name}! Welcome to Noor's MCP server. 🌸`;
      return {
        content: [{ type: "text", text: message }],
        structuredContent: { message },
      };
    },
  );

  // Tool 2: get_time — kisi timezone ka abhi ka waqt batata hai.
  server.registerTool(
    "get_time",
    {
      title: "Get current time",
      description:
        "Returns the current date and time. Optionally pass an IANA timezone such as 'Asia/Karachi' or 'Europe/London'; defaults to UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe("IANA timezone name, e.g. 'Asia/Karachi'. Defaults to UTC."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      try {
        const time = new Date().toLocaleString("en-US", { timeZone: tz, dateStyle: "full", timeStyle: "long" });
        const message = `🕒 The current time in ${tz} is ${time}`;
        return {
          content: [{ type: "text", text: message }],
          structuredContent: { timezone: tz, time },
        };
      } catch {
        // Ghalat timezone par crash nahi, saaf error wapas karo taake model dobara try kar sake.
        return {
          isError: true,
          content: [{ type: "text", text: `"${tz}" is not a valid IANA timezone. Example: "Asia/Karachi".` }],
        };
      }
    },
  );

  return server;
}

// Handler sirf ek dafa banta hai (jab Worker start hota hai). Default route /mcp hai.
const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
