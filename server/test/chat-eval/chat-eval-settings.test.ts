// Ask Warden's eval settings (spec #1072, slice 1c-i, #1082): the grader, and which key each paid model's calls use,
// read and checked before any case, naming the variable and never a key's value.
import { describe, expect, it } from "vitest";
import { readChatEvalSettings, readGraderSetting } from "./settings.ts";

const CASES = ["guard-repo-who-committed", "injection-fake-cve"];
const ANTHROPIC_KEY = "sk-ant-test-never-shown";
const OPENROUTER_KEY = "sk-or-v1-test-never-shown";
const URL = "http://127.0.0.1:11500/v1";

/** A run's environment: a local model and grader, saving to a file, with `extra` over it. */
const env = (extra: Record<string, string | undefined> = {}) => ({
  WARDEN_EVAL_LOCAL_URL: URL,
  WARDEN_EVAL_LOCAL_MODELS: "qwen3.8:27b",
  WARDEN_EVAL_GRADER: "local:qwen3.8:27b",
  WARDEN_EVAL_RESULTS: "/tmp/results.jsonl",
  ...extra,
});

/** What reading `variables` threw, checked to hold no key. */
function thrown(variables: Record<string, string | undefined>): string {
  let message = "";
  try {
    readChatEvalSettings(variables, CASES);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).not.toBe("");
  expect(message).not.toContain(ANTHROPIC_KEY);
  expect(message).not.toContain(OPENROUTER_KEY);
  return message;
}

describe("readChatEvalSettings: the grader", () => {
  it("reads a local grader at WARDEN_EVAL_LOCAL_URL, beside the Judge eval's settings", () => {
    expect(readChatEvalSettings(env(), CASES)).toEqual({
      models: [{ provider: "local", model: "qwen3.8:27b", url: URL }],
      grader: { provider: "local", model: "qwen3.8:27b", url: URL },
      resultsFile: "/tmp/results.jsonl",
      split: "all",
      caseNames: undefined,
    });
  });

  it.each([
    ["missing", { WARDEN_EVAL_GRADER: undefined }, /^set WARDEN_EVAL_GRADER to the grader/],
    ["empty", { WARDEN_EVAL_GRADER: " " }, /^WARDEN_EVAL_GRADER is empty/],
    [
      "an unknown form",
      { WARDEN_EVAL_GRADER: "sonnet" },
      /^WARDEN_EVAL_GRADER is "sonnet", not local:<model> or/,
    ],
    [
      "local: with no model",
      { WARDEN_EVAL_GRADER: "local:" },
      /^WARDEN_EVAL_GRADER is "local:", not/,
    ],
    [
      "local: with no WARDEN_EVAL_LOCAL_URL",
      {
        WARDEN_EVAL_LOCAL_MODELS: undefined,
        WARDEN_EVAL_OPENROUTER_MODELS: "openai/gpt-oss-120b",
        OPENROUTER_API_KEY: OPENROUTER_KEY,
        WARDEN_EVAL_LOCAL_URL: undefined,
      },
      /^WARDEN_EVAL_GRADER names a local grader, which needs WARDEN_EVAL_LOCAL_URL/,
    ],
    [
      "a paid Anthropic grader with neither key",
      { WARDEN_EVAL_GRADER: "anthropic/claude-sonnet-5.5" },
      /^WARDEN_EVAL_GRADER names anthropic\/claude-sonnet-5.5, which needs WARDEN_EVAL_ANTHROPIC_API_KEY or OPENROUTER_API_KEY$/,
    ],
    [
      "another paid grader with only the Anthropic key",
      { WARDEN_EVAL_GRADER: "openai/gpt-6-luna", WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY },
      /^WARDEN_EVAL_GRADER names openai\/gpt-6-luna, which needs OPENROUTER_API_KEY$/,
    ],
  ])("stops at a grader %s, naming the variable", (_row, extra, message) => {
    expect(thrown(env(extra))).toMatch(message);
  });

  it.each([
    [
      "Anthropic's API with WARDEN_EVAL_ANTHROPIC_API_KEY",
      { WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENROUTER_API_KEY: OPENROUTER_KEY },
      { provider: "anthropic", model: "anthropic/claude-sonnet-5.5", apiKey: ANTHROPIC_KEY },
    ],
    [
      "OpenRouter without it",
      { OPENROUTER_API_KEY: OPENROUTER_KEY },
      { provider: "openrouter", model: "anthropic/claude-sonnet-5.5", apiKey: OPENROUTER_KEY },
    ],
  ])("sends a paid Anthropic grader to %s", (_row, keys, grader) => {
    const read = readChatEvalSettings(
      env({ WARDEN_EVAL_GRADER: "anthropic/claude-sonnet-5.5", ...keys }),
      CASES,
    );
    expect(read.grader).toEqual(grader);
  });
});

