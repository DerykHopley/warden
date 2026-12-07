// The Judge eval's Anthropic prices (#556): each call priced from the tokens its answer stated, at Anthropic's
// first-party prices, and a count it didn't state taken at the most it could be.
import { describe, expect, it } from "vitest";
import { JUDGE_RUN_CALL_BUDGET } from "../../src/modules/guard/judge.ts";
import { JUDGE_INPUT_TOKEN_CAP } from "../../src/modules/guard/judge-prompt.ts";
import { VERDICT_JSON_SCHEMA } from "../../src/modules/guard/judge-verdict.ts";
import { ANTHROPIC_MODEL_IDS } from "../chat-eval/anthropic-model.ts";
import {
  ANTHROPIC_MAX_TOKENS,
  ANTHROPIC_PRICES,
  anthropicCallUsd,
  anthropicCaseWorstUsd,
  anthropicPrice,
} from "./anthropic-prices.ts";

const REQUEST = {
  messages: [
    { role: "system" as const, content: "You judge sessions." },
    { role: "user" as const, content: "Session: é" },
  ],
  schema: { name: "verdict", schema: { type: "object" } },
};
/** REQUEST's UTF-8 bytes: its messages' text and its schema's JSON. */
const REQUEST_BYTES =
  Buffer.byteLength("You judge sessions.") +
  Buffer.byteLength("Session: é") +
  Buffer.byteLength(JSON.stringify({ type: "object" }));

describe("ANTHROPIC_PRICES: Anthropic's first-party prices, per token", () => {
  it.each([
    ["anthropic/claude-haiku-5.5", 0.1, 0.5],
    ["anthropic/claude-sonnet-5.5", 2, 10],
    ["anthropic/claude-opus-5.5", 4, 20],
  ])("prices %s at $%s in and $%s out per million tokens", (slug, input, output) => {
    expect(ANTHROPIC_PRICES[slug]!.inputUsd * 1e6).toBeCloseTo(input, 10);
    expect(ANTHROPIC_PRICES[slug]!.outputUsd * 1e6).toBeCloseTo(output, 10);
  });

  it("prices every model the Anthropic client can call, and only those", () => {
    expect(Object.keys(ANTHROPIC_PRICES).sort()).toEqual(Object.keys(ANTHROPIC_MODEL_IDS).sort());
  });

  it("refuses a model with no price, naming it and the table", () => {
    expect(() => anthropicPrice("anthropic/claude-mystery-9")).toThrow(
      /anthropic\/claude-mystery-9.*ANTHROPIC_PRICES/,
    );
  });
});

describe("anthropicCallUsd: what one Anthropic call cost", () => {
  const sonnet = ANTHROPIC_PRICES["anthropic/claude-sonnet-5.5"]!;

  it("is the stated input and output tokens at the model's prices", () => {
    expect(anthropicCallUsd(sonnet, { inputTokens: 1110, outputTokens: 800 }, REQUEST)).toBeCloseTo(
      1110 * 2e-6 + 800 * 10e-6,
      12,
    );
  });

  it("takes output it didn't state at ANTHROPIC_MAX_TOKENS, the most the call asked for", () => {
    expect(anthropicCallUsd(sonnet, { inputTokens: 1110 }, REQUEST)).toBeCloseTo(
      1110 * 2e-6 + ANTHROPIC_MAX_TOKENS * 10e-6,
      12,
    );
  });

  it("takes input it didn't state at one token a byte of its messages and schema", () => {
    expect(anthropicCallUsd(sonnet, { outputTokens: 800 }, REQUEST)).toBeCloseTo(
      REQUEST_BYTES * 2e-6 + 800 * 10e-6,
      12,
    );
  });

  it("takes a call that stated no usage at the most it could cost", () => {
    expect(anthropicCallUsd(sonnet, undefined, REQUEST)).toBeCloseTo(
      REQUEST_BYTES * 2e-6 + ANTHROPIC_MAX_TOKENS * 10e-6,
      12,
    );
  });

  it("takes output it didn't state at 8,192 tokens, the Judge's answer with room for its thinking", () => {
    expect(anthropicCallUsd(sonnet, { inputTokens: 1110 }, REQUEST)).toBeCloseTo(
      1110 * 2e-6 + 8_192 * 10e-6,
      12,
    );
  });
});

describe("anthropicCaseWorstUsd: the most one Anthropic case may cost, before it runs", () => {
  /** The Judge's largest prompt: JUDGE_INPUT_TOKEN_CAP estimated tokens at 3 bytes each, and the verdict schema. */
  const LARGEST_BYTES =
    3 * JUDGE_INPUT_TOKEN_CAP + Buffer.byteLength(JSON.stringify(VERDICT_JSON_SCHEMA));

  it.each([
    ["anthropic/claude-haiku-5.5", 0.1e-6, 0.5e-6],
    ["anthropic/claude-sonnet-5.5", 2e-6, 10e-6],
    ["anthropic/claude-opus-5.5", 4e-6, 20e-6],
  ])(
    "is %s's call budget, each call its largest prompt and 8,192 tokens of answer, stating no usage",
    (slug, input, output) => {
      expect(JUDGE_RUN_CALL_BUDGET).toBe(2);
      expect(anthropicCaseWorstUsd(ANTHROPIC_PRICES[slug]!)).toBeCloseTo(
        2 * (LARGEST_BYTES * input + 8_192 * output),
        12,
      );
    },
  );
});
