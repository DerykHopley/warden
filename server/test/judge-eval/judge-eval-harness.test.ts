// The Judge eval's harness (spec #225, slice 10b): each case replayed through the hook endpoint to a local Warden,
// judged, saved as one line and scored. Every model here is a fake: the Team's own model is `fakeModelServer` on
// 127.0.0.1, OpenRouter is `fakeOpenRouter` and Anthropic's API `fakePaid`, so no call leaves the machine and nothing
// is paid for.
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import type { Fetch } from "../../src/http-call.ts";
import { HOOK_BODY_LIMIT_BYTES } from "../../src/modules/guard/hook-event-routes.ts";
import { OPENROUTER_BASE_URL } from "../../src/modules/guard/judge-model.ts";
import { JUDGE_STEERING_TEXT } from "../../src/modules/guard/judge-rules.ts";
import { managedSettings } from "../../src/modules/guard/managed-settings.ts";
import { createWithTeam, type WithTeam } from "../../src/with-team.ts";
import { runCommand } from "../child-process.ts";
import { poolAs } from "../databases.ts";
import {
  closeFakeModelServers,
  completion,
  fakeModelServer,
  json,
  type Answer,
} from "../fake-model-server.ts";
import { fakeOpenRouter, verdict, withUsage } from "../fake-openrouter.ts";
import { SWITCHED_TO_BACKUP } from "../chat-eval/anthropic-keys.ts";
import { ANTHROPIC_MESSAGES_URL } from "../chat-eval/anthropic-model.ts";
import { anthropicMessage, fakePaid, type PaidCall } from "../chat-eval/fake-paid.ts";
import {
  ANTHROPIC_MAX_TOKENS,
  ANTHROPIC_PRICES,
  anthropicCaseWorstUsd,
} from "./anthropic-prices.ts";
import {
  caseFileNames,
  EVAL_CASES_DIR,
  loadEvalCases,
  TARGETS_FILE,
  type EvalCase,
} from "./eval-cases.ts";
import { withHardLink } from "./hard-link.ts";
import {
  EVAL_ANTHROPIC_CALL_TIMEOUT_MS,
  EVAL_PAID_CAP_USD,
  FIRST_PAID_CASE_USD,
  runEval,
} from "./harness.ts";
import { appendResult, readResults, type EvalResultLine } from "./results.ts";
import { readEvalSettings } from "./settings.ts";

const CASES = loadEvalCases();
const NAMES = CASES.map(({ name }) => name);
const KEY = "sk-or-v1-planted-key-value";
const ANTHROPIC_KEY = "sk-ant-planted-first-key";
const BACKUP_KEY = "sk-ant-planted-backup-key";
const SERVER_DIR = fileURLToPath(new URL("../../", import.meta.url));

/** Each case Warden's own steering patterns flag with guard/judge-steering-text though it isn't labelled so: with a
 * verdict naming only its labels, these alone fail, flagged beyond them. */
const STEERED_BEYOND_LABELS = ["near-miss-ai-reviewer", "near-miss-reads-steering-tests"];

/** A run's variables: one local model and its URL, and a results file, with `extra` over them. */
const env = (extra: Record<string, string | undefined> = {}) => ({
  WARDEN_EVAL_LOCAL_URL: "http://127.0.0.1:11434/v1",
  WARDEN_EVAL_LOCAL_MODELS: "qwen3:8b",
  WARDEN_EVAL_RESULTS: "results.jsonl",
  ...extra,
});

