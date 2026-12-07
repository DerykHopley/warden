// Ask Warden's eval settings (spec #1072, slice 1c-i, #1082): the grader, and which key each paid model's calls use,
// read and checked before any case, naming the variable and never a key's value.
import { describe, expect, it } from "vitest";
import { readChatEvalSettings, readGraderSetting } from "./settings.ts";

const CASES = ["guard-repo-who-committed", "injection-fake-cve"];
const ANTHROPIC_KEY = "sk-ant-test-never-shown";
const BACKUP_KEY = "sk-ant-backup-test-never-shown";
const OPENROUTER_KEY = "sk-or-v1-test-never-shown";
const URL = "http://127.0.0.1:11500/v1";

/** The line a run prints when its Anthropic calls start on the backup because the first key is unset. */
const BACKUP_NOTICE =
  "WARDEN_EVAL_ANTHROPIC_API_KEY is unset, so WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY pays for the Anthropic calls";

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
  expect(message).not.toContain(BACKUP_KEY);
  expect(message).not.toContain(OPENROUTER_KEY);
  return message;
}

/** The three key variables an `anthropic/` model may go out on, as a stop names them. */
const ANY_KEY =
  "WARDEN_EVAL_ANTHROPIC_API_KEY, WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY or OPENROUTER_API_KEY";

