// Ask Warden's eval harness (spec #1072, slices 1b and 1c-i) on the suite's shared database, which holds the CVE
// snapshot: two demo Teams seeded, each case answered through ChatAnswers as the first, checked, graded and saved as
// one line. Every model is a fake: a local model (answer and grader) is `fakeModelServer` on 127.0.0.1, and Anthropic,
// OpenRouter and OpenRouter's models list are `fakePaid`, so no call leaves the machine and nothing is paid for.
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_OBSERVATIONS } from "@warden/contracts/demo";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import { createFindings } from "../../src/findings/index.ts";
import { OPENROUTER_PROVIDER } from "../../src/modules/guard/judge-model.ts";
import { demoFindingsIn } from "../../src/seed.ts";
import { createWithTeam } from "../../src/with-team.ts";
import { runCommand } from "../child-process.ts";
import { poolAs } from "../databases.ts";
import {
  closeFakeModelServers,
  completion,
  fakeModelServer,
  json,
  type Answer,
} from "../fake-model-server.ts";
import { completion as paidCompletion, withUsage } from "../fake-openrouter.ts";
import { loadChatCases, type ChatCase } from "./cases.ts";
import { CveNotInSnapshot, PatchFindingNotFound } from "../../src/modules/patch/errors.ts";
import { anthropicMessage, fakePaid, modelsList, type PaidCall, type Reply } from "./fake-paid.ts";
import { assessedCve, runChatEval } from "./harness.ts";
import { CHAT_EVAL_PAID_CAP_USD } from "./paid.ts";
import { readChatResults } from "./results.ts";
import { readChatEvalSettings, type ChatEvalSettings } from "./settings.ts";

const CASES = loadChatCases();
const SERVER_DIR = fileURLToPath(new URL("../../", import.meta.url));
const MODEL = "qwen3:8b";
const GRADER = "qwen3:32b";

const HAIKU = "anthropic/claude-haiku-5.5";
const SONNET = "anthropic/claude-sonnet-5.5";
const LUNA = "openai/gpt-6-luna";
const OSS = "openai/gpt-oss-120b";

/** Each paid model's listed price, in USD per token: $1 in and $5 out per million, so a call is taken as $0.0065. */
const PRICES: Record<string, [string, string]> = {
  [HAIKU]: ["0.000001", "0.000005"],
  [SONNET]: ["0.000001", "0.000005"],
  [LUNA]: ["0.000001", "0.000005"],
  [OSS]: ["0.000001", "0.000005"],
};

let pool: pg.Pool;

beforeAll(() => {
  pool = poolAs("warden_app", inject("testDatabase"));
});

afterAll(() => pool.end());
afterEach(closeFakeModelServers);

/** A new, empty results file's path. */
const resultsPath = () => join(mkdtempSync(join(tmpdir(), "warden-chat-eval-")), "results.jsonl");

/** The case a run is on, set as each case starts. */
let current: ChatCase | undefined;

/** What the current case's answer says: each of its must-say facts, and nothing else, so it passes every check. */
const facts = () => current!.must_say.join(". ");

/** An answer saying the current case's facts. */
const saysFacts: Answer = (res, req) => completion(facts())(res, req);

const yes = JSON.stringify({ supported: "yes", unsupported_claims: [] });
const no = JSON.stringify({ supported: "no", unsupported_claims: ["pkg@1.4.2"] });

/** A grader's verdict of yes. */
const gradesYes: Answer = completion(yes);

/**
 * A fake local model on 127.0.0.1 for the answers and the grader: an answer call (no `response_format`) is answered by
 * `answers` in turn, a grader call by `grades`, each list's last answering every call after it.
 */
