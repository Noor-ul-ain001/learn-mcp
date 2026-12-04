// Tests first: a right answer, a wrong one, an unanswered one, and malformed lines.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseAnswerLine, parseAnswersFile, parseKey } from "../src/parse.ts";
import { score } from "../src/score.ts";
import { render } from "../src/render.ts";

const readme = readFileSync(fileURLToPath(new URL("./fixtures/step-01-demo/README.md", import.meta.url)), "utf8");

describe("parseKey", () => {
  it("reads every answer with its domain, objective and book link", () => {
    const key = parseKey(1, readme);
    expect(key).toHaveLength(3);
    expect(key[0]).toEqual({
      step: 1, number: 1, answer: "B", domain: 8, domainName: "Tools and MCP",
      objective: "8.1", objectiveName: "Tool Design and Response Shaping", lesson: "17.2 Tools", link: "https://example.com/17-2/",
    });
    expect(key[1]!.objective).toBe("7.2");
  });

  it("refuses a README with no answers section", () => {
    expect(() => parseKey(4, "# Step 04\n\nNo answers here.")).toThrow(/step 04.*Answers/i);
  });
});

describe("parseAnswerLine", () => {
  it("reads a step and its answers", () => {
    expect(parseAnswerLine("05: 1 B, 2 d, 3 A", 1)).toEqual({ step: 5, answers: { 1: "B", 2: "D", 3: "A" } });
  });

  it("treats a missing number as unanswered", () => {
    expect(parseAnswerLine("01: 1 B, 3 C", 1)?.answers).toEqual({ 1: "B", 3: "C" });
  });

  it("allows a step line with nothing answered yet", () => {
    expect(parseAnswerLine("07:", 1)).toEqual({ step: 7, answers: {} });
  });

  it("ignores headings, comments and blank lines", () => {
    expect(parseAnswerLine("# My answers", 1)).toBeNull();
    expect(parseAnswerLine("", 2)).toBeNull();
  });

  it("rejects a letter outside A to D, naming the line", () => {
    expect(() => parseAnswerLine("02: 1 E", 9)).toThrow(/Line 9.*"1 E"/);
  });

  it("rejects a question number outside 1 to 10, naming the line", () => {
    expect(() => parseAnswerLine("02: 11 A", 4)).toThrow(/Line 4.*1 to 10/);
  });

  it("rejects a step outside 1 to 21 and a question answered twice", () => {
    expect(() => parseAnswerLine("22: 1 A", 3)).toThrow(/Line 3.*step/i);
    expect(() => parseAnswerLine("03: 1 A, 1 B", 5)).toThrow(/Line 5.*twice/);
  });

  it("refuses the same step on two lines", () => {
    expect(() => parseAnswersFile("01: 1 A\n01: 2 B")).toThrow(/Line 2.*step 01/);
  });
});

describe("score", () => {
  const key = parseKey(1, readme);
  const result = score([key], parseAnswersFile("01: 1 B, 2 A"));

  it("marks right, wrong and unanswered", () => {
    expect(result.questions.map((q) => q.status)).toEqual(["right", "wrong", "unanswered"]);
  });

  it("totals by step, domain and objective, counting only answered questions", () => {
    expect(result.byStep[0]).toMatchObject({ step: 1, answered: 2, right: 1, total: 3 });
    expect(result.byDomain.find((d) => d.domain === 8)).toMatchObject({ answered: 1, right: 1, weight: 10 });
    expect(result.byDomain.find((d) => d.domain === 7)).toMatchObject({ answered: 1, right: 0, weight: 8 });
    expect(result.byObjective.find((o) => o.objective === "8.2")).toMatchObject({ answered: 0, right: 0 });
  });

  it("lists every miss as step, number, objective and link, never the question", () => {
    const md = render(result, new Date("2026-12-04T00:00:00Z"));
    expect(md).toContain("| 01 | 2 | 7.2 Deterministic Guardrails and Least Privilege | [20.1 Guardrails](https://example.com/20-1/) |");
    expect(md).not.toContain("A question.");
    expect(md).toMatch(/\| 01 \| 2 \/ 3 \| 1 \| 50% \|/);
  });
});
