import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const inputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "Optional IANA time zone name, for example \"Asia/Karachi\" or \"America/New_York\". Leave it out for UTC.",
    ),
});

const outputSchema = z.object({
  timezone: z.string().describe("The IANA time zone the time is shown in."),
  localTime: z.string().describe("The current date and time in that zone, written for people."),
  utcIso: z.string().describe("The same moment in UTC, as an ISO 8601 timestamp."),
});

/** Returns true if the runtime knows this IANA time zone name. */
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, in UTC or in a given IANA time zone. " +
        "Use this when the user asks what time or date it is, anywhere in the world. " +
        "Convert a city to its IANA zone first (Lahore is Asia/Karachi).",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const timeZone = timezone ?? "UTC";

      // A recoverable error the model can read and fix, rather than a thrown one.
      if (!isValidTimeZone(timeZone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${timeZone}" is not a valid IANA time zone. Use a name like "Asia/Karachi" or "Europe/London", or leave timezone out for UTC.`,
            },
          ],
        };
      }

      // Read the clock inside the handler, so every call gets its own moment.
      const now = new Date();
      const localTime = new Intl.DateTimeFormat("en-US", {
        timeZone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);

      const output = { timezone: timeZone, localTime, utcIso: now.toISOString() };
      return {
        content: [{ type: "text", text: `It is ${localTime} (${timeZone}).` }],
        structuredContent: output,
      };
    },
  );
}