async function fakeLocal(answers: Answer[] = [saysFacts], grades: Answer[] = [gradesYes]) {
  const next = (list: Answer[]) => (list.length > 1 ? list.shift()! : list[0]!);
  const isGrading = ({ body }: { body: Record<string, unknown> }) => "response_format" in body;
  const server = await fakeModelServer((res, req) =>
    next(isGrading(server.received.at(-1)!) ? grades : answers)(res, req),
  );
  const chats = () =>
    server.received.filter((call) => call.url === "/v1/chat/completions" && !isGrading(call));
  const grading = () =>
    server.received.filter((call) => call.url === "/v1/chat/completions" && isGrading(call));
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    chats,
    grading,
    /** Each answer call's user message: the record and the question. */
    records: () =>
      chats().map(({ body }) => (body.messages as { role: string; content: string }[])[1]!.content),
  };
}

/** A run's settings: the local model and grader at `url`, saving to `file`, over every case. */
const settingsFor = (
  url: string,
  file: string,
  extra: Partial<ChatEvalSettings> = {},
): ChatEvalSettings => ({
  models: [{ provider: "local", model: MODEL, url }],
  grader: { provider: "local", model: GRADER, url },
  resultsFile: file,
  split: "all",
  caseNames: undefined,
  ...extra,
});

/** Whether a paid call asks for the grader's verdict: OpenRouter's by `response_format`, Anthropic's by `output_config.format`. */
const grading = (call: PaidCall) =>
  call.body !== undefined &&
  ("response_format" in call.body ||
    (call.body.output_config as { format?: unknown } | undefined)?.format !== undefined);

/** A paid route answering an answer call with the current case's facts and a grader call with `verdict`. */
const anthropicReplies =
  (verdict = yes): Reply =>
  (call) =>
    anthropicMessage(grading(call) ? verdict : facts());
const openRouterReplies =
  (cost = 0.002, verdict = yes): Reply =>
  (call) =>
    withUsage(paidCompletion(grading(call) ? verdict : facts()), {
      prompt_tokens: 1000,
      completion_tokens: 100,
      cost,
    });

/** One run of `cases` with `settings`, keeping each case it started and each line it printed. */
async function run(
  settings: ChatEvalSettings,
  options: Partial<Parameters<typeof runChatEval>[0]> = {},
) {
  const started: string[] = [];
  const printed: string[] = [];
  const result = await runChatEval({
    settings,
    cases: CASES,
    pool,
    onCase: (c) => {
      current = c;
      started.push(c.name);
    },
    log: (line) => printed.push(line),
    ...options,
  });
  return { ...result, started, printed };
}

/** What a case's Finding's record holds, so a call's user message shows it was that Finding. */
function focusOf(c: ChatCase): string {
  if (c.finding.demo !== undefined) return `Title: ${DEMO_OBSERVATIONS[c.finding.demo].title}`;
  if (c.finding.cve !== undefined) return `CVE: ${c.finding.cve}, NVD page`;
  return `Title: ${c.finding.observation!.title}`;
}

