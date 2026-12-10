import { z } from "zod";

// Input pieces shared by list_orders, get_sales_summary and create_order.

/** A calendar date, YYYY-MM-DD. Postgres reads it as a date; no time zone can shift it. */
export const dateSchema = z.iso.date();

export const dateRangeShape = {
  from: dateSchema.optional().describe("Only orders on or after this date, YYYY-MM-DD. Leave out for no lower limit."),
  to: dateSchema.optional().describe("Only orders on or before this date, YYYY-MM-DD. Leave out for no upper limit."),
};

/** Today in UTC, YYYY-MM-DD, the same day Neon's current_date gives. */
export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** A readable error when the range is backwards, or null when it is fine. */
export function checkRange(from: string | undefined, to: string | undefined): string | null {
  return from && to && from > to ? `"from" (${from}) is after "to" (${to}). Swap them, or leave one out.` : null;
}

/**
 * Text for a case-insensitive "contains" match with ILIKE. % and _ are LIKE
 * wildcards and \ is the escape character, so a name containing them is
 * matched literally instead of as a pattern.
 */
export function containsPattern(text: string | undefined): string | null {
  if (text === undefined) return null;
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// The list_orders cursor: where the last page ended, as (order_date,
// order_id), base64url-encoded so the model treats it as an opaque token.
// It holds no company: the next page is still read inside the caller's own
// company, so a cursor copied from another user can only point at a place in
// your own list.
const cursorSchema = z.object({ d: dateSchema, i: z.number().int().positive() });
export type Cursor = z.infer<typeof cursorSchema>;

export function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The decoded cursor, or null if it isn't one list_orders made. */
export function decodeCursor(token: string): Cursor | null {
  try {
    const json = atob(token.replace(/-/g, "+").replace(/_/g, "/"));
    const parsed = cursorSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
