// npm run score: read ../work/practice-answers.md and the step 01 to 21 READMEs, write ../work/practice-scores.md.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAnswersFile, parseKey } from "./parse.ts";
import { score } from "./score.ts";
import { render } from "./render.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const stepDir = resolve(here, "../..");
const repo = resolve(stepDir, "..");
const answersPath = join(stepDir, "work/practice-answers.md");
const scoresPath = join(stepDir, "work/practice-scores.md");

try {
  if (!existsSync(answersPath)) throw new Error(`No answers file at ${answersPath}. Create it with one line per step, such as "05: 1 B, 2 D".`);
  const folders = readdirSync(repo).filter((f) => /^step-(0[1-9]|1\d|2[01])-/.test(f)).sort();
  if (folders.length !== 21) throw new Error(`Expected the 21 step folders 01 to 21 in ${repo}, found ${folders.length}.`);
  const keys = folders.map((f) => parseKey(Number(f.slice(5, 7)), readFileSync(join(repo, f, "README.md"), "utf8")));
  const result = score(keys, parseAnswersFile(readFileSync(answersPath, "utf8")));
  writeFileSync(scoresPath, render(result));
  const answered = result.questions.filter((q) => q.status !== "unanswered").length;
  const right = result.questions.filter((q) => q.status === "right").length;
  console.log(`Marked ${answered} of ${result.questions.length} questions: ${right} right. Wrote ${scoresPath}`);
} catch (err) {
  console.error(`Scorer stopped: ${(err as Error).message}`);
  process.exit(1);
}