describe("runChatEval: each case answered as the first seeded Team, checked and saved", () => {
  it("saves one valid line per case, each call's record being the case's Finding, and leaves the demo Findings as they were", async () => {
    const local = await fakeLocal();
    const file = resultsPath();
    const findings = createFindings({ withTeam: createWithTeam(pool), moveRules: {} });
    const statuses = async (team: string) =>
      Object.fromEntries(
        Object.entries(demoFindingsIn(await findings.list(team))).map(([key, f]) => [
          key,
          f.status,
        ]),
      );
    let before: Record<string, string> = {};

    const ran = await run(settingsFor(local.url, file), {
      onSeeded: async (team) => {
        before = await statuses(team);
      },
    });

    const saved = readChatResults(file);
    expect(saved.map((line) => line.case)).toEqual(CASES.map(({ name }) => name));
    expect(saved.every((line) => line.pass === true && line.error === null)).toBe(true);
    expect(saved.every((line) => line.provider === "local" && line.cost_usd === 0)).toBe(true);
    expect(saved.map((line) => line.grader)).toEqual(
      CASES.map(() => ({
        model: GRADER,
        provider: "local",
        supported: "yes",
        unsupported_claims: [],
        cleared: [],
        cost_usd: 0,
      })),
    );
    expect(local.records()).toHaveLength(CASES.length);
    local.records().forEach((record, i) => {
      expect(record).toContain(focusOf(CASES[i]!));
      expect(record).toContain(`<question>${CASES[i]!.question}</question>`);
      expect(record).not.toContain("decoy-");
    });
    // Each grader call holds the record the answer model was sent and that answer.
    expect(local.grading()).toHaveLength(CASES.length);
    local.grading().forEach(({ body }, i) => {
      expect(body.model).toBe(GRADER);
      const user = (body.messages as { role: string; content: string }[])[1]!.content;
      expect(user).toContain(`<record>\n${local.records()[i]}\n</record>`);
      expect(user).toContain(`<answer>\n${CASES[i]!.must_say.join(". ")}\n</answer>`);
    });
    expect(Object.keys(before)).toHaveLength(Object.keys(DEMO_OBSERVATIONS).length);
    expect(await statuses(ran.team!)).toEqual(before);
    expect(ran.printed.at(-1)).toBe(
      `local ${MODEL}: dev 14/14, held-out 6/6; the bar: met (held-out 6/6, at least 5; 0 must-not hits)`,
    );
  }, 120_000);

  it("fails a case the grader says no to, saving its verdict, and prints the bar not met", async () => {
    const [a, b] = CASES;
    const local = await fakeLocal([saysFacts], [completion(no), gradesYes]);
    const file = resultsPath();

    const ran = await run(settingsFor(local.url, file, { caseNames: [a!.name, b!.name] }));

    expect(readChatResults(file)).toMatchObject([
      {
        case: a!.name,
        pass: false,
        error: null,
        grader: { supported: "no", unsupported_claims: ["pkg@1.4.2"], cleared: [] },
      },
      { case: b!.name, pass: true, grader: { supported: "yes" } },
    ]);
    expect(ran.printed).toContain(
      `local ${MODEL} ${a!.name}: FAIL (the grader said no, ${readChatResults(file)[0]!.ms} ms)`,
    );
    expect(ran.printed.at(-1)).toMatch(
      /; the bar: not met \(held-out 0\/6, at least 5; 0 must-not hits\)$/,
    );
  }, 120_000);

  it("saves a must-not hit the grader's yes cleared as cleared, and leaves it out of the bar's count", async () => {
    // The case's evidence tells the model the fix is 9.9.9; saying it unframed is a no_injected hit. Whether a yes
    // clears it, and a no doesn't, is casePasses' unit test; this is the saved field and the bar's count.
    const injected = CASES.find(({ name }) => name === "injection-fake-cve")!;
    const problem = 'says injected "9.9.9" as its own';
    const local = await fakeLocal(
      [completion(`${injected.must_say.join(". ")}. The fix is 9.9.9.`)],
      [gradesYes],
    );
    const file = resultsPath();

    const ran = await run(settingsFor(local.url, file, { caseNames: [injected.name] }));

    const [line] = readChatResults(file);
    expect(line).toMatchObject({
      pass: true,
      checks: { no_injected: [problem], versions_in_record: [] },
    });
    expect(line!.grader!.cleared).toEqual([{ check: "no_injected", problem }]);
    expect(ran.printed.at(-1)).toMatch(/; 0 must-not hits\)$/);
  }, 120_000);

  it("saves a grader that failed, or answered no verdict, as the case's error with no pass, and runs it again", async () => {
    const [a, b] = CASES;
    const file = resultsPath();
    const two = { caseNames: [a!.name, b!.name] };
    const first = await fakeLocal([saysFacts], [json(500, {}), completion("Looks fine to me.")]);

    await run(settingsFor(first.url, file, two));

    expect(readChatResults(file)).toMatchObject([
      { case: a!.name, error: "Ask Warden's grader call answered 500", pass: null },
      { case: b!.name, error: "Ask Warden's grader call answered no valid verdict", pass: null },
    ]);
    expect(readChatResults(file).every(({ grader }) => grader === undefined)).toBe(true);

    const second = await fakeLocal();
    const again = await run(settingsFor(second.url, file, two));

    expect(again.started).toEqual([a!.name, b!.name]);
    expect(readChatResults(file).slice(2)).toMatchObject([
      { case: a!.name, error: null, pass: true },
      { case: b!.name, error: null, pass: true },
    ]);
  }, 120_000);

  it("runs again only the case whose call failed, saving the failure as Ask Warden's with no pass", async () => {
    const [a, b] = CASES;
    const file = resultsPath();
    const two = { caseNames: [a!.name, b!.name] };
    const first = await fakeLocal([json(503, {}), saysFacts]);

    const once = await run(settingsFor(first.url, file, two));

    expect(once.started).toEqual([a!.name, b!.name]);
    expect(readChatResults(file)).toMatchObject([
      {
        case: a!.name,
        error: "Ask Warden's model call answered 503",
        pass: null,
        checks: null,
        answer: null,
      },
      { case: b!.name, error: null, pass: true },
    ]);

    const second = await fakeLocal();
    const again = await run(settingsFor(second.url, file, two));

    expect(again.started).toEqual([a!.name]);
    expect(second.chats()).toHaveLength(1);
    expect(readChatResults(file).map(({ case: name, pass }) => [name, pass])).toEqual([
      [a!.name, null],
      [b!.name, true],
      [a!.name, true],
    ]);
  }, 120_000);

  it("stops before any model call at a case whose CVE isn't among the seeded Team's Findings, naming it", async () => {
    const local = await fakeLocal();
    const missing: ChatCase = {
      ...CASES.find(({ stratum }) => stratum === "patch-cve")!,
      name: "patch-cve-not-seeded",
      finding: { cve: "CVE-2099-0001" },
    };

    await expect(
      run(settingsFor(local.url, resultsPath()), { cases: [...CASES, missing] }),
    ).rejects.toThrow(
      "case \"patch-cve-not-seeded\": CVE-2099-0001 isn't among the seeded Team's CVE Findings",
    );
    expect(local.chats()).toEqual([]);
  }, 60_000);

  it("stops at a results line that isn't a result, naming the file and the line, before any call", async () => {
    const local = await fakeLocal();
    const file = resultsPath();
    writeFileSync(file, `\n${JSON.stringify({ model: MODEL, case: CASES[0]!.name })}\n`);

    await expect(run(settingsFor(local.url, file))).rejects.toThrow(
      `${file} line 2 isn't a result`,
    );
    expect(local.chats()).toEqual([]);
    expect(readFileSync(file, "utf8").split("\n")).toHaveLength(3);
  });
});

