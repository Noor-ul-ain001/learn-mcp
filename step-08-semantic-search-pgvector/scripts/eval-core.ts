// Retrieval eval ka hisaab (book lesson 19.16): database ke baghair, wahi tarah jaise tool karta hai.
// Har company ke passages (policies/policies.ts) aur har sawal ek hi embedder se, cosine similarity,
// top 3, aur threshold se neeche abstain. npm run eval:retrieval aur vitest dono ise chalate hain.
import { POLICIES, type PolicySet } from "../policies/policies.ts";
import { cosine, passageText, splitRules } from "../src/vectors.ts";

export type Expect = { document: string; line: number } | "abstain";
export type Question = { company: PolicySet; question: string; expect: Expect };

export type QuestionResult = {
  company: PolicySet;
  question: string;
  expect: Expect;
  top: { document: string; line: number; similarity: number }[];
  ok: boolean;
};

export type Report = {
  threshold: number;
  answerable: number;
  foundInTop3: number; // share of answerable questions whose expected rule is in the top 3 and above the threshold
  offTopic: number;
  abstainCorrect: number; // share of off-topic questions that abstained
  falseAbstains: number; // answerable questions that abstained anyway
  results: QuestionResult[];
};

type Indexed = { document: string; line: number; vector: number[] };

export async function runEval(questions: Question[], embed: (t: string[]) => Promise<number[][]>, threshold: number): Promise<Report> {
  const { index, qVectors } = await buildIndex(questions, embed);
  return score(questions, qVectors, index, threshold);
}

/** Ek hi embedding ke saath kai thresholds aazmane ke liye alag (tuning). */
export function score(questions: Question[], qVectors: number[][], index: Map<PolicySet, Indexed[]>, threshold: number): Report {
  const results: QuestionResult[] = questions.map((q, i) => {
    // Sirf usi company ke passages: doosri company ka rule kabhi jawab nahi ban sakta.
    const ranked = index
      .get(q.company)!
      .map((p) => ({ document: p.document, line: p.line, similarity: Math.round(cosine(qVectors[i], p.vector) * 1000) / 1000 }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);
    const kept = ranked.filter((r) => r.similarity >= threshold);
    const exp = q.expect;
    const ok = exp === "abstain" ? kept.length === 0 : kept.some((r) => r.document === exp.document && r.line === exp.line);
    return { company: q.company, question: q.question, expect: exp, top: ranked, ok };
  });
  const answerable = results.filter((r) => r.expect !== "abstain");
  const offTopic = results.filter((r) => r.expect === "abstain");
  const share = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 1000 : 1);
  return {
    threshold,
    answerable: answerable.length,
    foundInTop3: share(answerable.filter((r) => r.ok).length, answerable.length),
    offTopic: offTopic.length,
    abstainCorrect: share(offTopic.filter((r) => r.ok).length, offTopic.length),
    falseAbstains: answerable.filter((r) => r.top.every((t) => t.similarity < threshold)).length,
    results,
  };
}

export async function buildIndex(questions: Question[], embed: (t: string[]) => Promise<number[][]>) {
  const index = new Map<PolicySet, Indexed[]>();
  for (const company of new Set(questions.map((q) => q.company))) {
    const rows = POLICIES[company].flatMap((d) => splitRules(d.text).map((p) => ({ document: d.documentId, line: p.line, text: passageText(d.title, p.content) })));
    const vectors = await embed(rows.map((r) => r.text));
    index.set(company, rows.map((r, i) => ({ document: r.document, line: r.line, vector: vectors[i] })));
  }
  return { index, qVectors: await embed(questions.map((q) => q.question)) };
}
