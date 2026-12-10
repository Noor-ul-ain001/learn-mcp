import { z } from "zod";

// The shape both answer_business_question and compare_designs return: a small
// table the model can read, chart or quote. Values are already numbers where
// they are amounts or counts (the SQL casts them), and text for names and
// dates (YYYY-MM-DD, formatted in SQL so time zones can't shift a day).

export const cellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const rowSchema = z.record(z.string(), cellSchema);
export type Row = z.infer<typeof rowSchema>;

/** At most this many rows go into the text summary; all rows stay in structuredContent. */
const TEXT_ROWS = 15;

/** A compact text version of a table for clients that read only text. */
export function tableText(heading: string, columns: string[], rows: Row[]): string {
  if (rows.length === 0) return `${heading}\nNo rows.`;
  const lines = rows.slice(0, TEXT_ROWS).map((row) => columns.map((c) => formatCell(row[c])).join(" | "));
  const more = rows.length > TEXT_ROWS ? `\n…and ${rows.length - TEXT_ROWS} more rows in the structured result.` : "";
  return `${heading}\n${columns.join(" | ")}\n${lines.join("\n")}${more}`;
}

function formatCell(value: Row[string]): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(2);
  return value;
}