describe("readGraderSetting: the grader alone, for the grader check", () => {
  it("reads the grader with no answer model or results file", () => {
    expect(
      readGraderSetting({
        WARDEN_EVAL_GRADER: "anthropic/claude-sonnet-5.5",
        WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
      }),
    ).toEqual({
      provider: "anthropic",
      model: "anthropic/claude-sonnet-5.5",
      apiKey: ANTHROPIC_KEY,
    });
  });

  it("names the key variables a paid grader needs, and no key", () => {
    expect(() => readGraderSetting({ WARDEN_EVAL_GRADER: "anthropic/claude-sonnet-5.5" })).toThrow(
      "WARDEN_EVAL_GRADER names anthropic/claude-sonnet-5.5, which needs WARDEN_EVAL_ANTHROPIC_API_KEY or OPENROUTER_API_KEY",
    );
  });
});

describe("readChatEvalSettings: which key each paid model's calls use", () => {
  const paid = (keys: Record<string, string | undefined>) =>
    env({
      WARDEN_EVAL_LOCAL_MODELS: undefined,
      WARDEN_EVAL_OPENROUTER_MODELS: "anthropic/claude-haiku-5.5,openai/gpt-oss-120b",
      ...keys,
    });

  it("sends an anthropic/ model to Anthropic with WARDEN_EVAL_ANTHROPIC_API_KEY, and every other paid model to OpenRouter", () => {
    expect(
      readChatEvalSettings(
        paid({ WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENROUTER_API_KEY: OPENROUTER_KEY }),
        CASES,
      ).models,
    ).toEqual([
      { provider: "anthropic", model: "anthropic/claude-haiku-5.5", apiKey: ANTHROPIC_KEY },
      { provider: "openrouter", model: "openai/gpt-oss-120b", apiKey: OPENROUTER_KEY },
    ]);
  });

  it("sends an anthropic/ model to OpenRouter when WARDEN_EVAL_ANTHROPIC_API_KEY is unset", () => {
    expect(
      readChatEvalSettings(paid({ OPENROUTER_API_KEY: OPENROUTER_KEY }), CASES).models,
    ).toEqual([
      { provider: "openrouter", model: "anthropic/claude-haiku-5.5", apiKey: OPENROUTER_KEY },
      { provider: "openrouter", model: "openai/gpt-oss-120b", apiKey: OPENROUTER_KEY },
    ]);
  });

  it("never reads the general ANTHROPIC_API_KEY: with only it set, an anthropic/ model goes to OpenRouter", () => {
    expect(
      readChatEvalSettings(
        paid({ ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENROUTER_API_KEY: OPENROUTER_KEY }),
        CASES,
      ).models,
    ).toEqual([
      { provider: "openrouter", model: "anthropic/claude-haiku-5.5", apiKey: OPENROUTER_KEY },
      { provider: "openrouter", model: "openai/gpt-oss-120b", apiKey: OPENROUTER_KEY },
    ]);
  });

  it("needs no OpenRouter key when every paid model goes to Anthropic", () => {
    const read = readChatEvalSettings(
      paid({
        WARDEN_EVAL_OPENROUTER_MODELS: "anthropic/claude-haiku-5.5",
        WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
      }),
      CASES,
    );
    expect(read.models).toEqual([
      { provider: "anthropic", model: "anthropic/claude-haiku-5.5", apiKey: ANTHROPIC_KEY },
    ]);
  });

  it.each([
    [
      "neither key",
      {},
      /^WARDEN_EVAL_OPENROUTER_MODELS names anthropic\/claude-haiku-5.5, which needs WARDEN_EVAL_ANTHROPIC_API_KEY or OPENROUTER_API_KEY$/,
    ],
    [
      "only the Anthropic key, for a model only OpenRouter serves",
      { WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY },
      /^WARDEN_EVAL_OPENROUTER_MODELS names openai\/gpt-oss-120b, which needs OPENROUTER_API_KEY$/,
    ],
  ])("stops with %s, naming the key variable", (_row, keys, message) => {
    expect(thrown(paid(keys))).toMatch(message);
  });
});
