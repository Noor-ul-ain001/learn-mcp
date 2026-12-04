// Marking: every key entry is right, wrong or unanswered; totals by step, domain and objective.
import type { AnswerLine, KeyEntry, Letter } from "./parse.ts";

/** Domain weights from the CCDV-F exam guide v1.1 (see docs/ccdv-f-skills-map.md). */
export const DOMAINS: Record<number, { name: string; weight: number }> = {
  1: { name: "Agents and Workflows", weight: 17 },
  2: { name: "Applications and Integration", weight: 20 },
  3: { name: "Claude Code", weight: 8 },
  4: { name: "Eval, Testing, and Debugging", weight: 10 },
  5: { name: "Model Selection and Optimization", weight: 12 },
  6: { name: "Prompt and Context Engineering", weight: 15 },
  7: { name: "Security and Safety", weight: 8 },
  8: { name: "Tools and MCP", weight: 10 },
};

export type Status = "right" | "wrong" | "unanswered";
export interface Marked extends KeyEntry { given?: Letter; status: Status }
export interface Tally { answered: number; right: number; total: number }

export interface Result {
  questions: Marked[];
  byStep: (Tally & { step: number })[];
  byDomain: (Tally & { domain: number; name: string; weight: number })[];
  byObjective: (Tally & { objective: string; name: string; domain: number })[];
}

const add = (t: Tally, q: Marked) => {
  t.total++;
  if (q.status !== "unanswered") t.answered++;
  if (q.status === "right") t.right++;
};

export function score(keys: KeyEntry[][], answers: AnswerLine[]): Result {
  const given = new Map(answers.map((a) => [a.step, a.answers]));
  const questions: Marked[] = keys.flat().map((k) => {
    const g = given.get(k.step)?.[k.number];
    return { ...k, given: g, status: g === undefined ? "unanswered" : g === k.answer ? "right" : "wrong" };
  });

  const steps = new Map<number, Tally & { step: number }>();
  const domains = new Map<number, Tally & { domain: number; name: string; weight: number }>();
  const objectives = new Map<string, Tally & { objective: string; name: string; domain: number }>();
  // Every domain appears, even with no questions, so a gap is visible rather than missing.
  for (const [d, info] of Object.entries(DOMAINS)) domains.set(Number(d), { domain: Number(d), name: info.name, weight: info.weight, answered: 0, right: 0, total: 0 });

  for (const q of questions) {
    if (!steps.has(q.step)) steps.set(q.step, { step: q.step, answered: 0, right: 0, total: 0 });
    add(steps.get(q.step)!, q);
    if (!domains.has(q.domain)) domains.set(q.domain, { domain: q.domain, name: q.domainName, weight: 0, answered: 0, right: 0, total: 0 });
    add(domains.get(q.domain)!, q);
    if (!objectives.has(q.objective)) objectives.set(q.objective, { objective: q.objective, name: q.objectiveName, domain: q.domain, answered: 0, right: 0, total: 0 });
    add(objectives.get(q.objective)!, q);
  }

  return {
    questions,
    byStep: [...steps.values()].sort((a, b) => a.step - b.step),
    byDomain: [...domains.values()].sort((a, b) => a.domain - b.domain),
    byObjective: [...objectives.values()].sort((a, b) => a.objective.localeCompare(b.objective, "en", { numeric: true })),
  };
}
