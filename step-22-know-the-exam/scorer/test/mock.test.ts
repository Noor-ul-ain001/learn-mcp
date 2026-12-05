// The mock command, tested on a small made-up key (never the real mock files).
import { describe, expect, it } from "vitest";
import { parseMockAnswers, parseMockKey, renderMock, scoreMock } from "../src/mock.ts";

const KEY = `# Answers

**1. B.** Made-up reason one. *Domain 8, Tools and MCP (8.1 Tool Design). Read:* [17.2 Tools](https://example.com/17-2/)

**2. D.** Made-up reason two.
*Domain 7, Security and Safety. Read:* [20.4 Security](https://example.com/20-4/)

**3. A.** Made-up reason three. Domain 8.

## Domain table

| Domain | Questions |
| --- | --- |
| 8 | 2 |
`;

describe("parseMockKey", () => {
  it("reads number, key, domain and link, even across lines", () => {
    const k = parseMockKey(KEY);
    expect(k).toHaveLength(3);
    expect(k[0]).toEqual({ number: 1, answer: "B", domain: 8, lesson: "17.2 Tools", link: "https://example.com/17-2/" });
    expect(k[1]).toMatchObject({ number: 2, domain: 7, link: "https://example.com/20-4/" });
    expect(k[2]).toMatchObject({ number: 3, domain: 8, link: undefined });
  });

  it("refuses a block with no domain, and a repeated number", () => {
    expect(() => parseMockKey("**1. A.** no domain")).toThrow(/Answer 1.*Domain/);
    expect(() => parseMockKey("**1. A.** Domain 2\n**1. B.** Domain 2")).toThrow(/twice/);
  });

  it("refuses a file with no answers", () => {
    expect(() => parseMockKey("# nothing")).toThrow(/no answers/);
  });
});

describe("parseMockAnswers", () => {
  it('reads "12. B" and "12 b" lines and ignores the rest', () => {
    expect(parseMockAnswers("# Mine\n1. B\n2 d\n", 3)).toEqual({ 1: "B", 2: "D" });
  });

  it("rejects bad letters, numbers out of range and repeats, naming the line", () => {
    expect(() => parseMockAnswers("1. E", 3)).toThrow(/Line 1.*A to D/);
    expect(() => parseMockAnswers("4. A", 3)).toThrow(/Line 1.*between 1 and 3/);
    expect(() => parseMockAnswers("1. A\n1. B", 3)).toThrow(/Line 2.*twice/);
  });
});

describe("scoreMock and renderMock", () => {
  const r = scoreMock(parseMockKey(KEY), { 1: "B", 2: "A" });

  it("counts right, missed and unanswered, by domain", () => {
    expect(r).toMatchObject({ total: 3, answered: 2, right: 1, unanswered: [3] });
    expect(r.missed.map((q) => q.number)).toEqual([2]);
    expect(r.byDomain.find((d) => d.domain === 8)).toMatchObject({ total: 2, right: 1 });
    expect(r.byDomain).toHaveLength(8);
  });

  it("shows numbers and links but no key letter or reason text", () => {
    const md = renderMock("Mock A", r, new Date("2026-12-05"));
    expect(md).toContain("1 of 3 right (33%)");
    expect(md).toContain("| 2 | 7 | [20.4 Security](https://example.com/20-4/) |");
    expect(md).toContain("**Unanswered:** 3");
    expect(md).not.toMatch(/Made-up reason/);
    expect(md).not.toMatch(/\*\*\d+\. [A-D]\.\*\*/);
  });
});
