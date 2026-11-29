// npm run eval:retrieval: question set (evals/retrieval.json) par found-in-top-3 aur abstention.
// Natije evals/baseline.json se milata hai; koi number gire to exit 1 (CI fail).
//
//   npm run eval:retrieval                      -> asli model (bge-m3), apna threshold (src/vectors.ts)
//   npm run eval:retrieval -- --embedder=test   -> offline (CI)
//   npm run eval:retrieval -- --sweep           -> kai thresholds aazmao (tuning)
//   npm run eval:retrieval -- --update-baseline -> naye numbers baseline mein likho (sirf jab behtar hon, soch kar)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { THRESHOLDS } from "../src/vectors.ts";
import { embedderFromArgs, makeEmbedder } from "./embedder.ts";
import { buildIndex, score, type Question } from "./eval-core.ts";

const root = join(import.meta.dirname, "..");
const { questions } = JSON.parse(readFileSync(join(root, "evals", "retrieval.json"), "utf8")) as { questions: Question[] };
const baselinePath = join(root, "evals", "baseline.json");
const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, { foundInTop3: number; abstainCorrect: number }>;

const pct = (x: number) => `${Math.round(x * 100)}%`;
const name = embedderFromArgs();
const embedder = await makeEmbedder(name);
try {
  const { index, qVectors } = await buildIndex(questions, embedder.embed);

  if (process.argv.includes("--sweep")) {
    console.log(`Embedder ${name}: threshold sweep\nthreshold  foundInTop3  abstainCorrect  falseAbstains`);
    for (let t = 0.1; t <= 0.81; t += 0.05) {
      const r = score(questions, qVectors, index, Math.round(t * 100) / 100);
      console.log(`${r.threshold.toFixed(2).padEnd(10)} ${String(r.foundInTop3).padEnd(12)} ${String(r.abstainCorrect).padEnd(15)} ${r.falseAbstains}`);
    }
    process.exit(0);
  }

  const report = score(questions, qVectors, index, THRESHOLDS[name]);
  console.log(`Embedder: ${name}   threshold: ${report.threshold}\n`);
  for (const r of report.results) {
    const exp = r.expect === "abstain" ? "abstain" : `${r.expect.document}:${r.expect.line}`;
    const top = r.top.map((t) => `${t.document}:${t.line} (${t.similarity})`).join(", ");
    console.log(`${r.ok ? "✓" : "✗"} [${r.company}] ${r.question}\n    expected ${exp}; top 3: ${top}`);
  }
  console.log(
    `\nFound in top 3: ${pct(report.foundInTop3)} of ${report.answerable} answerable questions` +
      `\nCorrect abstentions: ${pct(report.abstainCorrect)} of ${report.offTopic} off-topic questions` +
      `\nFalse abstentions: ${report.falseAbstains}`,
  );

  const base = baseline[name];
  if (process.argv.includes("--update-baseline")) {
    baseline[name] = { foundInTop3: report.foundInTop3, abstainCorrect: report.abstainCorrect };
    writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + "\n");
    console.log(`\nBaseline for ${name} updated.`);
  } else if (base && (report.foundInTop3 < base.foundInTop3 || report.abstainCorrect < base.abstainCorrect)) {
    console.error(`\nFAIL: retrieval dropped below the baseline for ${name} (${JSON.stringify(base)}).`);
    process.exitCode = 1;
  } else {
    console.log(`\nOK: at or above the baseline for ${name}${base ? ` (${JSON.stringify(base)})` : " (no baseline yet)"}.`);
  }
} finally {
  await embedder.dispose();
}
