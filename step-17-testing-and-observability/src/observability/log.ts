// Structured logs (step 17): one JSON object per line, so Workers Logs can
// filter and count by any field (event, tool, org, outcome).
//
// Only these kinds of values belong in a log field: ids (company, user,
// request, report, import), names the server chose (tool, event, outcome,
// error class, Postgres error code), counts and durations. Never arguments,
// row values, email addresses, tokens or secrets: a log is read by more
// people, and kept longer, than the data it describes.

type Field = string | number | boolean | null | undefined;

export function logInfo(event: string, fields: Record<string, Field>): void {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

export function logError(event: string, fields: Record<string, Field>): void {
  console.error(JSON.stringify({ level: "error", event, ...fields }));
}
