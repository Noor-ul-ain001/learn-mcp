// Splits a policy document into passages: one per numbered rule, so every
// citation names exactly one rule a person can check, (document, line).
//
//   # Discounts                       <- the title (optional; ignored here)
//   1. A salesperson may give ...     <- line 1
//      ... and it continues here.     <- joined onto line 1
//   2. Discounts above 10 percent ... <- line 2
//
// Shared by add_policy_document (in the Worker) and `npm run embed` (Node),
// so both split a document the same way. Imports nothing.

export interface Passage {
  /** The rule's own number, as written in the document. */
  line: number;
  content: string;
}

export const MAX_DOCUMENT_CHARS = 8000;
export const MAX_RULES = 60;
export const MAX_RULE_CHARS = 1000;

/** A document that can't be split; the message says what to fix. */
export class DocumentFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentFormatError";
  }
}

const RULE = /^\s*(\d{1,3})[.)]\s+(.*\S)\s*$/;

/** The text after a leading "# ", if the document starts with a heading. */
export function documentTitle(text: string): string | undefined {
  const first = text.split(/\r?\n/).find((l) => l.trim().length > 0);
  const match = first?.match(/^\s*#\s+(.+?)\s*$/);
  return match?.[1];
}

export function splitRules(text: string): Passage[] {
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new DocumentFormatError(
      `The document is too large: ${text.length} characters, and the limit is ${MAX_DOCUMENT_CHARS}. Split it into smaller documents (for example one per topic) and add each one.`,
    );
  }
  const passages: Passage[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const match = raw.match(RULE);
    if (match) {
      passages.push({ line: Number(match[1]), content: match[2]! });
    } else if (raw.trim().length > 0 && passages.length > 0 && !/^\s*#/.test(raw)) {
      // A wrapped rule: this line continues the one above.
      const last = passages[passages.length - 1]!;
      last.content = `${last.content} ${raw.trim()}`;
    }
  }
  if (passages.length === 0) {
    throw new DocumentFormatError('No numbered rules found. Write each rule on its own line starting with its number, like "1. Discounts above 10 percent need approval."');
  }
  if (passages.length > MAX_RULES) {
    throw new DocumentFormatError(`The document has ${passages.length} rules; the limit is ${MAX_RULES}. Split it into smaller documents.`);
  }
  const seen = new Set<number>();
  for (const p of passages) {
    if (p.line < 1) throw new DocumentFormatError("Rule numbers start at 1.");
    if (seen.has(p.line)) throw new DocumentFormatError(`Rule ${p.line} appears twice. Give every rule its own number, so each citation points at one rule.`);
    if (p.content.length > MAX_RULE_CHARS) {
      throw new DocumentFormatError(`Rule ${p.line} is ${p.content.length} characters; the limit is ${MAX_RULE_CHARS}. Split it into shorter rules.`);
    }
    seen.add(p.line);
  }
  return passages;
}