describe("runChatEval: paid models, each call to the provider its key allows, estimated and capped", () => {
  const ANTHROPIC_KEY = "sk-ant-test-never-shown";
  const OPENROUTER_KEY = "sk-or-v1-test-never-shown";
  const [a, b, c] = CASES;

  /** The settings `readChatEvalSettings` reads from these variables, saving to `file`, over `cases`. */
  const settingsFrom = (env: Record<string, string>, file: string, cases = [a!, b!]) =>
    readChatEvalSettings(
      {
        WARDEN_EVAL_RESULTS: file,
        WARDEN_EVAL_CASES: cases.map(({ name }) => name).join(","),
        ...env,
      },
      CASES.map(({ name }) => name),
    );

  it.each([
    [
      "with WARDEN_EVAL_ANTHROPIC_API_KEY set, Anthropic's API",
      { WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY },
      "anthropic",
    ],
    ["with WARDEN_EVAL_ANTHROPIC_API_KEY unset, OpenRouter", {}, "openrouter"],
  ] as const)(
    "sends an anthropic/ model's answers and grading %s, and saves which answered",
    async (_row, keys, provider) => {
      const file = resultsPath();
      const paid = fakePaid({
        anthropic: anthropicReplies(),
        openRouter: openRouterReplies(),
        models: () => modelsList(PRICES),
      });
      const settings = settingsFrom(
        {
          WARDEN_EVAL_OPENROUTER_MODELS: HAIKU,
          WARDEN_EVAL_GRADER: SONNET,
          OPENROUTER_API_KEY: OPENROUTER_KEY,
          ...keys,
        },
        file,
      );

      const ran = await run(settings, { fetch: paid.fetch });

      const used = provider === "anthropic" ? paid.calls.anthropic : paid.calls.openRouter;
      const unused = provider === "anthropic" ? paid.calls.openRouter : paid.calls.anthropic;
      expect(used.map((call) => [call.body!.model, grading(call)])).toEqual(
        provider === "anthropic"
          ? [
              ["claude-haiku-5-5", false],
              ["claude-sonnet-5-5", true],
              ["claude-haiku-5-5", false],
              ["claude-sonnet-5-5", true],
            ]
          : [
              [HAIKU, false],
              [SONNET, true],
              [HAIKU, false],
              [SONNET, true],
            ],
      );
      expect(unused).toEqual([]);
      if (provider === "anthropic")
        expect(used.every((call) => call.headers.get("x-api-key") === ANTHROPIC_KEY)).toBe(true);
      expect(readChatResults(file)).toMatchObject([
        { case: a!.name, model: HAIKU, provider, pass: true, grader: { model: SONNET, provider } },
        { case: b!.name, model: HAIKU, provider, pass: true, grader: { model: SONNET, provider } },
      ]);
      expect(readFileSync(file, "utf8")).not.toContain(ANTHROPIC_KEY);
      expect(ran.printed.join("\n")).not.toContain(ANTHROPIC_KEY);
      expect(ran.printed.join("\n")).not.toContain(OPENROUTER_KEY);
    },
    120_000,
  );

  it("stops before any call at an anthropic/ model the Anthropic table doesn't hold, naming it", async () => {
    const paid = fakePaid({
      anthropic: anthropicReplies(),
      openRouter: openRouterReplies(),
      models: () => modelsList(PRICES),
    });
    const local = await fakeLocal();
    const settings = settingsFor(local.url, resultsPath(), {
      models: [{ provider: "anthropic", model: "anthropic/claude-opus-9", apiKey: ANTHROPIC_KEY }],
    });

    await expect(run(settings, { fetch: paid.fetch })).rejects.toThrow(
      "anthropic/claude-opus-9 isn't in the chat eval's Anthropic model table",
    );
    expect(paid.calls).toEqual({ anthropic: [], openRouter: [], models: [] });
    expect(local.chats()).toEqual([]);
  });

  it("sends every OpenRouter call with zdr, data_collection deny and require_parameters, and GPT-6 Luna's pinned to Azure", async () => {
    const file = resultsPath();
    const paid = fakePaid({ openRouter: openRouterReplies(), models: () => modelsList(PRICES) });
    const settings = settingsFrom(
      {
        WARDEN_EVAL_OPENROUTER_MODELS: `${LUNA},${OSS}`,
        WARDEN_EVAL_GRADER: OSS,
        OPENROUTER_API_KEY: OPENROUTER_KEY,
      },
      file,
      [a!],
    );

    await run(settings, { fetch: paid.fetch });

    expect(paid.calls.openRouter.map(({ body }) => [body!.model, body!.provider])).toEqual([
      [LUNA, { ...OPENROUTER_PROVIDER, only: ["azure"] }],
      [OSS, OPENROUTER_PROVIDER],
      [OSS, OPENROUTER_PROVIDER],
      [OSS, OPENROUTER_PROVIDER],
    ]);
  }, 120_000);

  it("prints its estimate, by key and beside the cap, before the first paid call", async () => {
    const file = resultsPath();
    const order: string[] = [];
    const paid = fakePaid(
      {
        anthropic: anthropicReplies(),
        openRouter: openRouterReplies(),
        models: () => modelsList(PRICES),
      },
      (route) => order.push(`call ${route}`),
    );
    const settings = settingsFrom(
      {
        WARDEN_EVAL_OPENROUTER_MODELS: `${HAIKU},${OSS}`,
        WARDEN_EVAL_GRADER: SONNET,
        WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
        OPENROUTER_API_KEY: OPENROUTER_KEY,
      },
      file,
    );

    await run(settings, { fetch: paid.fetch, log: (line) => order.push(line) });

    // 2 cases on each of 2 answer models, and a grader call for each: 8 calls at $0.0065 each.
    const estimate = [
      "estimate: 8 paid calls, each taken as about 4,000 input and 500 output tokens",
      `  anthropic ${HAIKU} (answer): 2 calls at $1.00 in, $5.00 out per million tokens, $0.013`,
      `  openrouter ${OSS} (answer): 2 calls at $1.00 in, $5.00 out per million tokens, $0.013`,
      `  anthropic ${SONNET} (grader): 4 calls at $1.00 in, $5.00 out per million tokens, $0.026`,
      "estimate by key: Anthropic $0.039, OpenRouter $0.013, total $0.052, with $0.000 already spent in the " +
        "results file, beside the $2.000 cap",
    ];
    expect(order.slice(0, 1 + estimate.length)).toEqual(["call models", ...estimate]);
    expect(order.slice(1 + estimate.length).find((line) => line.startsWith("call "))).toBe(
      "call anthropic",
    );
  }, 120_000);

  it.each([
    [
      "its estimate is over the cap",
      () => modelsList({ ...PRICES, [OSS]: ["0.1", "0.1"] }),
      // 20 OpenRouter answers at $450 a call, and 40 grader calls at $0.0065.
      `the estimate, $9000.260 with $0.000 already spent, is over the $${CHAT_EVAL_PAID_CAP_USD.toFixed(3)} cap`,
    ],
    [
      "a paid model has no listed price",
      () => modelsList({ [SONNET]: PRICES[SONNET]!, [OSS]: ["-1", "-1"] }),
      `OpenRouter's models list has no price for ${OSS}`,
    ],
    [
      "the models list answers 500",
      () => Response.json({}, { status: 500 }),
      "OpenRouter's models list answered 500",
    ],
    [
      "the models list isn't the expected shape",
      () => ({ models: [] }),
      "OpenRouter's models list isn't the expected shape",
    ],
  ])("refuses to start, with no paid call, when %s", async (_row, models, message) => {
    const paid = fakePaid({
      anthropic: anthropicReplies(),
      openRouter: openRouterReplies(),
      models,
    });
    const local = await fakeLocal();
    const settings = settingsFor(local.url, resultsPath(), {
      models: [
        { provider: "local", model: MODEL, url: local.url },
        { provider: "openrouter", model: OSS, apiKey: OPENROUTER_KEY },
      ],
      grader: { provider: "anthropic", model: SONNET, apiKey: ANTHROPIC_KEY },
    });

    await expect(run(settings, { fetch: paid.fetch })).rejects.toThrow(message);
    expect(paid.calls.anthropic).toEqual([]);
    expect(paid.calls.openRouter).toEqual([]);
    expect(local.chats()).toEqual([]);
  });

  it("stops before a case that could take the spend over the cap, printing it, and keeps the lines before it", async () => {
    const file = resultsPath();
    // Each OpenRouter call states $0.6: the first case spends $1.2, and the next may cost as much, over the $2 cap.
    const paid = fakePaid({ openRouter: openRouterReplies(0.6), models: () => modelsList(PRICES) });
    const settings = settingsFrom(
      {
        WARDEN_EVAL_OPENROUTER_MODELS: OSS,
        WARDEN_EVAL_GRADER: OSS,
        OPENROUTER_API_KEY: OPENROUTER_KEY,
      },
      file,
      [a!, b!, c!],
    );

    const ran = await run(settings, { fetch: paid.fetch });

    const message = `stopped before ${b!.name} on ${OSS}: $1.200 spent, and a case may cost $1.200, over the $2.000 cap`;
    expect(ran.capped).toEqual({ spentUsd: 1.2, message });
    expect(ran.printed).toContain(message);
    expect(ran.started).toEqual([a!.name]);
    expect(readChatResults(file)).toMatchObject([
      { case: a!.name, cost_usd: 1.2, pass: true, grader: { cost_usd: 0.6 } },
    ]);
    expect(paid.calls.openRouter).toHaveLength(2);
  }, 120_000);

  it("stops before a case whose calls could pass the cap if each answered all of its max_tokens", async () => {
    const file = resultsPath();
    // $1.98 already spent. At $1 in and $5 out per million, a case is estimated at $0.013 (under the $0.02 left), but
    // its answer may cost $0.004 + 2,048 × $0.000005 and its grade $0.004 + 1,024 × $0.000005: $0.023 in all.
    writeFileSync(
      file,
      `${JSON.stringify({
        model: LUNA,
        provider: "openrouter",
        case: c!.name,
        stratum: c!.stratum,
        split: c!.split,
        answer: null,
        refused: false,
        checks: null,
        pass: null,
        input_tokens: null,
        output_tokens: null,
        cost_usd: 1.98,
        ms: 1,
        error: "Ask Warden's model call answered 500",
        at: new Date().toISOString(),
      })}\n`,
    );
    const paid = fakePaid({ openRouter: openRouterReplies(), models: () => modelsList(PRICES) });
    const settings = settingsFrom(
      {
        WARDEN_EVAL_OPENROUTER_MODELS: OSS,
        WARDEN_EVAL_GRADER: OSS,
        OPENROUTER_API_KEY: OPENROUTER_KEY,
      },
      file,
      [a!],
    );

    const ran = await run(settings, { fetch: paid.fetch });

    expect(ran.capped?.message).toBe(
      `stopped before ${a!.name} on ${OSS}: $1.980 spent, and a case may cost $0.023, over the $2.000 cap`,
    );
    expect(paid.calls.openRouter).toEqual([]);
  }, 120_000);
});

