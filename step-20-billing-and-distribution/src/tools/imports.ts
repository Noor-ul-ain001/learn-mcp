import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { IMPORT_COLUMNS, importStatusSchema, MAX_IMPORT_CHARS, MAX_IMPORT_ROWS, ROWS_PER_MESSAGE, type ImportMessage, type RawRow } from "../imports/contracts";
import { parseCsv } from "../imports/csv";
import { createImport, importStatus, refuseImport } from "../imports/store";
import { tenantEnvelope, tenantFrom } from "../tenant";
import { adminOnly, logToolFailure, toolError } from "../tool-errors";
import { inSpan } from "../observability/trace";

// Bulk order import (step 12). The tool only checks the file, records the
// import and queues its rows; the queue consumer (src/imports/consumer.ts)
// does the work in the background, so the chat keeps answering. The CSV
// travels inside the tool call, through the model's context, so it is
// limited to MAX_IMPORT_CHARS (see NOTES.md: file uploads).

const startedSchema = z.object({
  import_id: z.string(),
  total_rows: z.number().int(),
  batches: z.number().int(),
  status: z.literal("queued"),
});

/** Checks the header and turns the CSV into rows for the queue, or explains what to fix. */
export function readImportCsv(csv: string): { rows: RawRow[] } | { error: string } {
  const { rows, error } = parseCsv(csv);
  if (error) return { error: `The CSV can't be read: ${error}` };
  const [header, ...data] = rows;
  if (!header) return { error: "The CSV is empty." };
  const names = header.fields.map((f) => f.trim().toLowerCase());
  const missing = IMPORT_COLUMNS.filter((c) => !names.includes(c));
  const extra = names.filter((n) => !(IMPORT_COLUMNS as readonly string[]).includes(n));
  if (missing.length || extra.length || names.length !== IMPORT_COLUMNS.length) {
    return {
      error:
        `The first line must be the header ${IMPORT_COLUMNS.join(",")} (in any order), and nothing else.` +
        (missing.length ? ` Missing: ${missing.join(", ")}.` : "") +
        (extra.length ? ` Not allowed: ${extra.join(", ")}.` : "") +
        " Fix the header and try again.",
    };
  }
  if (data.length === 0) return { error: "The CSV has a header but no rows to import." };
  if (data.length > MAX_IMPORT_ROWS) return { error: `The CSV has ${data.length} rows; at most ${MAX_IMPORT_ROWS} can be imported at once. Split the file and import each part.` };
  const at = (fields: string[], column: string) => fields[names.indexOf(column)] ?? "";
  return {
    rows: data.map((r) => ({
      line: r.line,
      order_date: at(r.fields, "order_date").slice(0, 200),
      customer: at(r.fields, "customer").slice(0, 400),
      product: at(r.fields, "product").slice(0, 400),
      quantity: at(r.fields, "quantity").slice(0, 50),
    })),
  };
}

export function registerImportTools(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV",
      description:
        `Import many past orders from CSV text in the background. The first line must be the header ${IMPORT_COLUMNS.join(",")}; each row after it becomes one order ` +
        "with one product line, priced at the product's current list price. order_date is YYYY-MM-DD; customer and product must be existing names in the company. " +
        `At most ${MAX_IMPORT_ROWS} rows and ${MAX_IMPORT_CHARS.toLocaleString("en")} characters. Returns an import_id at once; the rows are imported in the background, and rows that ` +
        "can't be imported are reported with their line number and the reason. Check progress with get_import_status. Admins only. Only call it when the user asks to import a file; " +
        "calling it twice imports the rows twice.",
      inputSchema: z.object({
        csv: z.string().min(1).max(MAX_IMPORT_CHARS).describe("The CSV file's text, header first."),
        label: z.string().trim().min(1).max(120).optional().describe('A short name for the import, for example the file name "orders-2025.csv".'),
      }),
      outputSchema: startedSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv, label }, ctx) => {
      const caller = tenantFrom(ctx);
      if (caller.role !== "admin") return adminOnly("import orders");
      const read = readImportCsv(csv);
      if ("error" in read) return toolError(read.error);

      let importId: string | null = null;
      try {
        importId = await createImport(caller, read.rows.length, label ?? null);
        const messages: Array<{ body: ImportMessage }> = [];
        for (let i = 0; i < read.rows.length; i += ROWS_PER_MESSAGE) {
          messages.push({
            body: { kind: "order-import-batch", tenant: tenantEnvelope(caller), importId, batch: messages.length + 1, rows: read.rows.slice(i, i + ROWS_PER_MESSAGE) },
          });
        }
        // At most 40 messages (2,000 rows / 50), under sendBatch's 100.
        await inSpan("queue.send order-imports", { "stockroom.org": caller.orgId, "queue.messages": messages.length }, () => env.ORDER_IMPORTS.sendBatch(messages));
        return {
          content: [
            {
              type: "text",
              text:
                `Import ${importId} started: ${read.rows.length} row(s) in ${messages.length} batch(es), running in the background. ` +
                "Tell the user it has started; check it with get_import_status (it usually takes seconds to a minute).",
            },
          ],
          structuredContent: { import_id: importId, total_rows: read.rows.length, batches: messages.length, status: "queued" as const },
        };
      } catch (error) {
        logToolFailure("bulk_import_orders", error, ctx);
        if (importId) await refuseImport(caller, importId, "The rows could not be queued, so nothing was imported. Start the import again.").catch(() => {});
        return toolError("The import could not be started just now, and nothing was imported. Try bulk_import_orders again in a moment.");
      }
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "Show how an order import started with bulk_import_orders is going: rows imported, rows failed (with their CSV line number and why, the first 20), rows still waiting, " +
        "and whether it has finished. Leave out import_id for the user's most recent import. Shows only imports the signed-in user started.",
      inputSchema: z.object({ import_id: z.uuid().optional().describe("The import_id bulk_import_orders returned.") }),
      outputSchema: importStatusSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ import_id }, ctx) => {
      try {
        const status = await importStatus(tenantFrom(ctx), import_id ?? null);
        if (!status) return toolError(import_id ? `No import ${import_id} started by you was found. Check the id, or leave it out for your latest import.` : "You haven't started any import yet.");
        const state =
          status.status === "refused"
            ? `stopped: ${status.refused_reason}`
            : status.finished
              ? "finished"
              : `running, ${status.rows_waiting} row(s) still waiting; check again in a few seconds`;
        const failures = status.failures.map((f) => `- ${f.reason}`).join("\n");
        const text =
          `Import ${status.import_id}${status.label ? ` (${status.label})` : ""}: ${state}. ${status.rows_done} of ${status.total_rows} row(s) imported, ${status.rows_failed} failed.` +
          (failures ? `\nFailed rows:\n${failures}` : "") +
          (status.more_failures ? `\n…and ${status.more_failures} more failed row(s).` : "");
        return { content: [{ type: "text", text }], structuredContent: status };
      } catch (error) {
        logToolFailure("get_import_status", error, ctx);
        return toolError("The import's status could not be read just now. Try get_import_status again in a moment.");
      }
    },
  );
}