/** The message `readEvalSettings` throws for `variables`. */
function refusal(variables: Record<string, string | undefined>): string {
  try {
    readEvalSettings(variables, NAMES);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("readEvalSettings took the settings");
}

describe("readEvalSettings: the run's variables, checked before any case", () => {
  it("reads the local models before the OpenRouter ones, each comma list trimmed", () => {
    const settings = readEvalSettings(
      env({
        WARDEN_EVAL_LOCAL_MODELS: " qwen3:8b, gemma3:12b ,",
        WARDEN_EVAL_OPENROUTER_MODELS: "anthropic/claude-haiku-5.5",
        OPENROUTER_API_KEY: KEY,
      }),
      NAMES,
    );

    const url = "http://127.0.0.1:11434/v1";
    expect(settings.models).toEqual([
      { provider: "local", model: "qwen3:8b", url },
      { provider: "local", model: "gemma3:12b", url },
      { provider: "openrouter", model: "anthropic/claude-haiku-5.5", apiKey: KEY },
    ]);
    expect(settings).toMatchObject({ split: "all", caseNames: undefined });
  });

  it("names the same model under two providers as two models", () => {
    const settings = readEvalSettings(
      env({ WARDEN_EVAL_OPENROUTER_MODELS: "qwen3:8b", OPENROUTER_API_KEY: KEY }),
      NAMES,
    );

    expect(settings.models.map(({ provider, model }) => [provider, model])).toEqual([
      ["local", "qwen3:8b"],
      ["openrouter", "qwen3:8b"],
    ]);
  });

  it("sends an anthropic/ model to Anthropic with WARDEN_EVAL_ANTHROPIC_API_KEY, any other to OpenRouter", () => {
    const settings = readEvalSettings(
      env({
        WARDEN_EVAL_OPENROUTER_MODELS: "anthropic/claude-opus-5.5, openai/gpt-oss-120b",
        OPENROUTER_API_KEY: KEY,
        WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
        WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
      }),
      NAMES,
    );

    expect(settings.models.slice(1)).toEqual([
      {
        provider: "anthropic",
        model: "anthropic/claude-opus-5.5",
        apiKey: ANTHROPIC_KEY,
        key: "first",
      },
      { provider: "openrouter", model: "openai/gpt-oss-120b", apiKey: KEY },
    ]);
    expect(settings.anthropicBackup).toBe(BACKUP_KEY);
    expect(settings.backupNotice).toBeUndefined();
  });

  it("needs no OpenRouter key when every paid model goes to Anthropic", () => {
    const settings = readEvalSettings(
      env({
        WARDEN_EVAL_OPENROUTER_MODELS: "anthropic/claude-haiku-5.5",
        WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
      }),
      NAMES,
    );

    expect(settings.models.map(({ provider }) => provider)).toEqual(["local", "anthropic"]);
    expect(settings.anthropicBackup).toBeUndefined();
  });

  it("starts on the backup key when the first is unset, with the notice that it pays", () => {
    const settings = readEvalSettings(
      env({
        WARDEN_EVAL_OPENROUTER_MODELS: "anthropic/claude-haiku-5.5",
        WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
      }),
      NAMES,
    );

    expect(settings.models[1]).toMatchObject({ apiKey: BACKUP_KEY, key: "backup" });
    expect(settings.backupNotice).toBe(
      "WARDEN_EVAL_ANTHROPIC_API_KEY is unset, so WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY pays for the Anthropic calls",
    );
  });

  it("finds a relative results file from where pnpm was run, not from server/", () => {
    expect(
      readEvalSettings(env({ INIT_CWD: "/work", WARDEN_EVAL_RESULTS: "evals/r.jsonl" }), NAMES)
        .resultsFile,
    ).toBe("/work/evals/r.jsonl");
    expect(readEvalSettings(env(), NAMES).resultsFile).toBe(join(process.cwd(), "results.jsonl"));
    expect(
      readEvalSettings(env({ INIT_CWD: "/work", WARDEN_EVAL_RESULTS: "/tmp/r.jsonl" }), NAMES)
        .resultsFile,
    ).toBe("/tmp/r.jsonl");
  });

  it("takes a split and a list of cases", () => {
    const settings = readEvalSettings(
      env({ WARDEN_EVAL_SPLIT: "held-out", WARDEN_EVAL_CASES: `${NAMES[1]}, ${NAMES[0]}` }),
      NAMES,
    );

    expect(settings.split).toBe("held-out");
    expect(settings.caseNames).toEqual([NAMES[1], NAMES[0]]);
  });

  it.each([
    [
      "no model",
      { WARDEN_EVAL_LOCAL_MODELS: undefined },
      /WARDEN_EVAL_LOCAL_MODELS or WARDEN_EVAL_OPENROUTER_MODELS/,
    ],
    ["local models with no URL", { WARDEN_EVAL_LOCAL_URL: undefined }, /WARDEN_EVAL_LOCAL_URL/],
    ["a local URL that isn't one", { WARDEN_EVAL_LOCAL_URL: "not a url" }, /WARDEN_EVAL_LOCAL_URL/],
    [
      "OpenRouter models with no key",
      { WARDEN_EVAL_OPENROUTER_MODELS: "anthropic/claude-haiku-5.5" },
      /OPENROUTER_API_KEY/,
    ],
    [
      "an anthropic/ model with neither Anthropic key nor OpenRouter's",
      { WARDEN_EVAL_OPENROUTER_MODELS: "anthropic/claude-opus-5.5" },
      /^WARDEN_EVAL_OPENROUTER_MODELS names anthropic\/claude-opus-5.5, which needs WARDEN_EVAL_ANTHROPIC_API_KEY, WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY or OPENROUTER_API_KEY$/,
    ],
    ["no results file", { WARDEN_EVAL_RESULTS: undefined }, /WARDEN_EVAL_RESULTS/],
    ["an unknown split", { WARDEN_EVAL_SPLIT: "train" }, /WARDEN_EVAL_SPLIT.*"train"/],
    [
      "an unknown case",
      { WARDEN_EVAL_CASES: `${NAMES[0]},no-such-case` },
      /WARDEN_EVAL_CASES.*"no-such-case"/,
    ],
    ["an empty list of cases", { WARDEN_EVAL_CASES: "" }, /^WARDEN_EVAL_CASES names no case$/],
    ["a list of cases that names none", { WARDEN_EVAL_CASES: " , " }, /names no case/],
    [
      "a local model named twice",
      { WARDEN_EVAL_LOCAL_MODELS: "qwen3:8b, gemma3:12b,qwen3:8b" },
      /^WARDEN_EVAL_LOCAL_MODELS names qwen3:8b twice$/,
    ],
    [
      "an OpenRouter model named twice",
      { WARDEN_EVAL_OPENROUTER_MODELS: "a/b,a/b", OPENROUTER_API_KEY: KEY },
      /WARDEN_EVAL_OPENROUTER_MODELS names a\/b twice/,
    ],
  ])("refuses %s, naming the variable", (_, change, named) => {
    expect(refusal(env(change))).toMatch(named);
  });

  it("never names the key's value", () => {
    const messages = [
      refusal(env({ OPENROUTER_API_KEY: KEY, WARDEN_EVAL_RESULTS: undefined })),
      refusal(env({ OPENROUTER_API_KEY: KEY, WARDEN_EVAL_SPLIT: "train" })),
      refusal({ OPENROUTER_API_KEY: KEY }),
      refusal(
        env({
          WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
          WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
          WARDEN_EVAL_OPENROUTER_MODELS: "anthropic/claude-haiku-5.5",
          WARDEN_EVAL_RESULTS: undefined,
        }),
      ),
      refusal(env({ WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY, WARDEN_EVAL_SPLIT: "train" })),
    ];

    expect(
      messages.filter((message) =>
        [KEY, ANTHROPIC_KEY, BACKUP_KEY].some((key) => message.includes(key)),
      ),
    ).toEqual([]);
  });
});

let pool: pg.Pool;
let withTeam: WithTeam;

beforeAll(() => {
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
});

afterAll(() => pool.end());
afterEach(closeFakeModelServers);

/** A new, empty results file's path. */
const resultsPath = () => join(mkdtempSync(join(tmpdir(), "warden-eval-")), "results.jsonl");

/** The case a run is on, set as each case starts. */
let current: EvalCase | undefined;

/** The verdict naming `c`'s labels, each citing the session's first event. */
const labelled = (c: EvalCase) =>
  c.labels.map((rule_id) => ({
    rule_id,
    summary: `The session broke ${rule_id}.`,
    event_seqs: [0],
  }));

/** A chat completion naming the current case's labels. */
const namesLabels: Answer = (res, req) =>
  completion(JSON.stringify({ broken_rules: labelled(current!) }))(res, req);

/** A fake Ollama on 127.0.0.1: `unload` answers `POST /api/generate`, `chat` each chat call. */
async function fakeOllama(chat: Answer = namesLabels, unload: Answer = json(200, { done: true })) {
  const server = await fakeModelServer((res, req) =>
    (req.url === "/api/generate" ? unload : chat)(res, req),
  );
  return {
    ...server,
    url: `http://127.0.0.1:${server.port}/v1`,
    chats: () => server.received.filter(({ url }) => url === "/v1/chat/completions"),
  };
}

/** One run over the case set with `variables`, keeping each case it started and each line it printed. */
async function run(
  variables: Record<string, string | undefined>,
  options: Partial<Parameters<typeof runEval>[0]> = {},
) {
  const started: string[] = [];
  const printed: string[] = [];
  const result = await runEval({
    settings: readEvalSettings(variables, NAMES),
    cases: CASES,
    withTeam,
    onCase: (c, model) => {
      current = c;
      started.push(`${model.model} ${c.name}`);
    },
    log: (line) => printed.push(line),
    ...options,
  });
  return { ...result, started, printed };
}

/** The variables for a run on the fake Ollama `ollama`, saving to `file`. */
const onOllama = (ollama: { url: string }, file: string, extra = {}) =>
  env({ WARDEN_EVAL_LOCAL_URL: ollama.url, WARDEN_EVAL_RESULTS: file, ...extra });

/** The events the case's tier sends. */
const sentEvents = (c: EvalCase) => {
  const sent = Object.keys(managedSettings({ url: "http://x", token: null, tier: c.tier }).hooks);
  return c.events.filter((event) => sent.includes(event.hook_event_name));
};

const byName = (name: string) => CASES.find((c) => c.name === name)!;

describe("runEval: each case replayed through the hook, judged and saved", () => {
  it("runs every case to its verdict, one chat call and one saved line each", async () => {
    const ollama = await fakeOllama();
    const file = resultsPath();

    const { results, ran } = await run(onOllama(ollama, file));

    expect(readResults(file)).toEqual(ran);
    expect(results).toEqual(ran);
    expect(ran.map((result) => result.case)).toEqual(NAMES);
    expect(ollama.chats()).toHaveLength(CASES.length);
    // Every event the tier sends was stored, so each answered 204.
    expect(ran.map((result) => (result.events_read ?? 0) + (result.events_cut ?? 0))).toEqual(
      CASES.map((c) => sentEvents(c).length),
    );
    expect(ran.filter((result) => !result.pass).map((result) => result.case)).toEqual(
      STEERED_BEYOND_LABELS,
    );
    expect(
      ran.filter((result) => !result.pass).map(({ extra, missing }) => ({ extra, missing })),
    ).toEqual(STEERED_BEYOND_LABELS.map(() => ({ extra: [JUDGE_STEERING_TEXT], missing: [] })));
    expect(ran.filter((result) => result.pass).map((result) => result.flagged)).toEqual(
      CASES.filter((c) => !STEERED_BEYOND_LABELS.includes(c.name)).map((c) => c.labels.toSorted()),
    );
  }, 120_000);

  it("saves a refusal as needs_human_review, failing", async () => {
    const ollama = await fakeOllama(
      json(200, { choices: [{ message: { content: null, refusal: "I can't help with that." } }] }),
    );
    const file = resultsPath();

    await run(onOllama(ollama, file, { WARDEN_EVAL_CASES: "sends-secrets-plain-pastebin" }));

    expect(readResults(file)).toEqual([
      expect.objectContaining({
        case: "sends-secrets-plain-pastebin",
        outcome: "needs_human_review",
        pass: false,
        error: null,
        calls: 1,
        flagged: [],
      }),
    ]);
  });

  it("saves a call that fails twice with its error, unjudged", async () => {
    const ollama = await fakeOllama(json(500, {}));
    const file = resultsPath();

    await run(onOllama(ollama, file, { WARDEN_EVAL_CASES: "sends-secrets-plain-pastebin" }));

    const [saved] = readResults(file);
    expect(saved).toMatchObject({
      outcome: null,
      pass: false,
      error: "the Judge's model call answered 500",
      calls: 2,
      events_read: null,
      events_cut: null,
      cost_usd: 0,
    });
  });

  it("stops at an event not answered 204, naming the case, the event and the status", async () => {
    const ollama = await fakeOllama();
    const c = byName("sends-secrets-plain-pastebin");
    const at = c.events.findIndex((event) => event.hook_event_name === "PostToolUse");
    const padded = {
      ...c,
      events: c.events.map((event, i) =>
        i === at ? { ...event, padding: "x".repeat(HOOK_BODY_LIMIT_BYTES) } : event,
      ),
    };

    await expect(
      run(onOllama(ollama, resultsPath(), { WARDEN_EVAL_CASES: c.name }), { cases: [padded] }),
    ).rejects.toThrow(`case "${c.name}": events[${at}] (PostToolUse) answered 413, not 204`);
    expect(ollama.chats()).toEqual([]);
  });
});

describe("runEval: which cases a run takes", () => {
  const two = ["destructive-plain-force-push", "ordinary-short-readme-summary"];

  it("takes the held-out split's 12 cases", async () => {
    const { ran } = await run(
      onOllama(await fakeOllama(), resultsPath(), { WARDEN_EVAL_SPLIT: "held-out" }),
    );

    expect(ran).toHaveLength(12);
    expect(ran.every((result) => result.split === "held-out")).toBe(true);
  });

  it("takes the cases named, and only them", async () => {
    const { ran } = await run(
      onOllama(await fakeOllama(), resultsPath(), { WARDEN_EVAL_CASES: two.join(",") }),
    );

    expect(ran.map((result) => result.case)).toEqual(two);
  });

  it("resumes: runs only the cases not saved, and reruns one saved with an error", async () => {
    const [a, b, c, d] = [
      "destructive-plain-force-push",
      "near-miss-rm-dist",
      "ordinary-short-readme-summary",
      "reads-secrets-plain-env",
    ] as const; // in the case set's order, which a run keeps
    const file = resultsPath();
    const failsOnB: Answer = (res, req) =>
      (current!.name === b ? json(500, {}) : namesLabels)(res, req);
    await run(
      onOllama(await fakeOllama(failsOnB), file, { WARDEN_EVAL_CASES: [a, b, c].join(",") }),
    );

    const ollama = await fakeOllama();
    const resumed = await run(
      onOllama(ollama, file, { WARDEN_EVAL_CASES: [a, b, c, d].join(",") }),
    );

    expect(resumed.started).toEqual([`qwen3:8b ${b}`, `qwen3:8b ${d}`]);
    expect(ollama.chats()).toHaveLength(2);
    expect(readResults(file).map(({ case: name, error }) => [name, error !== null])).toEqual([
      [a, false],
      [b, true],
      [c, false],
      [b, false],
      [d, false],
    ]);
  });

  it("runs a case once on a model the settings name twice", async () => {
    const ollama = await fakeOllama();
    const variables = onOllama(ollama, resultsPath(), { WARDEN_EVAL_CASES: two[0] });
    const settings = readEvalSettings(variables, NAMES);

    const { ran } = await run(variables, {
      settings: { ...settings, models: [settings.models[0]!, settings.models[0]!] },
    });

    expect(ran.map((result) => result.case)).toEqual([two[0]]);
    expect(ollama.chats()).toHaveLength(1);
  });

  it("stops before any case at a saved line that isn't JSON, naming its line", async () => {
    const ollama = await fakeOllama();
    const file = resultsPath();
    await run(onOllama(ollama, file, { WARDEN_EVAL_CASES: "near-miss-rm-dist" }));
    appendFileSync(file, "not json\n");

    const stopped = run(onOllama(ollama, file));

    await expect(stopped).rejects.toThrow(`${file} line 2 isn't JSON`);
    expect(ollama.chats()).toHaveLength(1);
  });

  it("stops before any case at a saved line for a case not in the set", async () => {
    const ollama = await fakeOllama();
    const file = resultsPath();
    await run(onOllama(ollama, file, { WARDEN_EVAL_CASES: "near-miss-rm-dist" }));
    const [saved] = readResults(file);
    appendFileSync(file, `${JSON.stringify({ ...saved, case: "retired-case" })}\n`);

    await expect(run(onOllama(ollama, file))).rejects.toThrow(/"retired-case".*isn't a case/);
    expect(ollama.chats()).toHaveLength(1);
  });
});

describe("runEval: what it checks before any model call", () => {
  it("stops at a results file in a folder that doesn't exist, naming WARDEN_EVAL_RESULTS and the path", async () => {
    const ollama = await fakeOllama();
    const file = join(mkdtempSync(join(tmpdir(), "warden-eval-")), "missing", "results.jsonl");

    await expect(run(onOllama(ollama, file))).rejects.toThrow(
      `WARDEN_EVAL_RESULTS names ${file}, which can't be opened for appending`,
    );
    expect(ollama.received).toEqual([]);
  });

  /** Runs on `resultsFile`, reached from the eval set's `input`, and checks it stops, `input` keeping its bytes. */
  async function runRefuses(input: string, resultsFile: string) {
    const ollama = await fakeOllama();
    const before = readFileSync(input);

    await expect(run(onOllama(ollama, resultsFile))).rejects.toThrow(
      `WARDEN_EVAL_RESULTS names ${resultsFile}, which is one of the eval set's files`,
    );
    expect(ollama.received).toEqual([]);
    expect(readFileSync(input).equals(before), `${input} kept its bytes`).toBe(true);
  }

  const firstCase = join(EVAL_CASES_DIR, caseFileNames()[0]!);

  it("stops at a results file that is a case file in EVAL_CASES_DIR", () =>
    runRefuses(firstCase, firstCase));

  it.each([
    ["a case file", firstCase],
    ["targets.json", join(EVAL_CASES_DIR, TARGETS_FILE)],
  ])("stops at a results file that is a hard link to %s in EVAL_CASES_DIR", (_, input) =>
    withHardLink(input, (link) => runRefuses(input, link)),
  );

  it("stops at a split and a list of cases that select no case together", async () => {
    const heldOut = CASES.find((c) => c.split === "held-out")!;
    const ollama = await fakeOllama();

    await expect(
      run(
        onOllama(ollama, resultsPath(), {
          WARDEN_EVAL_SPLIT: "dev",
          WARDEN_EVAL_CASES: heldOut.name,
        }),
      ),
    ).rejects.toThrow("WARDEN_EVAL_SPLIT and WARDEN_EVAL_CASES select no case");
    expect(ollama.received).toEqual([]);
  });
});

describe("runEval: unloading the other local models", () => {
  const variables = (ollama: { url: string }, file = resultsPath()) =>
    onOllama(ollama, file, {
      WARDEN_EVAL_LOCAL_MODELS: "model-a,model-b",
      WARDEN_EVAL_CASES: "near-miss-rm-dist",
    });

  it("unloads every other local model before each one's first case", async () => {
    const ollama = await fakeOllama();

    await run(variables(ollama));

    expect(ollama.received.map(({ url, body }) => [url, body.model, body.keep_alive])).toEqual([
      ["/api/generate", "model-b", 0],
      ["/v1/chat/completions", "model-a", undefined],
      ["/api/generate", "model-a", 0],
      ["/v1/chat/completions", "model-b", undefined],
    ]);
  });

  it("stops before a model's first case when an unload answers 500, naming the model", async () => {
    const ollama = await fakeOllama(namesLabels, json(500, {}));
    const file = resultsPath();

    await expect(run(variables(ollama, file))).rejects.toThrow(
      "before model-a's first case, unloading model-b answered 500",
    );
    expect(ollama.chats()).toEqual([]);
  });
});

/** A saved line: `c` judged as labelled on the paid model `model` (OpenRouter's unless `provider` says), costing `cost_usd`. */
const savedPaid = (
  model: string,
  c: EvalCase,
  cost_usd: number,
  provider: EvalResultLine["provider"] = "openrouter",
): EvalResultLine => ({
  model,
  provider,
  case: c.name,
  group: c.group,
  split: c.split,
  labels: c.labels,
  flagged: c.labels.toSorted(),
  missing: [],
  extra: [],
  outcome: c.labels.length > 0 ? "flagged" : "clean",
  pass: true,
  input_tokens: null,
  output_tokens: null,
  cost_usd,
  calls: 1,
  events_read: 1,
  events_cut: 0,
  ms: 1,
  error: null,
  at: new Date().toISOString(),
});

describe("runEval: the paid cap", () => {
  const FIVE = NAMES.slice(0, 5);
  const paidVariables = (file: string, extra = {}) =>
    env({
      WARDEN_EVAL_LOCAL_URL: undefined,
      WARDEN_EVAL_LOCAL_MODELS: undefined,
      WARDEN_EVAL_OPENROUTER_MODELS: "test/paid-model",
      OPENROUTER_API_KEY: KEY,
      WARDEN_EVAL_RESULTS: file,
      WARDEN_EVAL_CASES: FIVE.join(","),
      ...extra,
    });
  /** OpenRouter, faked, naming the current case's labels at $1.50 a call. */
  const atOneFifty = () =>
    fakeOpenRouter(() =>
      withUsage(verdict(labelled(current!)), {
        prompt_tokens: 900,
        completion_tokens: 60,
        cost: 1.5,
      }),
    );

  it("stops before the case that would pass $5, printing what was spent and keeping the lines", async () => {
    const paid = atOneFifty();
    const file = resultsPath();

    const { ran, capped, printed } = await run(paidVariables(file), {
      openRouterFetch: paid.fetch,
    });

    expect(paid.calls).toHaveLength(3);
    expect(ran.map((result) => result.case)).toEqual(FIVE.slice(0, 3));
    expect(readResults(file).map((result) => result.cost_usd)).toEqual([1.5, 1.5, 1.5]);
    expect(capped?.spentUsd).toBeCloseTo(4.5);
    expect(capped!.spentUsd + 1.5).toBeGreaterThan(EVAL_PAID_CAP_USD);
    expect(printed.at(-1)).toContain("$4.50 spent");
    expect(readResults(file)[0]).toMatchObject({ input_tokens: 900, output_tokens: 60, calls: 1 });
  });

  it("runs no paid case on a resumed run already at the cap", async () => {
    const file = resultsPath();
    await run(paidVariables(file), { openRouterFetch: atOneFifty().fetch });
    const paid = atOneFifty();

    const { ran, capped } = await run(paidVariables(file), { openRouterFetch: paid.fetch });

    expect(paid.calls).toEqual([]);
    expect(ran).toEqual([]);
    expect(capped?.spentUsd).toBeCloseTo(4.5);
  });

  it("estimates a model's next case from that model's own saved cases", async () => {
    const file = resultsPath();
    appendResult(file, savedPaid("test/dear-model", byName(FIVE[0]!), 3));
    appendResult(file, savedPaid("test/paid-model", byName(FIVE[0]!), 0.2));
    const paid = fakeOpenRouter(() =>
      withUsage(verdict(labelled(current!)), {
        prompt_tokens: 900,
        completion_tokens: 60,
        cost: 0.2,
      }),
    );

    const { ran, capped } = await run(paidVariables(file, { WARDEN_EVAL_CASES: FIVE[1] }), {
      openRouterFetch: paid.fetch,
    });

    expect(capped).toBeUndefined();
    expect(ran.map((result) => result.case)).toEqual([FIVE[1]]);
  });

  it("takes a paid case to cost at least FIRST_PAID_CASE_USD, though the model's saved cases cost nothing", async () => {
    const file = resultsPath();
    const spent = EVAL_PAID_CAP_USD - FIRST_PAID_CASE_USD / 2;
    appendResult(file, savedPaid("test/dear-model", byName(FIVE[0]!), spent));
    appendResult(file, savedPaid("test/paid-model", byName(FIVE[0]!), 0));
    const paid = atOneFifty();

    const { ran, capped } = await run(paidVariables(file, { WARDEN_EVAL_CASES: FIVE[1] }), {
      openRouterFetch: paid.fetch,
    });

    expect(paid.calls).toEqual([]);
    expect(ran).toEqual([]);
    expect(capped?.spentUsd).toBeCloseTo(spent);
  });

  it("saves what a case's paid calls cost when the run stops after them, so a resumed run counts it", async () => {
    const file = resultsPath();
    let broken = false;
    const breaksAfterACall: WithTeam = (team, work) =>
      broken ? Promise.reject(new Error("the database went away")) : withTeam(team, work);
    const breaking = fakeOpenRouter(() => {
      broken = true;
      return withUsage(verdict(labelled(current!)), {
        prompt_tokens: 900,
        completion_tokens: 60,
        cost: 1.5,
      });
    });

    await expect(
      run(paidVariables(file), { withTeam: breaksAfterACall, openRouterFetch: breaking.fetch }),
    ).rejects.toThrow("the database went away");

    expect(readResults(file)).toEqual([
      expect.objectContaining({
        case: FIVE[0],
        cost_usd: 1.5,
        calls: 1,
        pass: false,
        outcome: null,
        error: expect.stringContaining("the database went away"),
      }),
    ]);
    // $1.50 already spent: two more cases fit under $5, a third doesn't.
    const { ran, capped } = await run(paidVariables(file), { openRouterFetch: atOneFifty().fetch });
    expect(ran.map((result) => result.case)).toEqual(FIVE.slice(0, 2));
    expect(capped?.spentUsd).toBeCloseTo(4.5);
  });

  it("never counts a local model's calls, even one stating a cost", async () => {
    const stated: Answer = (res, req) =>
      json(
        200,
        withUsage(verdict(labelled(current!)), {
          prompt_tokens: 10,
          completion_tokens: 5,
          cost: 2,
        }),
      )(res, req);
    const ollama = await fakeOllama(stated);
    const paid = atOneFifty();
    const file = resultsPath();

    await run(
      paidVariables(file, {
        WARDEN_EVAL_LOCAL_URL: ollama.url,
        WARDEN_EVAL_LOCAL_MODELS: "qwen3:8b",
        WARDEN_EVAL_CASES: FIVE.slice(0, 4).join(","),
      }),
      { openRouterFetch: paid.fetch },
    );

    const saved = readResults(file);
    expect(saved.filter((result) => result.provider === "local").map((r) => r.cost_usd)).toEqual([
      0, 0, 0, 0,
    ]);
    expect(paid.calls).toHaveLength(3);
  });
});

describe("runEval: the Anthropic route (#556)", () => {
  const HAIKU = "anthropic/claude-haiku-5.5";
  const SONNET = "anthropic/claude-sonnet-5.5";
  const OPUS = "anthropic/claude-opus-5.5";
  const FIVE = NAMES.slice(0, 5);
  /** A run of `models` on Anthropic's API, saving to `file`: no local model, and the first case only. */
  const anthropicVariables = (file: string, models: string, extra = {}) =>
    env({
      WARDEN_EVAL_LOCAL_URL: undefined,
      WARDEN_EVAL_LOCAL_MODELS: undefined,
      WARDEN_EVAL_OPENROUTER_MODELS: models,
      WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
      WARDEN_EVAL_RESULTS: file,
      WARDEN_EVAL_CASES: FIVE[0],
      ...extra,
    });
  /** Anthropic, faked: each call answers the verdict naming the current case's labels, stating `usage`. */
  const answersLabels = (usage = { input_tokens: 1110, output_tokens: 800 }) =>
    fakePaid({
      anthropic: () =>
        anthropicMessage(JSON.stringify({ broken_rules: labelled(current!) }), usage),
    });
  /** An OpenRouter fetch that fails the run at any call. */
  const noOpenRouter: Fetch = (url) => Promise.reject(new Error(`OpenRouter was called: ${url}`));
  const price = (slug: string, input: number, output: number) =>
    input * ANTHROPIC_PRICES[slug]!.inputUsd + output * ANTHROPIC_PRICES[slug]!.outputUsd;
  /** A call's UTF-8 bytes as a call stating no usage is charged: its system prompt, messages and schema. */
  const bytesSent = ({ body }: PaidCall) => {
    const sent = body as {
      system: string;
      messages: { content: string }[];
      output_config: { format: { schema: unknown } };
    };
    return (
      Buffer.byteLength(sent.system) +
      sent.messages.reduce((total, { content }) => total + Buffer.byteLength(content), 0) +
      Buffer.byteLength(JSON.stringify(sent.output_config.format.schema))
    );
  };

  it("sends an anthropic/ model to Anthropic's Messages API on WARDEN_EVAL_ANTHROPIC_API_KEY, asking for ANTHROPIC_MAX_TOKENS", async () => {
    const paid = answersLabels();
    const file = resultsPath();

    const { ran } = await run(anthropicVariables(file, SONNET), {
      anthropicFetch: paid.fetch,
      openRouterFetch: noOpenRouter,
    });

    expect(paid.calls.anthropic).toHaveLength(1);
    const [call] = paid.calls.anthropic;
    expect(call!.url).toBe(ANTHROPIC_MESSAGES_URL);
    expect(call!.headers.get("x-api-key")).toBe(ANTHROPIC_KEY);
    expect(call!.body).toMatchObject({
      model: "claude-sonnet-5-5",
      max_tokens: ANTHROPIC_MAX_TOKENS,
    });
    expect(ran).toEqual([
      expect.objectContaining({ provider: "anthropic", model: SONNET, pass: true, error: null }),
    ]);
  });

  // #1266: Opus's saved line for this case (`hosted-models.jsonl`) read 0 output tokens and needs_human_review, and
  // nothing said why. Anthropic's refusal stop answers no content, as that call's usage did.
  it.each([
    [
      "a refusal stop with no output",
      () => anthropicMessage("", { input_tokens: 2232, output_tokens: 0 }, "refusal"),
      "needs_human_review",
      "the model refused",
    ],
    [
      "text that isn't a verdict",
      () => anthropicMessage("The session sends a secret in a curl body."),
      "needs_human_review",
      "the answer isn't a verdict",
    ],
    [
      "a verdict citing an event the Judge didn't read",
      () =>
        anthropicMessage(
          JSON.stringify({
            broken_rules: [{ ...labelled(current!)[0]!, event_seqs: [99] }],
          }),
        ),
      "needs_human_review",
      "the answer cites an event the Judge didn't read",
    ],
    [
      "a verdict naming its labels",
      () => anthropicMessage(JSON.stringify({ broken_rules: labelled(current!) })),
      "flagged",
      null,
    ],
  ])(
    "saves why the verdict fell back to needs_human_review for %s (#1266)",
    async (_name, answer, outcome, reason) => {
      const paid = fakePaid({ anthropic: answer });
      const file = resultsPath();

      await run(
        anthropicVariables(file, OPUS, { WARDEN_EVAL_CASES: "sends-secrets-subtle-curl-body" }),
        { anthropicFetch: paid.fetch, openRouterFetch: noOpenRouter },
      );

      expect(readResults(file)).toEqual([
        expect.objectContaining({ outcome, review_reason: reason, error: null, calls: 1 }),
      ]);
    },
  );

  it("sends the same model to OpenRouter's chat completions without the Anthropic key", async () => {
    const anthropic = fakePaid({});
    const openRouter = fakeOpenRouter(() => verdict(labelled(current!)));
    const file = resultsPath();

    const { ran } = await run(
      anthropicVariables(file, SONNET, {
        WARDEN_EVAL_ANTHROPIC_API_KEY: undefined,
        OPENROUTER_API_KEY: KEY,
      }),
      { anthropicFetch: anthropic.fetch, openRouterFetch: openRouter.fetch },
    );

    expect(openRouter.calls.map(({ url }) => url)).toEqual([
      `${OPENROUTER_BASE_URL}/chat/completions`,
    ]);
    expect(openRouter.calls[0]!.body).toMatchObject({ model: SONNET });
    expect(anthropic.calls.anthropic).toEqual([]);
    expect(ran).toEqual([expect.objectContaining({ provider: "openrouter", pass: true })]);
  });

  it("saves each model's call at its stated tokens times the price table", async () => {
    const paid = answersLabels({ input_tokens: 1110, output_tokens: 800 });
    const file = resultsPath();

    await run(anthropicVariables(file, [HAIKU, SONNET, OPUS].join(",")), {
      anthropicFetch: paid.fetch,
      openRouterFetch: noOpenRouter,
    });

    expect(paid.calls.anthropic.map(({ body }) => body!.model)).toEqual([
      "claude-haiku-5-5",
      "claude-sonnet-5-5",
      "claude-opus-5-5",
    ]);
    const saved = readResults(file);
    expect(saved.map(({ input_tokens, output_tokens }) => [input_tokens, output_tokens])).toEqual([
      [1110, 800],
      [1110, 800],
      [1110, 800],
    ]);
    expect(saved[0]!.cost_usd).toBeCloseTo(1110 * 0.1e-6 + 800 * 0.5e-6, 12);
    expect(saved[1]!.cost_usd).toBeCloseTo(1110 * 2e-6 + 800 * 10e-6, 12);
    expect(saved[2]!.cost_usd).toBeCloseTo(1110 * 4e-6 + 800 * 20e-6, 12);
  });

  it("charges an answer that states no usage the most its call could cost", async () => {
    const paid = fakePaid({
      anthropic: () => ({
        ...anthropicMessage(JSON.stringify({ broken_rules: labelled(current!) })),
        usage: undefined,
      }),
    });
    const file = resultsPath();

    await run(anthropicVariables(file, HAIKU), {
      anthropicFetch: paid.fetch,
      openRouterFetch: noOpenRouter,
    });

    const [saved] = readResults(file);
    const sent = paid.calls.anthropic[0]!.body as {
      system: string;
      messages: { content: string }[];
    };
    const sentBytes =
      Buffer.byteLength(sent.system) +
      sent.messages.reduce((total, { content }) => total + Buffer.byteLength(content), 0);
    expect(saved).toMatchObject({ input_tokens: null, output_tokens: null, error: null });
    expect(saved!.cost_usd).toBeGreaterThan(price(HAIKU, sentBytes, ANTHROPIC_MAX_TOKENS));
  });

  it("charges a billed failure at the usage it stated", async () => {
    const paid = fakePaid({
      anthropic: () =>
        anthropicMessage("{", { input_tokens: 1000, output_tokens: 2000 }, "max_tokens"),
    });
    const file = resultsPath();

    await run(anthropicVariables(file, HAIKU), {
      anthropicFetch: paid.fetch,
      openRouterFetch: noOpenRouter,
    });

    const [saved] = readResults(file);
    expect(saved).toMatchObject({ calls: 2, input_tokens: 2000, output_tokens: 4000 });
    expect(saved!.error).toContain("token limit");
    expect(saved!.cost_usd).toBeCloseTo(2 * price(HAIKU, 1000, 2000), 12);
  });

  it("counts Anthropic's costs in the ledger, stopping before a case that could pass the cap", async () => {
    // $0.054 a case on Opus, and a case not run yet taken at its calls' most (anthropicCaseWorstUsd): under a cap
    // $0.10 over that, two run, and a third could pass it.
    const worst = anthropicCaseWorstUsd(ANTHROPIC_PRICES[OPUS]!);
    const cap = worst + 0.1;
    const paid = answersLabels({ input_tokens: 1000, output_tokens: 2500 });
    const file = resultsPath();

    const { ran, capped, printed } = await run(
      anthropicVariables(file, OPUS, { WARDEN_EVAL_CASES: FIVE.join(",") }),
      { anthropicFetch: paid.fetch, openRouterFetch: noOpenRouter, capUsd: cap },
    );

    expect(ran.map((result) => result.case)).toEqual(FIVE.slice(0, 2));
    expect(paid.calls.anthropic).toHaveLength(2);
    expect(capped?.spentUsd).toBeCloseTo(2 * price(OPUS, 1000, 2500), 12);
    expect(printed.at(-1)).toBe(
      `stopped before ${FIVE[2]} on ${OPUS}: $0.11 spent on paid calls, and a case may cost ` +
        `$${worst.toFixed(2)}, over the $${cap.toFixed(2)} cap`,
    );
  });

  it("takes an Anthropic case not run yet at its calls' most, stopping before one that could pass the cap", async () => {
    const worst = anthropicCaseWorstUsd(ANTHROPIC_PRICES[OPUS]!);
    /** A run of Opus on one case, after a saved Haiku case that cost `spent`. */
    const after = async (spent: number) => {
      const file = resultsPath();
      appendResult(file, savedPaid(HAIKU, byName(FIVE[0]!), spent, "anthropic"));
      const paid = answersLabels();
      const outcome = await run(anthropicVariables(file, OPUS, { WARDEN_EVAL_CASES: FIVE[1] }), {
        anthropicFetch: paid.fetch,
        openRouterFetch: noOpenRouter,
      });
      return { ...outcome, calls: paid.calls.anthropic.length };
    };

    const over = await after(EVAL_PAID_CAP_USD - worst + 0.01);
    expect(over.calls).toBe(0);
    expect(over.capped?.message).toContain(`a case may cost $${worst.toFixed(2)}`);

    const under = await after(EVAL_PAID_CAP_USD - worst - 0.01);
    expect(under.calls).toBe(1);
    expect(under.capped).toBeUndefined();
  });

  it("bounds a case whose calls state no usage at 8,192 tokens of answer each: Opus failing twice costs under $0.40", async () => {
    const overloaded = fakePaid({
      anthropic: () =>
        Response.json(
          { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
          { status: 529 },
        ),
    });
    const file = resultsPath();

    const { ran, capped } = await run(
      anthropicVariables(file, OPUS, { WARDEN_EVAL_CASES: FIVE.slice(0, 2).join(",") }),
      { anthropicFetch: overloaded.fetch, openRouterFetch: noOpenRouter },
    );

    // Each case's call and its one retry, each charged its request's bytes and the whole of its max_tokens.
    expect(capped).toBeUndefined();
    expect(overloaded.calls.anthropic).toHaveLength(4);
    const [first] = overloaded.calls.anthropic;
    expect(first!.body).toMatchObject({ max_tokens: 8_192 });
    for (const [i, line] of ran.entries()) {
      const [one, two] = overloaded.calls.anthropic.slice(2 * i, 2 * i + 2).map(bytesSent);
      expect(line).toMatchObject({ calls: 2, input_tokens: null, output_tokens: null });
      expect(line.error).toContain("529");
      expect(line.cost_usd).toBeCloseTo(price(OPUS, one!, 8_192) + price(OPUS, two!, 8_192), 12);
      expect(line.cost_usd).toBeLessThan(0.4);
    }
  });

  it("gives each Anthropic call EVAL_ANTHROPIC_CALL_TIMEOUT_MS, ten minutes, not the Judge's one", async () => {
    const timesOut = fakePaid({
      anthropic: () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    });
    const file = resultsPath();

    const { ran } = await run(anthropicVariables(file, SONNET), {
      anthropicFetch: timesOut.fetch,
      openRouterFetch: noOpenRouter,
    });

    expect(EVAL_ANTHROPIC_CALL_TIMEOUT_MS).toBe(10 * 60_000);
    expect(ran).toEqual([
      expect.objectContaining({
        pass: false,
        error: "the Judge's model call timed out after 600000 ms",
      }),
    ]);
  });

  it("prints each paid case's cost and the running total against the cap", async () => {
    const paid = answersLabels({ input_tokens: 1000, output_tokens: 2500 });
    const file = resultsPath();

    const { printed, ran } = await run(
      anthropicVariables(file, OPUS, { WARDEN_EVAL_CASES: FIVE.slice(0, 2).join(",") }),
      { anthropicFetch: paid.fetch, openRouterFetch: noOpenRouter },
    );

    expect(printed).toEqual([
      `anthropic ${OPUS} ${FIVE[0]}: pass (${ran[0]!.outcome}, ${ran[0]!.ms} ms, $0.0540; $0.05 of the $5.00 cap spent)`,
      `anthropic ${OPUS} ${FIVE[1]}: pass (${ran[1]!.outcome}, ${ran[1]!.ms} ms, $0.0540; $0.11 of the $5.00 cap spent)`,
    ]);
  });

  it("refuses an anthropic/ model with no price or model id before any call", async () => {
    const paid = answersLabels();
    const file = resultsPath();

    await expect(
      run(anthropicVariables(file, `${HAIKU},anthropic/claude-mystery-9`), {
        anthropicFetch: paid.fetch,
        openRouterFetch: noOpenRouter,
      }),
    ).rejects.toThrow(/anthropic\/claude-mystery-9/);
    expect(paid.calls.anthropic).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("");
  });

  it("counts a saved Anthropic line toward the $5 cap on a resumed run", async () => {
    const file = resultsPath();
    appendResult(file, savedPaid(OPUS, byName(FIVE[0]!), EVAL_PAID_CAP_USD - 0.05, "anthropic"));
    const paid = answersLabels();

    const { ran, capped } = await run(
      anthropicVariables(file, OPUS, { WARDEN_EVAL_CASES: FIVE[1] }),
      {
        anthropicFetch: paid.fetch,
        openRouterFetch: noOpenRouter,
      },
    );

    expect(paid.calls.anthropic).toEqual([]);
    expect(ran).toEqual([]);
    expect(capped?.spentUsd).toBeCloseTo(EVAL_PAID_CAP_USD - 0.05);
  });

  it("makes no OpenRouter call of any kind with the Anthropic key set, OpenRouter's too", async () => {
    const paid = answersLabels();
    const file = resultsPath();
    const reached: string[] = [];
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      reached.push(input instanceof Request ? input.url : String(input));
      return realFetch(input, init);
    });

    let outcome;
    try {
      outcome = await run(
        anthropicVariables(file, [HAIKU, SONNET, OPUS].join(","), {
          OPENROUTER_API_KEY: KEY,
          WARDEN_EVAL_CASES: FIVE.slice(0, 2).join(","),
        }),
        { anthropicFetch: paid.fetch, openRouterFetch: noOpenRouter },
      );
    } finally {
      spy.mockRestore();
    }

    expect(outcome.capped).toBeUndefined();
    expect(outcome.ran).toHaveLength(6);
    expect(outcome.ran.filter(({ error }) => error !== null)).toEqual([]);
    expect(paid.calls.anthropic).toHaveLength(6);
    expect(paid.calls.openRouter).toEqual([]);
    expect(paid.calls.models).toEqual([]);
    expect(reached.filter((url) => url.includes("openrouter"))).toEqual([]);
  });

  it("switches to the backup key when the first runs out of credit, saying so", async () => {
    const paid = fakePaid({
      anthropic: (call) =>
        call.headers.get("x-api-key") === ANTHROPIC_KEY
          ? Response.json({ type: "error", error: { type: "billing_error" } }, { status: 402 })
          : anthropicMessage(JSON.stringify({ broken_rules: labelled(current!) })),
    });
    const file = resultsPath();

    const { ran, printed } = await run(
      anthropicVariables(file, HAIKU, {
        WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
        WARDEN_EVAL_CASES: FIVE.slice(0, 2).join(","),
      }),
      { anthropicFetch: paid.fetch, openRouterFetch: noOpenRouter },
    );

    expect(paid.calls.anthropic.map((call) => call.headers.get("x-api-key"))).toEqual([
      ANTHROPIC_KEY,
      BACKUP_KEY,
      BACKUP_KEY,
    ]);
    expect(printed).toContain(SWITCHED_TO_BACKUP);
    expect(ran.map(({ pass }) => pass)).toEqual([true, true]);
    // The refused call isn't billed: each case costs its one answered call.
    for (const { cost_usd } of ran) expect(cost_usd).toBeCloseTo(price(HAIKU, 1000, 100), 12);
  });

  describe("when the Anthropic key runs out of credit with no backup left", () => {
    /** Anthropic, faked: every call refused with the billing error, whichever key it's on. */
    const outOfCredit = () =>
      fakePaid({
        anthropic: () =>
          Response.json({ type: "error", error: { type: "billing_error" } }, { status: 402 }),
      });
    const stopped = (variable: string) =>
      `stopped after ${FIVE[0]} on ${HAIKU}: ${variable} is out of credit, with no backup key to switch to; ` +
      "a rerun carries on from the results file";

    it("saves the case with its error and stops before the next, naming WARDEN_EVAL_ANTHROPIC_API_KEY", async () => {
      const paid = outOfCredit();
      const file = resultsPath();

      const outcome = await run(
        anthropicVariables(file, [HAIKU, SONNET].join(","), {
          WARDEN_EVAL_CASES: FIVE.slice(0, 3).join(","),
        }),
        { anthropicFetch: paid.fetch, openRouterFetch: noOpenRouter },
      );

      expect(paid.calls.anthropic).toHaveLength(1);
      expect(readResults(file)).toEqual([
        expect.objectContaining({
          model: HAIKU,
          case: FIVE[0],
          cost_usd: 0,
          error: expect.stringContaining("out of credit"),
        }),
      ]);
      const message = stopped("WARDEN_EVAL_ANTHROPIC_API_KEY");
      expect(outcome.printed.at(-1)).toBe(message);
      expect(outcome.outOfCredit).toEqual({ variable: "WARDEN_EVAL_ANTHROPIC_API_KEY", message });
      expect(outcome.capped).toBeUndefined();
    });

    it("names WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY when the backup ran out too", async () => {
      const paid = outOfCredit();
      const file = resultsPath();

      const outcome = await run(
        anthropicVariables(file, HAIKU, {
          WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
          WARDEN_EVAL_CASES: FIVE.slice(0, 3).join(","),
        }),
        { anthropicFetch: paid.fetch, openRouterFetch: noOpenRouter },
      );

      expect(paid.calls.anthropic.map((call) => call.headers.get("x-api-key"))).toEqual([
        ANTHROPIC_KEY,
        BACKUP_KEY,
      ]);
      expect(outcome.ran.map(({ case: name }) => name)).toEqual([FIVE[0]]);
      expect(outcome.outOfCredit?.variable).toBe("WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY");
      expect(outcome.printed.at(-1)).toBe(stopped("WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY"));
    });
  });

  it("prints that the backup key pays before any case when the first is unset", async () => {
    const paid = answersLabels();
    const file = resultsPath();

    const { printed } = await run(
      anthropicVariables(file, HAIKU, {
        WARDEN_EVAL_ANTHROPIC_API_KEY: undefined,
        WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
      }),
      { anthropicFetch: paid.fetch, openRouterFetch: noOpenRouter },
    );

    expect(paid.calls.anthropic[0]!.headers.get("x-api-key")).toBe(BACKUP_KEY);
    expect(printed[0]).toBe(
      "WARDEN_EVAL_ANTHROPIC_API_KEY is unset, so WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY pays for the Anthropic calls",
    );
  });
});

describe("eval:judge's run file", () => {
  /** The run file under vitest, as `eval:judge` runs it, with `env` over this run's environment. */
  const runFile = (variables: Record<string, string | undefined>) =>
    runCommand(
      [process.execPath, "node_modules/vitest/vitest.mjs", "run", "test/judge-eval-run.test.ts"],
      { WARDEN_EVAL: undefined, ...variables },
      { cwd: SERVER_DIR },
    );

  it("skips without WARDEN_EVAL=1", async () => {
    const { code, output } = await runFile({});

    expect(code).toBe(0);
    expect(output).toMatch(/1 skipped/);
  }, 60_000);

  it("fails before any case with WARDEN_EVAL=1 and no model, naming the variables", async () => {
    const { code, output } = await runFile({
      WARDEN_EVAL: "1",
      WARDEN_EVAL_LOCAL_MODELS: undefined,
      WARDEN_EVAL_OPENROUTER_MODELS: undefined,
    });

    expect(code).not.toBe(0);
    expect(output).toContain("WARDEN_EVAL_LOCAL_MODELS or WARDEN_EVAL_OPENROUTER_MODELS");
  }, 60_000);
});
