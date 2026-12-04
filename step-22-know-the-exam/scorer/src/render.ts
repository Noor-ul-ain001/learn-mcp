// The Markdown report. It names objectives and book lessons, never a question's text.
import type { Result, Tally } from "./score.ts";

const pad = (n: number) => String(n).padStart(2, "0");
const pct = (t: Tally) => (t.answered === 0 ? "–" : `${Math.round((t.right / t.answered) * 100)}%`);
const few = (t: Tally) => (t.answered > 0 && t.answered < 5 ? " (too few to judge)" : "");

export function render(r: Result, now = new Date()): string {
  const all = r.byStep.reduce((t, s) => ({ answered: t.answered + s.answered, right: t.right + s.right, total: t.total + s.total }), { answered: 0, right: 0, total: 0 });
  const out: string[] = [];
  out.push("# Practice question scores", "");
  out.push(`Written by \`scorer/\` (\`npm run score\`) on ${now.toISOString().slice(0, 10)}. Percent is right out of answered. Edit \`practice-answers.md\` and rerun; don't edit this file by hand.`, "");
  out.push(`**Overall:** ${all.right} right of ${all.answered} answered (${pct(all)}), ${all.total - all.answered} of ${all.total} unanswered.`, "");

  out.push("## By step", "", "| Step | Answered | Right | Percent |", "| --- | --- | --- | --- |");
  for (const s of r.byStep) out.push(`| ${pad(s.step)} | ${s.answered} / ${s.total} | ${s.right} | ${pct(s)} |`);

  out.push("", "## By domain", "", "| Domain | Weight | Answered | Right | Percent |", "| --- | --- | --- | --- | --- |");
  for (const d of r.byDomain) out.push(`| ${d.domain}. ${d.name} | ${d.weight}% | ${d.answered} / ${d.total} | ${d.right} | ${pct(d)}${few(d)} |`);

  out.push("", "## By objective", "", "| Objective | Answered | Right | Percent |", "| --- | --- | --- | --- |");
  for (const o of r.byObjective) out.push(`| ${o.objective} ${o.name} | ${o.answered} / ${o.total} | ${o.right} | ${pct(o)}${few(o)} |`);

  const missed = r.questions.filter((q) => q.status === "wrong");
  out.push("", "## Missed questions", "");
  if (missed.length === 0) out.push("None yet.");
  else {
    out.push("| Step | Question | Objective | Read |", "| --- | --- | --- | --- |");
    for (const q of missed) out.push(`| ${pad(q.step)} | ${q.number} | ${q.objective} ${q.objectiveName} | [${q.lesson}](${q.link}) |`);
  }
  return out.join("\n") + "\n";
}