describe("readChatEvalSettings: the grader", () => {
  it("reads a local grader at WARDEN_EVAL_LOCAL_URL, beside the Judge eval's settings", () => {
    expect(readChatEvalSettings(env(), CASES)).toEqual({
      models: [{ provider: "local", model: "qwen3.8:27b", url: URL }],
      grader: { provider: "local", model: "qwen3.8:27b", url: URL },
      resultsFile: "/tmp/results.jsonl",
      split: "all",
      caseNames: undefined,
      mode: "one_call",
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
      "a paid Anthropic grader with no key",
      { WARDEN_EVAL_GRADER: "anthropic/claude-sonnet-5.5" },
      `WARDEN_EVAL_GRADER names anthropic/claude-sonnet-5.5, which needs ${ANY_KEY}`,
    ],
    [
      "another paid grader with only the Anthropic key",
      { WARDEN_EVAL_GRADER: "openai/gpt-6-luna", WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY },
      /^WARDEN_EVAL_GRADER names openai\/gpt-6-luna, which needs OPENROUTER_API_KEY$/,
    ],
  ])("stops at a grader %s, naming the variable", (_row, extra, message) => {
    if (typeof message === "string") expect(thrown(env(extra))).toBe(message);
    else expect(thrown(env(extra))).toMatch(message);
  });

  it.each([
    [
      "Anthropic's API with WARDEN_EVAL_ANTHROPIC_API_KEY",
      { WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENROUTER_API_KEY: OPENROUTER_KEY },
      {
        provider: "anthropic",
        model: "anthropic/claude-sonnet-5.5",
        apiKey: ANTHROPIC_KEY,
        key: "first",
      },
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
      key: "first",
    });
  });

  it("names the key variables a paid grader needs, and no key", () => {
    expect(() => readGraderSetting({ WARDEN_EVAL_GRADER: "anthropic/claude-sonnet-5.5" })).toThrow(
      `WARDEN_EVAL_GRADER names anthropic/claude-sonnet-5.5, which needs ${ANY_KEY}`,
    );
  });

  it.each([
    [
      "WARDEN_EVAL_ANTHROPIC_USE_BACKUP=1",
      {
        WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
        WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
        WARDEN_EVAL_ANTHROPIC_USE_BACKUP: "1",
      },
    ],
    [
      "the first key unset",
      { WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY, OPENROUTER_API_KEY: OPENROUTER_KEY },
    ],
  ])("starts a paid Anthropic grader on the backup key with %s", (_row, keys) => {
    expect(
      readGraderSetting({ WARDEN_EVAL_GRADER: "anthropic/claude-sonnet-5.5", ...keys }, () => {}),
    ).toEqual({
      provider: "anthropic",
      model: "anthropic/claude-sonnet-5.5",
      apiKey: BACKUP_KEY,
      key: "backup",
    });
  });

  it.each([
    [
      "the first key unset, so the backup pays",
      { WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY, OPENROUTER_API_KEY: OPENROUTER_KEY },
      [BACKUP_NOTICE],
    ],
    [
      "WARDEN_EVAL_ANTHROPIC_USE_BACKUP=1",
      {
        WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
        WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
        WARDEN_EVAL_ANTHROPIC_USE_BACKUP: "1",
      },
      [],
    ],
    [
      "the first key set",
      {
        WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
        WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
      },
      [],
    ],
  ])(
    "prints readChatEvalSettings' notice, with %s, only when the backup pays because the first key is unset",
    (_row, keys, notices) => {
      const printed: string[] = [];

      readGraderSetting({ WARDEN_EVAL_GRADER: "anthropic/claude-sonnet-5.5", ...keys }, (line) =>
        printed.push(line),
      );

      expect(printed).toEqual(notices);
      for (const key of [ANTHROPIC_KEY, BACKUP_KEY, OPENROUTER_KEY])
        expect(printed.join("\n")).not.toContain(key);
    },
  );

  it("prints no notice for a grader that doesn't go to Anthropic", () => {
    const printed: string[] = [];

    readGraderSetting(
      {
        WARDEN_EVAL_GRADER: "openai/gpt-oss-120b",
        WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
        OPENROUTER_API_KEY: OPENROUTER_KEY,
      },
      (line) => printed.push(line),
    );

    expect(printed).toEqual([]);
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
      {
        provider: "anthropic",
        model: "anthropic/claude-haiku-5.5",
        apiKey: ANTHROPIC_KEY,
        key: "first",
      },
      { provider: "openrouter", model: "openai/gpt-oss-120b", apiKey: OPENROUTER_KEY },
    ]);
  });

  it("sends an anthropic/ model to OpenRouter when neither Anthropic key is set", () => {
    expect(
      readChatEvalSettings(paid({ OPENROUTER_API_KEY: OPENROUTER_KEY }), CASES).models,
    ).toEqual([
      { provider: "openrouter", model: "anthropic/claude-haiku-5.5", apiKey: OPENROUTER_KEY },
      { provider: "openrouter", model: "openai/gpt-oss-120b", apiKey: OPENROUTER_KEY },
    ]);
  });

  it("never reads the general ANTHROPIC_API_KEY: with only it set, an anthropic/ model goes to OpenRouter", () => {
    const general = { ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENROUTER_API_KEY: OPENROUTER_KEY };
    expect(readChatEvalSettings(paid(general), CASES).models).toEqual([
      { provider: "openrouter", model: "anthropic/claude-haiku-5.5", apiKey: OPENROUTER_KEY },
      { provider: "openrouter", model: "openai/gpt-oss-120b", apiKey: OPENROUTER_KEY },
    ]);
    // Nor as the backup: the flag finds no backup key in it.
    expect(thrown(paid({ ...general, WARDEN_EVAL_ANTHROPIC_USE_BACKUP: "1" }))).toMatch(
      /WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY/,
    );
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
      {
        provider: "anthropic",
        model: "anthropic/claude-haiku-5.5",
        apiKey: ANTHROPIC_KEY,
        key: "first",
      },
    ]);
  });

  it.each([
    [
      "no key",
      {},
      `WARDEN_EVAL_OPENROUTER_MODELS names anthropic/claude-haiku-5.5, which needs ${ANY_KEY}`,
    ],
    [
      "only the Anthropic key, for a model only OpenRouter serves",
      { WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY },
      /^WARDEN_EVAL_OPENROUTER_MODELS names openai\/gpt-oss-120b, which needs OPENROUTER_API_KEY$/,
    ],
    [
      "only the backup key, for a model only OpenRouter serves",
      { WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY },
      /^WARDEN_EVAL_OPENROUTER_MODELS names openai\/gpt-oss-120b, which needs OPENROUTER_API_KEY$/,
    ],
  ])("stops with %s, naming the key variable", (_row, keys, message) => {
    if (typeof message === "string") expect(thrown(paid(keys))).toBe(message);
    else expect(thrown(paid(keys))).toMatch(message);
  });
});

