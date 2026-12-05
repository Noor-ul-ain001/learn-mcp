// Marking a step 24 mock: read its answers.md key and my-answers.md, and build review.md.
// The report names question numbers, domains and book links only, never a question or a key's text.
import { z } from "zod";
import type { Letter } from "./parse.ts";
import { DOMAINS } from "./score.ts";

export interface MockKey {
  number: number;
  answer: Letter;
  domain: number;
  lesson?: string;
  link?: string;
}

// An answer block starts with "**N. K.**". Everything up to the next block belongs to it,
// so the domain and the book link may sit on the same line or on the lines below.
const START = /^\*\*(\d+)\. ([A-D])\.\*\*/;

/** The key from a mock's answers.md. Throws if a block has no "Domain d" or a number repeats. */
export function parseMockKey(text: string): MockKey[] {
  const blocks: { number: number; answer: Letter; body: string[] }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = START.exec(line.trim());
    if (m) blocks.push({ number: Number(m[1]), answer: m[2] as Letter, body: [line] });
    else if (blocks.length > 0 && !/^#{1,6}\s/.test(line.trim())) blocks.at(-1)!.body.push(line);
    else if (/^#{1,6}\s/.test(line.trim()) && blocks.length > 0) blocks.push({ number: -1, answer: "A", body: [] }); // a heading ends the last block
  }
  const keys: MockKey[] = [];
  const seen = new Set<number>();
  for (const b of blocks) {
    if (b.number < 0) continue;
    const body = b.body.join("\n");
    const domain = /Domain (\d)/.exec(body);
    if (!domain) throw new Error(`Answer ${b.number} names no "Domain d".`);
    if (seen.has(b.number)) throw new Error(`Answer ${b.number} appears twice in the key.`);
    seen.add(b.number);
    const link = /\[([^\]]+)\]\((https?:[^)]+)\)/.exec(body);
    keys.push({ number: b.number, answer: b.answer, domain: Number(domain[1]), lesson: link?.[1], link: link?.[2] });
  }
  if (keys.length === 0) throw new Error('The key has no answers in the "**N. K.**" form.');
  return keys.sort((a, b) => a.number - b.number);
}

const Letter = z.string().transform((s) => s.toUpperCase()).pipe(z.enum(["A", "B", "C", "D"], { error: "the answer must be a letter from A to D" }));

/** my-answers.md: one line per question, such as "12. B" (or "12 B"). Other lines are ignored. */
export function parseMockAnswers(text: string, questionCount: number): Record<number, Letter> {
  const answers: Record<number, Letter> = {};
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!/^\d/.test(line)) return;
    const m = /^(\d+)\.?\s+(\S+)$/.exec(line);
    if (!m) throw new Error(`Line ${i + 1}: expected "12. B" but found "${line}".`);
    const n = Number(m[1]);
    if (n < 1 || n > questionCount) throw new Error(`Line ${i + 1}: question ${n} is not between 1 and ${questionCount}.`);
    const letter = Letter.safeParse(m[2]);
    if (!letter.success) throw new Error(`Line ${i + 1}: "${m[2]}" is not valid: the answer must be a letter from A to D.`);
    if (answers[n]) throw new Error(`Line ${i + 1}: question ${n} is answered twice.`);
    answers[n] = letter.data;
  });
  return answers;
}

export interface MockResult {
  total: number;
  answered: number;
  right: number;
  byDomain: { domain: number; name: string; total: number; answered: number; right: number }[];
  missed: MockKey[];
  unanswered: number[];
}

export function scoreMock(keys: MockKey[], answers: Record<number, Letter>): MockResult {
  const domains = new Map<number, MockResult["byDomain"][number]>();
  for (const [d, info] of Object.entries(DOMAINS)) domains.set(Number(d), { domain: Number(d), name: info.name, total: 0, answered: 0, right: 0 });
  const r: MockResult = { total: keys.length, answered: 0, right: 0, byDomain: [], missed: [], unanswered: [] };
  for (const k of keys) {
    if (!domains.has(k.domain)) domains.set(k.domain, { domain: k.domain, name: `Domain ${k.domain}`, total: 0, answered: 0, right: 0 });
    const d = domains.get(k.domain)!;
    d.total++;
    const given = answers[k.number];
    if (given === undefined) { r.unanswered.push(k.number); continue; }
    r.answered++; d.answered++;
    if (given === k.answer) { r.right++; d.right++; } else r.missed.push(k);
  }
  r.byDomain = [...domains.values()].sort((a, b) => a.domain - b.domain);
  return r;
}

// Percent of all questions in the domain, so an unanswered question counts as wrong, as it does in the exam.
const pct = (right: number, total: number) => (total === 0 ? "–" : `${Math.round((right / total) * 100)}%`);

export function renderMock(name: string, r: MockResult, now = new Date()): string {
  const out: string[] = [];
  out.push(`# ${name}: review`, "");
  out.push(`Marked by \`scorer/\` (\`npm run mock\`) on ${now.toISOString().slice(0, 10)}. Unanswered questions count as wrong.`, "");
  out.push(`**Overall:** ${r.right} of ${r.total} right (${pct(r.right, r.total)}), ${r.answered} answered.`, "");
  out.push("## By domain", "", "| Domain | Questions | Right | Percent |", "| --- | --- | --- | --- |");
  for (const d of r.byDomain) out.push(`| ${d.domain}. ${d.name} | ${d.total} | ${d.right} | ${pct(d.right, d.total)} |`);
  out.push("", "## Missed questions", "");
  if (r.missed.length === 0) out.push("None.");
  else {
    out.push("| Question | Domain | Read | Why the right answer is right (my words) |", "| --- | --- | --- | --- |");
    for (const q of r.missed) out.push(`| ${q.number} | ${q.domain} | ${q.link ? `[${q.lesson}](${q.link})` : "–"} |  |`);
  }
  if (r.unanswered.length > 0) out.push("", `**Unanswered:** ${r.unanswered.join(", ")}`);
  return out.join("\n") + "\n";
}
