import { describe, expect, it } from "vitest";
import { DocumentFormatError, documentTitle, MAX_DOCUMENT_CHARS, splitRules } from "../../src/retrieval/passages";
import { productCodes } from "../../src/retrieval/search";
import { testEmbed } from "../../src/retrieval/test-embedder";
import { checkVectors, EMBEDDING_DIMENSIONS, EmbeddingError, toPgVector } from "../../src/retrieval/vectors";

const cosine = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);

describe("splitting a document into passages", () => {
  it("makes one passage per numbered rule, keeping the rule's own number and joining wrapped lines", () => {
    const text = "# Discounts\n\n1. Up to 10 percent\n   without asking.\n2) More needs approval.\n\n5. Saffron is never discounted.";
    expect(documentTitle(text)).toBe("Discounts");
    expect(splitRules(text)).toEqual([
      { line: 1, content: "Up to 10 percent without asking." },
      { line: 2, content: "More needs approval." },
      { line: 5, content: "Saffron is never discounted." },
    ]);
  });

  it("refuses text with no rules, a repeated number, or too much text, saying what to fix", () => {
    expect(() => splitRules("Just a paragraph.")).toThrow(/No numbered rules/);
    expect(() => splitRules("1. a\n1. b")).toThrow(/Rule 1 appears twice/);
    expect(() => splitRules(`1. ${"x".repeat(MAX_DOCUMENT_CHARS)}`)).toThrow(DocumentFormatError);
    expect(() => splitRules(`1. ${"x".repeat(MAX_DOCUMENT_CHARS)}`)).toThrow(/too large/);
  });
});

describe("embeddings", () => {
  it("fails loudly unless every vector has exactly 1,024 numbers", () => {
    expect(() => checkVectors([new Array(1024).fill(0)], 1)).not.toThrow();
    expect(() => checkVectors([new Array(768).fill(0)], 1)).toThrow(EmbeddingError);
    expect(() => checkVectors([new Array(1024).fill(0)], 2)).toThrow(/Expected 2 embeddings, got 1/);
    expect(() => checkVectors([[...new Array(1023).fill(0), Number.NaN]], 1)).toThrow(/finite/);
    expect(() => checkVectors(undefined, 1)).toThrow(EmbeddingError);
  });

  it("the test embedder is deterministic, unit length and closer for texts that share words", () => {
    const a = testEmbed("How much discount can I give?");
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(a).toEqual(testEmbed("How much discount can I give?"));
    expect(cosine(a, a)).toBeCloseTo(1, 6);
    expect(cosine(a, testEmbed("A discount of up to 10 percent"))).toBeGreaterThan(cosine(a, testEmbed("Who won the cricket match?")));
    expect(toPgVector([1, 0.5])).toBe("[1,0.5]");
  });

  it("spots product codes in a question", () => {
    expect(productCodes("Do we stock saf-1g or OIL-1L?")).toEqual(["SAF-1G", "OIL-1L"]);
    expect(productCodes("something to fry pakoras in")).toEqual([]);
  });
});
