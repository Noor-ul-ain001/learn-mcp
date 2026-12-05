// npm run mock -- mock        (or mock-b)
// npm run mock -- <mock folder> <my-answers.md> <review.md>
// Reads the mock's answers.md without printing it, and writes review.md.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseMockAnswers, parseMockKey, renderMock, scoreMock } from "./mock.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const step24 = resolve(here, "../../../step-24-timed-practice");

try {
  const args = process.argv.slice(2);
  let folder: string, answersPath: string, reviewPath: string;
  if (args.length === 1 && /^mock(-b)?$/.test(args[0]!)) {
    folder = join(step24, args[0]!);
    answersPath = join(step24, "work", args[0]!, "my-answers.md");
    reviewPath = join(step24, "work", args[0]!, "review.md");
  } else if (args.length === 3) {
    [folder, answersPath, reviewPath] = args.map((a) => resolve(a)) as [string, string, string];
  } else {
    throw new Error('Use "npm run mock -- mock", "npm run mock -- mock-b", or give a mock folder, an answers file and a review file.');
  }
  const keyPath = join(folder, "answers.md");
  if (!existsSync(keyPath)) throw new Error(`No answers.md in ${folder}.`);
  if (!existsSync(answersPath)) throw new Error(`No answers file at ${answersPath}. Write one line per question, such as "12. B".`);
  const keys = parseMockKey(readFileSync(keyPath, "utf8"));
  const result = scoreMock(keys, parseMockAnswers(readFileSync(answersPath, "utf8"), keys.length));
  mkdirSync(dirname(reviewPath), { recursive: true });
  const name = basename(folder) === "mock-b" ? "Mock B" : basename(folder) === "mock" ? "Mock A" : basename(folder);
  writeFileSync(reviewPath, renderMock(name, result));
  // Only totals go to the terminal, so nothing about a question is shown.
  console.log(`${name}: ${result.right} of ${result.total} right, ${result.answered} answered. Wrote ${reviewPath}`);
} catch (err) {
  console.error(`Mock scorer stopped: ${(err as Error).message}`);
  process.exit(1);
}