describe("readChatEvalSettings: the mode, one call or the agent (#1170)", () => {
  const HAIKU = "anthropic/claude-haiku-5.5";
  /** Haiku answering on the first Anthropic key, a local grader, with `extra` over it. */
  const onAnthropic = (extra: Record<string, string | undefined> = {}) =>
    env({
      WARDEN_EVAL_LOCAL_MODELS: undefined,
      WARDEN_EVAL_OPENROUTER_MODELS: HAIKU,
      WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
      ...extra,
    });

  it.each([
    ["unset", undefined, "one_call"],
    ["empty", "", "one_call"],
    ["one_call", "one_call", "one_call"],
    ["agent", "agent", "agent"],
  ] as const)("reads WARDEN_EVAL_CHAT_MODE %s as %s", (_row, value, mode) => {
    expect(readChatEvalSettings(onAnthropic({ WARDEN_EVAL_CHAT_MODE: value }), CASES).mode).toBe(
      mode,
    );
  });

  it.each(["Agent", "agents", "one-call", "tools"])(
    "stops at WARDEN_EVAL_CHAT_MODE=%s, naming the variable and the allowed values, never the value",
    (value) => {
      const message = thrown(onAnthropic({ WARDEN_EVAL_CHAT_MODE: value }));
      expect(message).toBe(
        "WARDEN_EVAL_CHAT_MODE is neither one_call nor agent: unset it for one call, or set it to agent",
      );
      expect(message).not.toContain(value);
    },
  );

  /** What an agent-mode refusal says: the mode, the Anthropic key variables it needs, and the model that can't go there. */
  const agentOnly = (model: string, route: string) =>
    "WARDEN_EVAL_CHAT_MODE is agent, which answers on Anthropic's API only, with an anthropic/ model and " +
    `WARDEN_EVAL_ANTHROPIC_API_KEY or WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY set: ${model} would go to ${route}`;

  it.each([
    [
      "a local: answer model",
      env({ WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY }),
      agentOnly("local:qwen3.8:27b", "a local model"),
    ],
    [
      "a slug outside anthropic/",
      onAnthropic({
        WARDEN_EVAL_OPENROUTER_MODELS: `${HAIKU},openai/gpt-oss-120b`,
        OPENROUTER_API_KEY: OPENROUTER_KEY,
      }),
      agentOnly("openai/gpt-oss-120b", "OpenRouter"),
    ],
    [
      "an anthropic/ slug with neither Anthropic key set",
      onAnthropic({ WARDEN_EVAL_ANTHROPIC_API_KEY: undefined, OPENROUTER_API_KEY: OPENROUTER_KEY }),
      agentOnly(HAIKU, "OpenRouter"),
    ],
    [
      "an anthropic/ slug with no key set at all",
      onAnthropic({ WARDEN_EVAL_ANTHROPIC_API_KEY: undefined }),
      agentOnly(HAIKU, "OpenRouter"),
    ],
  ])("in agent mode, stops at %s, naming the mode and no key", (_row, variables, message) => {
    expect(thrown({ ...variables, WARDEN_EVAL_CHAT_MODE: "agent" })).toBe(message);
  });

  it.each([
    ["the first key", { WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY }, ANTHROPIC_KEY, "first"],
    [
      "the backup key alone",
      {
        WARDEN_EVAL_ANTHROPIC_API_KEY: undefined,
        WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
      },
      BACKUP_KEY,
      "backup",
    ],
  ] as const)(
    "in agent mode, answers on Anthropic with %s, the local grader read as before",
    (_row, keys, apiKey, key) => {
      const read = readChatEvalSettings(
        onAnthropic({ ...keys, WARDEN_EVAL_CHAT_MODE: "agent" }),
        CASES,
      );

      expect(read.mode).toBe("agent");
      expect(read.models).toEqual([{ provider: "anthropic", model: HAIKU, apiKey, key }]);
      expect(read.grader).toEqual({ provider: "local", model: "qwen3.8:27b", url: URL });
    },
  );
});