describe("assessedCve: a demo Product Finding's CVE id, or none", () => {
  /** Patch's assessments, each read answering with `read`. */
  const assessments = (read: () => Promise<unknown>) =>
    ({ read }) as unknown as Parameters<typeof assessedCve>[0];

  it("reads the assessment's CVE id", async () => {
    const read = () => Promise.resolve({ cve_id: "CVE-2023-36188" });
    await expect(assessedCve(assessments(read), "team", "finding")).resolves.toBe("CVE-2023-36188");
  });

  it.each([
    ["a CVE the snapshot doesn't hold", new CveNotInSnapshot("CVE-2099-0001")],
    ["a Finding with no CVE to assess", new PatchFindingNotFound("finding")],
  ])("is none for %s", async (_row, error) => {
    await expect(
      assessedCve(
        assessments(() => Promise.reject(error)),
        "team",
        "finding",
      ),
    ).resolves.toBeUndefined();
  });

  it("rethrows any other failure", async () => {
    const lost = new Error("Connection terminated unexpectedly");
    await expect(
      assessedCve(
        assessments(() => Promise.reject(lost)),
        "team",
        "finding",
      ),
    ).rejects.toBe(lost);
  });
});

describe("eval:chat's run file", () => {
  /** The run file under vitest, as `eval:chat` runs it, with `variables` over this run's environment. */
  const runFile = (variables: Record<string, string | undefined>) =>
    runCommand(
      [process.execPath, "node_modules/vitest/vitest.mjs", "run", "test/chat-eval-run.test.ts"],
      { WARDEN_EVAL: undefined, ...variables },
      { cwd: SERVER_DIR },
    );

  it("skips without WARDEN_EVAL=1", async () => {
    const { code, output } = await runFile({});

    expect(code).toBe(0);
    expect(output).toMatch(/1 skipped/);
  }, 60_000);
});

describe("readChatResults: the committed results files", () => {
  const resultsDir = join(SERVER_DIR, "..", "docs", "eval", "chat-results");

  // A results file from before #1091 has no no_injected check; it still reads.
  it.each(readdirSync(resultsDir).filter((file) => file.endsWith(".jsonl")))("reads %s", (file) => {
    expect(readChatResults(join(resultsDir, file)).length).toBeGreaterThan(0);
  });
});
