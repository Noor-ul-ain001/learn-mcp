// Small helpers the inventory tools share: a text table for clients that only
// read text, a safe "contains" pattern for ILIKE, and an opaque page cursor.

type Cell = string | number | boolean | null | undefined;

/** At most this many rows go into the text summary; all rows stay in structuredContent. */
const TEXT_ROWS = 20;

/** A compact text version of a table for clients that read only text. */
export function tableText(heading: string, columns: string[], rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return `${heading}\nNo rows.`;
  const lines = rows.slice(0, TEXT_ROWS).map((row) => columns.map((c) => formatCell(row[c] as Cell)).join(" | "));
  const more = rows.length > TEXT_ROWS ? `\n…and ${rows.length - TEXT_ROWS} more rows in the structured result.` : "";
  return `${heading}\n${columns.join(" | ")}\n${lines.join("\n")}${more}`;
}

function formatCell(value: Cell): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(2);
  return value;
}

/**
 * "contains this text" for ILIKE, with %, _ and \ escaped, so the model's
 * text is matched literally and can't widen the search. Null for no filter.
 */
export function containsPattern(text: string | undefined): string | null {
  if (text === undefined) return null;
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** An opaque cursor for the next page: the offset, signed with nothing because it grants nothing. */
export function encodeCursor(offset: number): string {
  return btoa(JSON.stringify({ o: offset })).replace(/=+$/, "");
}

/** The offset in a cursor this server made, or null for anything else. */
export function decodeCursor(token: string): number | null {
  try {
    const value = JSON.parse(atob(token)) as { o?: unknown };
    return Number.isInteger(value.o) && (value.o as number) >= 0 && (value.o as number) <= 100_000 ? (value.o as number) : null;
  } catch {
    return null;
  }
}

/** Today's date in UTC, YYYY-MM-DD. */
export function todayUtc(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}