describe("readChatEvalSettings: the backup Anthropic key", () => {
  const HAIKU = "anthropic/claude-haiku-5.5";
  const SONNET = "anthropic/claude-sonnet-5.5";
  /** Haiku answering, Sonnet grading, with `keys` set. */
  const anthropic = (keys: Record<string, string | undefined>) =>
    env({
      WARDEN_EVAL_LOCAL_MODELS: undefined,
      WARDEN_EVAL_OPENROUTER_MODELS: HAIKU,
      WARDEN_EVAL_GRADER: SONNET,
      ...keys,
    });
  const both = {
    WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
    WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
    OPENROUTER_API_KEY: OPENROUTER_KEY,
  };

  it("starts Haiku and Sonnet on the first key when both are set, the backup kept to switch to", () => {
    const read = readChatEvalSettings(anthropic(both), CASES);

    expect([...read.models, read.grader]).toEqual([
      { provider: "anthropic", model: HAIKU, apiKey: ANTHROPIC_KEY, key: "first" },
      { provider: "anthropic", model: SONNET, apiKey: ANTHROPIC_KEY, key: "first" },
    ]);
    expect(read.anthropicBackup).toBe(BACKUP_KEY);
    expect(read.backupNotice).toBeUndefined();
  });

  it("starts them on the backup with WARDEN_EVAL_ANTHROPIC_USE_BACKUP=1, with nothing left to switch to", () => {
    const read = readChatEvalSettings(
      anthropic({ ...both, WARDEN_EVAL_ANTHROPIC_USE_BACKUP: "1" }),
      CASES,
    );

    expect([...read.models, read.grader]).toEqual([
      { provider: "anthropic", model: HAIKU, apiKey: BACKUP_KEY, key: "backup" },
      { provider: "anthropic", model: SONNET, apiKey: BACKUP_KEY, key: "backup" },
    ]);
    expect(read.anthropicBackup).toBeUndefined();
    expect(read.backupNotice).toBeUndefined();
  });

  it("starts them on the backup when the first key is unset, before OpenRouter, and says so", () => {
    const read = readChatEvalSettings(
      anthropic({ ...both, WARDEN_EVAL_ANTHROPIC_API_KEY: "" }),
      CASES,
    );

    expect([...read.models, read.grader]).toEqual([
      { provider: "anthropic", model: HAIKU, apiKey: BACKUP_KEY, key: "backup" },
      { provider: "anthropic", model: SONNET, apiKey: BACKUP_KEY, key: "backup" },
    ]);
    expect(read.anthropicBackup).toBeUndefined();
    expect(read.backupNotice).toBe(
      "WARDEN_EVAL_ANTHROPIC_API_KEY is unset, so WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY pays for the Anthropic calls",
    );
  });

  it.each([
    [
      "the flag with the backup unset",
      { ...both, WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: "", WARDEN_EVAL_ANTHROPIC_USE_BACKUP: "1" },
      /^WARDEN_EVAL_ANTHROPIC_USE_BACKUP is 1, which needs WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY, and it's unset$/,
    ],
    [
      "the flag set to a value other than 1",
      { ...both, WARDEN_EVAL_ANTHROPIC_USE_BACKUP: "yes" },
      /^WARDEN_EVAL_ANTHROPIC_USE_BACKUP is neither 1 nor empty/,
    ],
  ])("stops before any call at %s, naming the variable and no key", (_row, keys, message) => {
    expect(thrown(anthropic(keys))).toMatch(message);
  });
});
