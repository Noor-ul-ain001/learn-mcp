// Reading the two inputs: the answer key in each step README, and the learner's answer lines.
import { z } from "zod";

export type Letter = "A" | "B" | "C" | "D";

export interface KeyEntry {
  step: number;
  number: number;
  answer: Letter;
  domain: number;
  domainName: string;
  objective: string; // "8.1"
  objectiveName: string;
  lesson: string; // the link text, e.g. "17.2 Tools"
  link: string;
}

export interface AnswerLine {
  step: number;
  answers: Record<number, Letter>;
}

const pad = (n: number) => String(n).padStart(2, "0");

// One answer in a README: **3. A.** ... *Domain 8, Tools and MCP (8.2 MCP Server ...). Read:* [17.1 Servers](url)
const KEY_LINE = /^\*\*(\d+)\. ([A-D])\.\*\*.*?\*Domain (\d), ([^(*]+?) \((\d\.\d) ([^)]+)\)\.?\s*Read:\*\s*\[([^\]]+)\]\(([^)]+)\)/;

/** Answers of one step, from the "### Answers" section of its README. Only the key is read, never the questions. */
export function parseKey(step: number, readme: string): KeyEntry[] {
  const start = readme.search(/^### Answers\s*$/m);
  if (start < 0) throw new Error(`Step ${pad(step)}: no "### Answers" section in its README.`);
  const entries: KeyEntry[] = [];
  for (const line of readme.slice(start).split(/\r?\n/)) {
    const m = KEY_LINE.exec(line.trim());
    if (!m) continue;
    entries.push({
      step,
      number: Number(m[1]),
      answer: m[2] as Letter,
      domain: Number(m[3]),
      domainName: m[4]!.trim(),
      objective: m[5]!,
      objectiveName: m[6]!.trim(),
      lesson: m[7]!,
      link: m[8]!,
    });
  }
  if (entries.length === 0) throw new Error(`Step ${pad(step)}: the "### Answers" section has no answers in the "**N. K.**" form.`);
  return entries;
}

// Zod checks each "N K" pair, so a bad line fails with a message naming it.
const Pair = z.object({
  number: z.coerce.number().int().min(1, "question numbers run from 1 to 10").max(10, "question numbers run from 1 to 10"),
  letter: z.string().transform((s) => s.toUpperCase()).pipe(z.enum(["A", "B", "C", "D"], { error: "the answer must be a letter from A to D" })),
});
const Step = z.coerce.number().int().min(1).max(21);

/** One line such as "05: 1 B, 2 D". Returns null for blank lines, headings and comments. */
export function parseAnswerLine(line: string, lineNo: number): AnswerLine | null {
  const text = line.trim();
  if (text === "" || !/^\d/.test(text)) return null;
  const m = /^(\d{1,2})\s*:\s*(.*)$/.exec(text);
  if (!m) throw new Error(`Line ${lineNo}: expected "NN: 1 B, 2 D, ..." but found "${text}".`);
  const step = Step.safeParse(m[1]);
  if (!step.success) throw new Error(`Line ${lineNo}: step "${m[1]}" is not a step from 01 to 21.`);
  const answers: Record<number, Letter> = {};
  const body = m[2]!.trim();
  for (const raw of body === "" ? [] : body.split(",")) {
    const pair = raw.trim();
    const parts = /^(\S+)\s+(\S+)$/.exec(pair);
    const parsed = parts ? Pair.safeParse({ number: parts[1], letter: parts[2] }) : null;
    if (!parsed?.success) {
      const why = parsed ? parsed.error.issues.map((i) => i.message).join("; ") : 'write each answer as "N K", for example "3 B"';
      throw new Error(`Line ${lineNo}: "${pair}" is not valid: ${why}.`);
    }
    if (answers[parsed.data.number]) throw new Error(`Line ${lineNo}: question ${parsed.data.number} is answered twice.`);
    answers[parsed.data.number] = parsed.data.letter;
  }
  return { step: step.data, answers };
}

/** The whole practice-answers.md. Each step may appear once. */
export function parseAnswersFile(text: string): AnswerLine[] {
  const seen = new Set<number>();
  const lines: AnswerLine[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const parsed = parseAnswerLine(line, i + 1);
    if (!parsed) return;
    if (seen.has(parsed.step)) throw new Error(`Line ${i + 1}: step ${pad(parsed.step)} appears on more than one line.`);
    seen.add(parsed.step);
    lines.push(parsed);
  });
  return lines;
}
