// A small CSV reader (RFC 4180: commas, double-quoted fields, "" inside
// quotes, CRLF or LF line ends). Small enough to read in one go, which is the
// point here: no dependency for 40 lines.

export interface CsvRow {
  /** The line the row starts on; the header is line 1. */
  line: number;
  fields: string[];
}

/** Splits CSV text into rows. Blank lines are skipped but still counted. */
export function parseCsv(text: string): { rows: CsvRow[]; error: string | null } {
  const rows: CsvRow[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  let rowHasContent = false;

  const endRow = () => {
    fields.push(field);
    if (rowHasContent || fields.length > 1 || field !== "") rows.push({ line: rowLine, fields });
    fields = [];
    field = "";
    rowHasContent = false;
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        if (c === "\n") line++;
        field += c;
      }
    } else if (c === '"' && field === "") {
      quoted = true;
      rowHasContent = true;
    } else if (c === ",") {
      fields.push(field);
      field = "";
      rowHasContent = true;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRow();
      line++;
      rowLine = line;
    } else {
      field += c;
    }
  }
  if (quoted) return { rows, error: `A quoted field that starts on line ${rowLine} is never closed.` };
  endRow();
  return { rows, error: null };
}
