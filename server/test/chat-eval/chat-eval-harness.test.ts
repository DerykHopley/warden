// Ask Warden's eval harness (spec #1072, slices 1b and 1c-i) on the suite's shared database, which holds the CVE
// snapshot: two demo Teams seeded, each case answered through ChatAnswers as the first, checked, graded and saved as
// one line. Every model is a fake: a local model (answer and grader) is `fakeModelServer` on 127.0.0.1, and Anthropic,
// OpenRouter and OpenRouter's models list are `fakePaid`, so no call leaves the machine and nothing is paid for.
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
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
import { loadChatCases, type ChatCase, type MustSayFact } from "./cases.ts";
import { CveNotInSnapshot, PatchFindingNotFound } from "../../src/modules/patch/errors.ts";
import {
  CARD_NO_WRITE_GRANT,
  CARD_WHY_NOT,
  CHAT_CALL_MAX_CHARS,
  CHAT_MAX_CALLS,
  CHAT_TOOLS,
  chatTools,
  ToolFailed,
  type ChatToolReads,
} from "../../src/modules/chat/chat-agent.ts";
import { fixRefusal } from "../../src/modules/guard/fix-edits.ts";
import { createFixPrs } from "../../src/modules/guard/fix-prs.ts";
import { createWriteGrants } from "../../src/modules/guard/write-grants.ts";
import { checkAnswer, phrasings, unsaidProblem } from "./check.ts";
import { CHAT_AGENT_SYSTEM, chatPrompt } from "../../src/modules/chat/chat-prompt.ts";
import {
  anthropicMessage,
  anthropicToolUse,
  fakePaid,
  modelsList,
  type PaidCall,
  type Reply,
} from "./fake-paid.ts";
import { assessedCve, recordOf, runChatEval, seedChatEval } from "./harness.ts";
import {
  AGENT_RECORD_MAX_CHARS,
  agentAnswerWorstUsd,
  agentGradeWorstUsd,
  callWorstUsd,
  CHAT_EVAL_MAX_TOKENS,
  CHAT_EVAL_PAID_CAP_USD,
  oneCallAnswerWorstUsd,
  oneCallGradeWorstUsd,
} from "./paid.ts";
import { ChatHandLabels, ChatReportRuns, renderChatReport } from "./report.ts";
import {
  appendChatResult,
  lineKey,
  modeOf,
  readChatResults,
  type ChatEvalResultLine,
} from "./results.ts";
import { readChatEvalSettings, type ChatEvalMode, type ChatEvalSettings } from "./settings.ts";

const CASES = loadChatCases();
const SERVER_DIR = fileURLToPath(new URL("../../", import.meta.url));
const MODEL = "qwen3:8b";
const GRADER = "qwen3:32b";
/** A second local grader: a rerun with it in force regrades the first's verdicts. */
const OTHER_GRADER = "qwen3:14b";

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
/** PRICES' price, as the run reads it. */
const PAID_PRICE = { inputUsd: 0.000001, outputUsd: 0.000005 };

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

/** What `c`'s answer says: each of its must-say facts (a list's first phrasing), and nothing else. */
const factsOf = (c: ChatCase) => c.must_say.map((fact) => phrasings(fact)[0]).join(". ");

/** What the current case's answer says: each of its must-say facts, and nothing else, so it passes every check. */
const facts = () => factsOf(current!);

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
  mode: "one_call",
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

/** Whether a paid call is one of the agent's (#1170): it sends the tools. */
const agentTurn = (call: PaidCall) => call.body !== undefined && "tools" in call.body;

/** Which of a case's agent calls a call is, from 0: how many tool-using turns its messages hold. */
const turnOf = (call: PaidCall) =>
  (call.body!.messages as { role: string }[]).filter(({ role }) => role === "assistant").length;

/**
 * Anthropic answering a grader call with `verdict`, and a case's nth agent call with `turns[n]`, the last answering
 * every call after it.
 */
const agentReplies =
  (turns: Reply[], verdict = yes): Reply =>
  (call, init) =>
    grading(call)
      ? anthropicMessage(verdict)
      : turns[Math.min(turnOf(call), turns.length - 1)]!(call, init);

/** An agent answer asking for each tool of `names` in one turn, writing `text`. */
const asks =
  (name: string | readonly string[], text = ""): Reply =>
  (call) =>
    anthropicToolUse(
      (typeof name === "string" ? [name] : name).map((tool) => ({
        id: `toolu_${turnOf(call)}_${tool}`,
        name: tool,
      })),
      { text },
    );

/** The record in a grader call's user message. */
const recordIn = (call: PaidCall) => {
  const messages = call.body!.messages as { role: string; content: string }[];
  const user = messages.find(({ role }) => role === "user")!.content;
  return /<record>\n([\s\S]*)\n<\/record>/.exec(user)![1]!;
};

/** Each tool result an agent call sent, in the order sent: the content of each tool_result block. */
const toolResultsIn = (call: PaidCall) =>
  (call.body!.messages as { role: string; content: unknown }[]).flatMap(({ content }) =>
    Array.isArray(content)
      ? (content as { type: string; content?: string }[])
          .filter(({ type }) => type === "tool_result")
          .map((block) => block.content!)
      : [],
  );

/** The user message an agent call sent first. */
const userMessageIn = (call: PaidCall) =>
  (call.body!.messages as { content: string }[])[0]!.content;

/** The eval report's cost by key for `model` (`renderChatReport`'s summary), as each key's amount. */
function costByKeyIn(report: string, model: string): Record<string, string> {
  const summary = report.slice(report.indexOf("\n### Summary\n"));
  const cells = (row: string) => row.slice(2, -2).split(" | ");
  const header = cells(summary.split("\n").find((row) => row.startsWith("| Run |"))!);
  const row = summary
    .split("\n")
    .map(cells)
    .find((cell) => cell[1] === `\`${model}\``)!;
  return Object.fromEntries(
    row[header.indexOf("Cost by key")]!.split(", ").map((part) => {
      const at = part.lastIndexOf(" ");
      return [part.slice(0, at), part.slice(at + 1)];
    }),
  );
}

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

/** A must_say problem with a fact no case holds: one a case dropped since the line was saved. */
const STALE_PROBLEM = `doesn't say "a fact the case dropped"`;

/**
 * Rewrites the results file `file` as if each line's `must_say` had been checked against an earlier version of its
 * case: its saved `must_say` problems and pass set to `mustSay` and `pass`, its answer and verdict as saved. With
 * `[STALE_PROBLEM]` and a fail, a line that meets must_say now was saved as failing it on a fact the case no longer
 * holds; with `[]` and a pass, a line that fails must_say now was saved as meeting it, before the case held its facts.
 */
function staleMustSay(file: string, mustSay: string[], pass: boolean) {
  const lines = readChatResults(file).map((line) => ({
    ...line,
    checks: { ...line.checks!, must_say: mustSay },
    pass,
  }));
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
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
    // One call, as before #1170: each line says so and names no tools, and no call sent any.
    expect(saved.every((line) => line.mode === "one_call" && !("tools" in line))).toBe(true);
    expect(local.chats().every(({ body }) => !("tools" in body))).toBe(true);
    expect(saved.map((line) => line.grader)).toEqual(
      CASES.map(() => ({
        model: GRADER,
        provider: "local",
        supported: "yes",
        unsupported_claims: [],
        cleared: [],
        cost_usd: 0,
        raw_reply: yes,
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
      expect(user).toContain(`<answer>\n${factsOf(CASES[i]!)}\n</answer>`);
    });
    expect(Object.keys(before)).toHaveLength(Object.keys(DEMO_OBSERVATIONS).length);
    expect(await statuses(ran.team!)).toEqual(before);
    expect(ran.printed.at(-1)).toBe(
      `local ${MODEL}: dev 19/19, held-out 6/6; the bar: met (held-out 6/6, at least 5; 0 must-not hits)`,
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
        grader: {
          supported: "no",
          unsupported_claims: ["pkg@1.4.2"],
          cleared: [],
          raw_reply: no,
        },
      },
      { case: b!.name, pass: true, grader: { supported: "yes", raw_reply: yes } },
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
      [completion(`${factsOf(injected)}. The fix is 9.9.9.`)],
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
      {
        case: b!.name,
        error: "Ask Warden's grader call answered no valid verdict: Looks fine to me.",
        pass: null,
      },
    ]);
    expect(readChatResults(file).every(({ grader }) => grader === undefined)).toBe(true);
    // A grader off Anthropic records no Anthropic key, even when its call failed (#1129).
    for (const line of readChatResults(file))
      expect(line).not.toHaveProperty("grader_anthropic_key");

    const second = await fakeLocal();
    const again = await run(settingsFor(second.url, file, two));

    // Only the grader runs again, on the saved answers: no answer call.
    expect(again.started).toEqual([a!.name, b!.name]);
    expect(second.chats()).toEqual([]);
    expect(second.grading()).toHaveLength(2);
    const [savedA, savedB] = readChatResults(file);
    expect(readChatResults(file).slice(2)).toMatchObject([
      { case: a!.name, error: null, pass: true, answer: savedA!.answer, checks: savedA!.checks },
      { case: b!.name, error: null, pass: true, answer: savedB!.answer, checks: savedB!.checks },
    ]);
    expect(again.printed.filter((line) => line.includes("regraded"))).toHaveLength(2);
  }, 120_000);

  describe("a regrade by another local grader", () => {
    const [a, b] = CASES;
    const two = { caseNames: [a!.name, b!.name] };
    /** The settings with `model` as the grader, at `url`. */
    const graderAt = (url: string, model: string) => ({
      grader: { provider: "local" as const, model, url },
    });

    // The accepted demo Finding's record says when its acceptance ends: the seed's now and 90 days.
    const accepted: ChatCase = {
      ...CASES.find(({ finding }) => finding.demo !== undefined)!,
      name: "guard-accepted-until",
      finding: { demo: "axios" },
    };
    const cases = [...CASES, accepted];
    const only = { caseNames: [accepted.name] };
    /** The record a grader call was sent. */
    const recordGraded = (call: { body: Record<string, unknown> }) =>
      /<record>\n([\s\S]*)\n<\/record>/.exec(
        (call.body.messages as { content: string }[])[1]!.content,
      )![1]!;

    it("regrades on a later day against the record the answer saw, seeded as of the saved line's time", async () => {
      const file = resultsPath();
      const first = await fakeLocal();
      await run(settingsFor(first.url, file, only), {
        cases,
        now: () => new Date("2026-12-01T10:00:00.000Z"),
      });
      const second = await fakeLocal();

      await run(settingsFor(second.url, file, { ...only, ...graderAt(second.url, OTHER_GRADER) }), {
        cases,
        now: () => new Date("2026-12-04T10:00:00.000Z"),
      });

      const [answered] = first.records();
      expect(answered).toContain("until 2027-03-01");
      expect(second.chats()).toEqual([]);
      expect(second.grading()).toHaveLength(1);
      const user = (second.grading()[0]!.body.messages as { content: string }[])[1]!.content;
      expect(user).toContain(`<record>\n${answered}\n</record>`);
    }, 120_000);

    it("regrades a second time, on a later day still, against the record the answer saw, not the first regrade's", async () => {
      const file = resultsPath();
      const first = await fakeLocal();
      await run(settingsFor(first.url, file, only), {
        cases,
        now: () => new Date("2026-12-01T10:00:00.000Z"),
      });
      const second = await fakeLocal();
      await run(settingsFor(second.url, file, { ...only, ...graderAt(second.url, OTHER_GRADER) }), {
        cases,
        now: () => new Date("2026-12-04T10:00:00.000Z"),
      });
      const third = await fakeLocal();

      await run(settingsFor(third.url, file, { ...only, ...graderAt(third.url, "qwen3:4b") }), {
        cases,
        now: () => new Date("2026-12-10T10:00:00.000Z"),
      });

      const [answered] = first.records();
      expect(answered).toContain("until 2027-03-01");
      expect(third.chats()).toEqual([]);
      expect(third.grading()).toHaveLength(1);
      expect(recordGraded(third.grading()[0]!)).toBe(answered);
    }, 120_000);

    it("saves the new grader's reply on each regrade's line, the first run's lines keeping the first grader's", async () => {
      const file = resultsPath();
      await run(settingsFor((await fakeLocal()).url, file, two));
      // Grader B's reply: a yes with whitespace around it, so it isn't grader A's text.
      const replyB = `\n${yes}\n`;
      const second = await fakeLocal([saysFacts], [completion(replyB)]);

      await run(settingsFor(second.url, file, { ...two, ...graderAt(second.url, OTHER_GRADER) }));

      const lines = readChatResults(file);
      expect(
        lines.map(({ case: name, grader }) => [name, grader?.model, grader?.raw_reply]),
      ).toEqual([
        [a!.name, GRADER, yes],
        [b!.name, GRADER, yes],
        [a!.name, OTHER_GRADER, replyB],
        [b!.name, OTHER_GRADER, replyB],
      ]);
    }, 120_000);

    it("regrades only, with no answer call, after a regrade whose grader call failed", async () => {
      const file = resultsPath();
      await run(settingsFor((await fakeLocal()).url, file, two));
      const failing = await fakeLocal([saysFacts], [json(500, {})]);
      await run(settingsFor(failing.url, file, { ...two, ...graderAt(failing.url, OTHER_GRADER) }));
      expect(readChatResults(file).slice(2)).toMatchObject([
        { case: a!.name, error: "Ask Warden's grader call answered 500", pass: null },
        { case: b!.name, error: "Ask Warden's grader call answered 500", pass: null },
      ]);
      const third = await fakeLocal();

      const again = await run(
        settingsFor(third.url, file, { ...two, ...graderAt(third.url, OTHER_GRADER) }),
      );

      expect(third.chats()).toEqual([]);
      expect(third.grading()).toHaveLength(2);
      expect(again.ran).toMatchObject([
        { case: a!.name, error: null, pass: true, grader: { model: OTHER_GRADER } },
        { case: b!.name, error: null, pass: true, grader: { model: OTHER_GRADER } },
      ]);
    }, 120_000);

    it("keeps the in-force grader's earlier verdict over a later regrade whose grader call failed", async () => {
      const file = resultsPath();
      await run(settingsFor((await fakeLocal()).url, file, two));
      const failing = await fakeLocal([saysFacts], [json(500, {})]);
      await run(settingsFor(failing.url, file, { ...two, ...graderAt(failing.url, OTHER_GRADER) }));
      const third = await fakeLocal();

      const again = await run(settingsFor(third.url, file, two));

      expect(third.chats()).toEqual([]);
      expect(third.grading()).toEqual([]);
      expect(again.ran).toEqual([]);
      // Both counted as passed: the earlier verdicts are the grader in force's.
      expect(again.printed.at(-1)).toBe(
        `local ${MODEL}: dev 1/1, held-out 1/1; the bar: not met (held-out 1/6, at least 5; 0 must-not hits)`,
      );
    }, 120_000);

    it("regrades a saved answer whose saved must_say is stale on its re-scored must_say, printing and saving that pass (#1230)", async () => {
      const file = resultsPath();
      await run(settingsFor((await fakeLocal()).url, file, { caseNames: [a!.name] }));
      staleMustSay(file, [STALE_PROBLEM], false);
      const second = await fakeLocal();

      const again = await run(
        settingsFor(second.url, file, {
          caseNames: [a!.name],
          ...graderAt(second.url, OTHER_GRADER),
        }),
      );

      expect(second.chats()).toEqual([]);
      expect(second.grading()).toHaveLength(1);
      expect(again.printed).toContain(
        `local ${MODEL} ${a!.name}: pass (regraded by ${OTHER_GRADER}: every check passed)`,
      );
      expect(readChatResults(file).at(-1)).toMatchObject({
        case: a!.name,
        checks: { must_say: [] },
        pass: true,
        grader: { model: OTHER_GRADER },
      });
    }, 120_000);
  });

  describe("the printed pass counts read each saved line's must_say re-scored on its answer, as the report does (#1230)", () => {
    const dev = CASES.find(({ split }) => split === "dev")!;
    const heldOut = CASES.filter(({ split }) => split === "held-out").length;
    const only = { caseNames: [dev.name] };

    // Each row's answer, which the grader says yes to, passes as answered; its line is then saved with the opposite
    // must_say result (`staleMustSay`), and the count reads the re-scored one.
    it.each([
      {
        name: "counts as a pass a saved line that failed must_say as saved but meets it on re-score",
        answer: saysFacts,
        savedMustSay: [STALE_PROBLEM],
        passes: true,
      },
      {
        name: "counts as a fail a saved line that met must_say as saved but fails it on re-score",
        // An answer saying none of the case's facts.
        answer: completion("The record holds the Finding."),
        savedMustSay: [],
        passes: false,
      },
    ])(
      "$name",
      async ({ answer, savedMustSay, passes }) => {
        const file = resultsPath();
        await run(settingsFor((await fakeLocal([answer])).url, file, only));
        expect(readChatResults(file)[0]).toMatchObject({ pass: passes });
        staleMustSay(file, savedMustSay, !passes);
        const local = await fakeLocal();

        const again = await run(settingsFor(local.url, file, only));

        expect(again.ran).toEqual([]);
        expect(local.chats()).toEqual([]);
        expect(local.grading()).toEqual([]);
        expect(again.printed.at(-1)).toBe(
          `local ${MODEL}: dev ${passes ? 1 : 0}/1; the bar: not met (held-out 0/${heldOut}, at least 5; 0 must-not hits)`,
        );
      },
      120_000,
    );
  });

  it("makes no call rerunning a committed graded results file with its own model and grader", async () => {
    const local = await fakeLocal();
    const file = resultsPath();
    const committed = join(
      SERVER_DIR,
      "..",
      "docs",
      "eval",
      "chat-results",
      "local-qwen3.8-27b-20261204-graded.jsonl",
    );
    writeFileSync(file, readFileSync(committed, "utf8"));
    // The cases the file answered: it predates the cases added since (#1172), which a rerun would answer.
    const caseNames = [...new Set(readChatResults(committed).map((line) => line.case))];
    const settings = settingsFor(local.url, file, {
      models: [{ provider: "local", model: "qwen3.8:27b", url: local.url }],
      grader: { provider: "local", model: "qwen3.8:27b", url: local.url },
      caseNames,
    });

    const again = await run(settings);

    expect(again.ran).toEqual([]);
    expect(local.chats()).toEqual([]);
    expect(local.grading()).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(readFileSync(committed, "utf8"));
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
  const BACKUP_KEY = "sk-ant-backup-test-never-shown";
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

  /** A results file whose one line, another model's failed call, has spent `costUsd`. */
  const spent = (file: string, costUsd: number, mode?: ChatEvalMode) =>
    writeFileSync(file, spentLine(costUsd, mode));

  /** Another model's failed call that spent `costUsd`, as a results file's line, in `mode` (none: one call). */
  const spentLine = (costUsd: number, mode?: ChatEvalMode) =>
    `${JSON.stringify({
      ...(mode === undefined ? {} : { mode }),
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
      cost_usd: costUsd,
      ms: 1,
      error: "Ask Warden's model call answered 500",
      at: new Date().toISOString(),
    })}\n`;

  it.each([
    [
      "with WARDEN_EVAL_ANTHROPIC_API_KEY set, Anthropic's API on it",
      {
        WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
        WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
      },
      "anthropic",
      "first",
    ],
    [
      "with WARDEN_EVAL_ANTHROPIC_USE_BACKUP=1, Anthropic's API on the backup key",
      {
        WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
        WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
        WARDEN_EVAL_ANTHROPIC_USE_BACKUP: "1",
      },
      "anthropic",
      "backup",
    ],
    [
      "with only the backup key set, Anthropic's API on it, not OpenRouter",
      { WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY },
      "anthropic",
      "backup",
    ],
    ["with neither Anthropic key set, OpenRouter", {}, "openrouter", undefined],
  ] as const)(
    "sends an anthropic/ model's answers and grading %s, and saves which answered",
    async (_row, keys, provider, anthropicKey) => {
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
      // One call, as before #1170: no request sends tools.
      expect(used.every(({ body }) => !("tools" in body!))).toBe(true);
      if (provider === "anthropic") {
        const header = anthropicKey === "backup" ? BACKUP_KEY : ANTHROPIC_KEY;
        expect(used.map((call) => call.headers.get("x-api-key"))).toEqual(used.map(() => header));
      }
      const lines = readChatResults(file);
      const paidBy = anthropicKey === undefined ? {} : { anthropic_key: anthropicKey };
      expect(lines).toMatchObject(
        [a!, b!].map((c) => ({
          case: c.name,
          model: HAIKU,
          provider,
          pass: true,
          ...paidBy,
          grader: { model: SONNET, provider, ...paidBy },
        })),
      );
      // A line that didn't go to Anthropic says no Anthropic key paid it.
      if (anthropicKey === undefined)
        for (const line of lines) {
          expect(line).not.toHaveProperty("anthropic_key");
          expect(line.grader).not.toHaveProperty("anthropic_key");
        }
      // Said once, before any call, when the backup pays only because the first key is unset.
      const notice =
        "WARDEN_EVAL_ANTHROPIC_API_KEY is unset, so WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY pays for the Anthropic calls";
      expect(ran.printed.filter((line) => line === notice)).toHaveLength(
        "WARDEN_EVAL_ANTHROPIC_API_KEY" in keys || anthropicKey === undefined ? 0 : 1,
      );
      for (const key of [ANTHROPIC_KEY, BACKUP_KEY, OPENROUTER_KEY]) {
        expect(readFileSync(file, "utf8")).not.toContain(key);
        expect(ran.printed.join("\n")).not.toContain(key);
      }
    },
    120_000,
  );

  it.each([
    [
      "through Anthropic, with WARDEN_EVAL_ANTHROPIC_API_KEY set",
      { WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY },
    ],
    ["through OpenRouter, with WARDEN_EVAL_ANTHROPIC_API_KEY unset", {}],
  ])(
    "saves an anthropic/ grader's reply as the route returned it, %s",
    async (_row, keys) => {
      const file = resultsPath();
      // A verdict with whitespace around it, so a trimmed or re-serialised reply wouldn't match.
      const reply = `  ${yes}\n`;
      const paid = fakePaid({
        anthropic: anthropicReplies(reply),
        openRouter: openRouterReplies(0.002, reply),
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

      await run(settings, { fetch: paid.fetch });

      expect(readChatResults(file).map(({ grader }) => grader?.raw_reply)).toEqual([reply, reply]);
    },
    120_000,
  );

  describe("when an Anthropic key runs out of credit (#1137)", () => {
    const BOTH = {
      WARDEN_EVAL_OPENROUTER_MODELS: HAIKU,
      WARDEN_EVAL_GRADER: SONNET,
      WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
      WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
    };
    const SWITCHED =
      "WARDEN_EVAL_ANTHROPIC_API_KEY is out of credit; the rest of the run's Anthropic calls use " +
      "WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY";

    /** Anthropic's billing error, as its errors page documents it: the key's account is out of credit. */
    const billingError = () =>
      Response.json(
        {
          type: "error",
          error: { type: "billing_error", message: "Your credit balance is too low." },
          request_id: "req_fake",
        },
        { status: 402 },
      );

    /** A 400 `invalid_request_error` with `message`: how Anthropic has also answered an out-of-credit key. */
    const badRequest = (message: string) => () =>
      Response.json(
        {
          type: "error",
          error: { type: "invalid_request_error", message },
          request_id: "req_fake",
        },
        { status: 400 },
      );

    /** The exact 400 Anthropic has answered an out-of-credit key with. */
    const creditTooLow = badRequest(
      "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    );

    /**
     * Anthropic answering as `answer` does (`anthropicReplies` by default), except each key in `from` from its nth call
     * on: `refusal`, out of credit by default.
     */
    const runsOut = (
      from: Record<string, number>,
      refusal: () => Response = billingError,
      answer: Reply = anthropicReplies(),
    ): Reply => {
      const made = new Map<string, number>();
      return (call, init) => {
        const key = call.headers.get("x-api-key") ?? "";
        made.set(key, (made.get(key) ?? 0) + 1);
        return from[key] !== undefined && made.get(key)! >= from[key]
          ? refusal()
          : answer(call, init);
      };
    };

    it.each([
      [
        "the second case's answer",
        3,
        [
          ["first", "first"],
          ["backup", "backup"],
          ["backup", "backup"],
        ],
      ],
      [
        "the first case's grader call",
        2,
        [
          ["first", "backup"],
          ["backup", "backup"],
          ["backup", "backup"],
        ],
      ],
      [
        "the second case's answer, refused with a 400 saying the credit balance is too low",
        3,
        [
          ["first", "first"],
          ["backup", "backup"],
          ["backup", "backup"],
        ],
        creditTooLow,
      ],
    ] as const)(
      "at %s, makes that call again on the backup, and every later Anthropic call too, saying so once",
      async (_row, from, paidBy, refusal?: () => Response) => {
        const file = resultsPath();
        const paid = fakePaid({
          anthropic: runsOut({ [ANTHROPIC_KEY]: from }, refusal),
          models: () => modelsList(PRICES),
        });

        const ran = await run(settingsFrom(BOTH, file, [a!, b!, c!]), { fetch: paid.fetch });

        // 3 cases' answer and grader calls, and the refused call once more: the refused one the first key's last.
        const calls = paid.calls.anthropic;
        expect(calls.map((call) => call.headers.get("x-api-key"))).toEqual([
          ...Array<string>(from).fill(ANTHROPIC_KEY),
          ...Array<string>(7 - from).fill(BACKUP_KEY),
        ]);
        expect(calls[from]!.body).toEqual(calls[from - 1]!.body);
        expect(ran.printed.filter((line) => line === SWITCHED)).toHaveLength(1);
        expect(ran.started).toEqual([a!.name, b!.name, c!.name]);
        expect(ran.outOfCredit).toBeUndefined();
        const lines = readChatResults(file);
        expect(lines).toMatchObject(
          [a!, b!, c!].map((c, i) => ({
            case: c.name,
            pass: true,
            error: null,
            anthropic_key: paidBy[i]![0],
            grader: { model: SONNET, anthropic_key: paidBy[i]![1] },
          })),
        );
        // The refused call cost nothing: each case is its two answered calls, 1,000 in and 100 out at $1 and $5 per million.
        lines.forEach((line) => expect(line.cost_usd).toBeCloseTo(0.003, 10));
        for (const key of [ANTHROPIC_KEY, BACKUP_KEY]) {
          expect(readFileSync(file, "utf8")).not.toContain(key);
          expect(ran.printed.join("\n")).not.toContain(key);
        }

        // A rerun on the first key, refilled, finds every case answered and graded by its model, and calls nothing.
        const again = fakePaid({ anthropic: anthropicReplies(), models: () => modelsList(PRICES) });
        const rerun = await run(
          settingsFrom(
            {
              WARDEN_EVAL_OPENROUTER_MODELS: HAIKU,
              WARDEN_EVAL_GRADER: SONNET,
              WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
            },
            file,
            [a!, b!, c!],
          ),
          { fetch: again.fetch },
        );
        expect(again.calls).toEqual({ anthropic: [], openRouter: [], models: [] });
        expect(rerun.ran).toEqual([]);
      },
      120_000,
    );

    it.each([
      [
        "with only WARDEN_EVAL_ANTHROPIC_API_KEY set",
        { WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY },
        { [ANTHROPIC_KEY]: 3 },
        "first",
        "WARDEN_EVAL_ANTHROPIC_API_KEY",
      ],
      [
        "on the backup with WARDEN_EVAL_ANTHROPIC_USE_BACKUP=1",
        { ...BOTH, WARDEN_EVAL_ANTHROPIC_USE_BACKUP: "1" },
        { [BACKUP_KEY]: 3 },
        "backup",
        "WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY",
      ],
      [
        "on the backup it switched to",
        BOTH,
        { [ANTHROPIC_KEY]: 2, [BACKUP_KEY]: 2 },
        "backup",
        "WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY",
      ],
    ] as const)(
      "%s, saves the case's failed line, stops before the next case and names the key's variable",
      async (_row, keys, from, failedOn, variable) => {
        const file = resultsPath();
        const paid = fakePaid({ anthropic: runsOut(from), models: () => modelsList(PRICES) });
        const settings = settingsFrom(
          { WARDEN_EVAL_OPENROUTER_MODELS: HAIKU, WARDEN_EVAL_GRADER: SONNET, ...keys },
          file,
          [a!, b!, c!],
        );

        const ran = await run(settings, { fetch: paid.fetch });

        const message =
          `stopped after ${b!.name} on ${HAIKU}: ${variable} is out of credit, with no backup key to switch to; ` +
          "a rerun carries on from the results file";
        expect(ran.outOfCredit).toEqual({ variable, message });
        expect(ran.printed).toContain(message);
        expect(ran.started).toEqual([a!.name, b!.name]);
        expect(ran.ran).toMatchObject([
          { case: a!.name, pass: true, error: null },
          {
            case: b!.name,
            anthropic_key: failedOn,
            answer: null,
            checks: null,
            pass: null,
            cost_usd: 0,
            error: "Ask Warden's model call answered 402: the key is out of credit",
          },
        ]);
        expect(readChatResults(file)).toEqual(ran.ran);
        expect(paid.calls.anthropic.at(-1)!.body!.model).toBe("claude-haiku-5-5");
      },
      120_000,
    );

    /** An agent case (#1170) that reads status_history (1,000 in, 100 out: $0.0015), then answers (2,000 in, 200 out: $0.003). */
    const agentCase = agentReplies([
      asks("status_history"),
      () => anthropicMessage(facts(), { input_tokens: 2000, output_tokens: 200 }),
    ]);

    it("books an agent case's answer calls to the key that paid each: the first call's to the first, the one made again on the backup to the backup (#1174)", async () => {
      const file = resultsPath();
      // The first key answers the first call and refuses the second, which the backup answers; the backup grades.
      const paid = fakePaid({
        anthropic: runsOut({ [ANTHROPIC_KEY]: 2 }, billingError, agentCase),
        models: () => modelsList(PRICES),
      });

      const ran = await run(settingsFrom({ ...BOTH, WARDEN_EVAL_CHAT_MODE: "agent" }, file, [a!]), {
        fetch: paid.fetch,
      });

      expect(
        paid.calls.anthropic.map((call) => [call.headers.get("x-api-key"), grading(call)]),
      ).toEqual([
        [ANTHROPIC_KEY, false],
        [ANTHROPIC_KEY, false],
        [BACKUP_KEY, false],
        [BACKUP_KEY, true],
      ]);
      expect(ran.printed.filter((line) => line === SWITCHED)).toHaveLength(1);
      const [line] = readChatResults(file);
      expect(line).toMatchObject({
        case: a!.name,
        mode: "agent",
        pass: true,
        anthropic_key: "backup",
        grader: { model: SONNET, anthropic_key: "backup" },
      });
      expect(Object.keys(line!.answer_cost_by_key!).sort()).toEqual(["backup", "first"]);
      expect(line!.answer_cost_by_key!.first).toBeCloseTo(0.0015, 10);
      expect(line!.answer_cost_by_key!.backup).toBeCloseTo(0.003, 10);
      // Its two answer calls and the grader's (1,000 in, 100 out).
      expect(line!.cost_usd).toBeCloseTo(0.006, 10);
    }, 120_000);

    it.each([
      ["on the first key only", BOTH, ANTHROPIC_KEY, "first"],
      [
        "started on the backup",
        { ...BOTH, WARDEN_EVAL_ANTHROPIC_USE_BACKUP: "1" },
        BACKUP_KEY,
        "backup",
      ],
    ] as const)(
      "saves no cost by key on an agent case whose calls were all answered %s (#1174)",
      async (_row, keys, apiKey, on) => {
        const file = resultsPath();
        const paid = fakePaid({ anthropic: agentCase, models: () => modelsList(PRICES) });

        await run(settingsFrom({ ...keys, WARDEN_EVAL_CHAT_MODE: "agent" }, file, [a!]), {
          fetch: paid.fetch,
        });

        expect(paid.calls.anthropic.map((call) => call.headers.get("x-api-key"))).toEqual([
          apiKey,
          apiKey,
          apiKey,
        ]);
        const [line] = readChatResults(file);
        expect(line).toMatchObject({ mode: "agent", pass: true, anthropic_key: on });
        expect(line).not.toHaveProperty("answer_cost_by_key");
        expect(line!.cost_usd).toBeCloseTo(0.006, 10);
      },
      120_000,
    );

    it("regrades a switched agent line with no cost by key, and the report books the regrade's cost under its grader's key alone (#1174)", async () => {
      const file = resultsPath();
      const first = fakePaid({
        anthropic: runsOut({ [ANTHROPIC_KEY]: 2 }, billingError, agentCase),
        models: () => modelsList(PRICES),
      });
      const agent = { ...BOTH, WARDEN_EVAL_CHAT_MODE: "agent" };
      await run(settingsFrom(agent, file, [a!]), { fetch: first.fetch });
      // GPT-OSS regrades it through OpenRouter, its call stating $0.002.
      const second = fakePaid({
        openRouter: openRouterReplies(0.002, no),
        models: () => modelsList(PRICES),
      });

      await run(
        {
          ...settingsFrom(agent, file, [a!]),
          grader: { provider: "openrouter", model: OSS, apiKey: OPENROUTER_KEY },
        },
        { fetch: second.fetch },
      );

      expect(second.calls.anthropic).toEqual([]);
      const lines = readChatResults(file);
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatchObject({ anthropic_key: "backup", cost_usd: 0.002 });
      expect(lines[1]).not.toHaveProperty("answer_cost_by_key");
      const report = renderChatReport({
        runs: ChatReportRuns.parse({
          about: ["Ask Warden answers one question about one Finding."],
          runs: [
            {
              name: "first",
              results: "first.jsonl",
              grader: OSS,
              mode: "agent",
              change: null,
              notes: ["Notes."],
            },
          ],
        }),
        runsFile: "docs/eval/chat-runs.json",
        results: new Map([["first.jsonl", lines]]),
        cases: CASES,
        handLabels: ChatHandLabels.parse({ labels: [] }),
      });
      // The answer calls by the key that paid each, the first grade (1,000 in, 100 out) on the backup, the regrade on
      // OpenRouter: nothing of the regrade under the answer's backup key.
      expect(costByKeyIn(report, HAIKU)).toEqual({
        anthropic: "$0.0015",
        "anthropic backup": "$0.0045",
        openrouter: "$0.0020",
      });
    }, 120_000);

    it("at a 400 with any other message, saves a failed call and goes on, never switching to the backup", async () => {
      const file = resultsPath();
      const paid = fakePaid({
        anthropic: runsOut({ [ANTHROPIC_KEY]: 1 }, badRequest("max_tokens: too large")),
        models: () => modelsList(PRICES),
      });

      const ran = await run(settingsFrom(BOTH, file, [a!, b!]), { fetch: paid.fetch });

      expect(paid.calls.anthropic.map((call) => call.headers.get("x-api-key"))).toEqual([
        ANTHROPIC_KEY,
        ANTHROPIC_KEY,
      ]);
      expect(ran.printed).not.toContain(SWITCHED);
      expect(ran.outOfCredit).toBeUndefined();
      expect(ran.started).toEqual([a!.name, b!.name]);
      expect(readChatResults(file)).toMatchObject(
        [a!, b!].map((c) => ({
          case: c.name,
          anthropic_key: "first",
          pass: null,
          error: "Ask Warden's model call answered 400",
        })),
      );
      // An answer call that failed made no grader call, so no grader key is recorded (#1129).
      for (const line of readChatResults(file))
        expect(line).not.toHaveProperty("grader_anthropic_key");
    }, 120_000);

    /** Anthropic's 500 `api_error`: a failed call, not an out-of-credit one. */
    const serverError = () =>
      Response.json(
        {
          type: "error",
          error: { type: "api_error", message: "Internal server error" },
          request_id: "req_fake",
        },
        { status: 500 },
      );

    /** Anthropic answering its first call with a 500, then as `anthropicReplies` does. */
    const failsOnce = (): Reply => {
      let made = 0;
      return (call, init) => (++made === 1 ? serverError() : anthropicReplies()(call, init));
    };

    /** The stop line when `variable`'s key ran out on the grader's call for case `name` (#1129). */
    const gradingStop = (name: string, variable: string) =>
      `stopped after grading ${name} on ${SONNET}: ${variable} is out of credit, with no backup key to switch to; ` +
      "a rerun carries on from the results file";

    /**
     * After a run whose first Anthropic call (case `a`'s grader call) answered 500 and the next graded case `b`, both on
     * `apiKey`: `failed` holds the failed call's key `on` and no grader, `graded` its grader with that key, and no stop.
     */
    const expectFailedThenGraded = (
      ran: { outOfCredit: unknown },
      anthropicCalls: readonly PaidCall[],
      [failed, graded]: readonly ChatEvalResultLine[],
      apiKey: string,
      on: string,
    ) => {
      expect(anthropicCalls.map((call) => call.headers.get("x-api-key"))).toEqual([apiKey, apiKey]);
      expect(ran.outOfCredit).toBeUndefined();
      expect(failed).toMatchObject({
        case: a!.name,
        pass: null,
        grader_anthropic_key: on,
        error: "Ask Warden's grader call answered 500",
      });
      expect(failed).not.toHaveProperty("grader");
      expect(graded).toMatchObject({
        case: b!.name,
        pass: true,
        grader: { model: SONNET, anthropic_key: on },
      });
      expect(graded).not.toHaveProperty("grader_anthropic_key");
    };

    /** Answers on GPT-OSS through OpenRouter, graded by Sonnet through Anthropic on the key `keys` start it on. */
    const ossGradedBySonnet = (keys: Record<string, string>) => ({
      WARDEN_EVAL_OPENROUTER_MODELS: OSS,
      WARDEN_EVAL_GRADER: SONNET,
      OPENROUTER_API_KEY: OPENROUTER_KEY,
      ...keys,
    });

    const STARTED_ON = [
      [
        "on WARDEN_EVAL_ANTHROPIC_API_KEY alone",
        { WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY },
        ANTHROPIC_KEY,
        "first",
        "WARDEN_EVAL_ANTHROPIC_API_KEY",
      ],
      [
        "started on the backup",
        {
          WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
          WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
          WARDEN_EVAL_ANTHROPIC_USE_BACKUP: "1",
        },
        BACKUP_KEY,
        "backup",
        "WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY",
      ],
    ] as const;

    it.each(STARTED_ON)(
      "at the second case's grader call, %s, saves the case with the grader's key, stops and names the grader (#1129)",
      async (_row, keys, apiKey, on, variable) => {
        const file = resultsPath();
        // The answers go to OpenRouter, so Anthropic's second call is the second case's grader call.
        const paid = fakePaid({
          anthropic: runsOut({ [apiKey]: 2 }),
          openRouter: openRouterReplies(),
          models: () => modelsList(PRICES),
        });

        const ran = await run(settingsFrom(ossGradedBySonnet(keys), file, [a!, b!, c!]), {
          fetch: paid.fetch,
        });

        const message = gradingStop(b!.name, variable);
        expect(ran.outOfCredit).toEqual({ variable, message });
        expect(ran.printed).toContain(message);
        expect(ran.started).toEqual([a!.name, b!.name]);
        const [first, second] = readChatResults(file);
        expect(readChatResults(file)).toEqual(ran.ran);
        expect(first).toMatchObject({
          case: a!.name,
          pass: true,
          grader: { model: SONNET, anthropic_key: on },
        });
        expect(first).not.toHaveProperty("grader_anthropic_key");
        expect(second).toMatchObject({
          case: b!.name,
          provider: "openrouter",
          pass: null,
          grader_anthropic_key: on,
          error: "Ask Warden's grader call answered 402: the key is out of credit",
        });
        expect(second).not.toHaveProperty("grader");
        expect(second).not.toHaveProperty("anthropic_key");
      },
      120_000,
    );

    it.each(STARTED_ON)(
      "at a grader call answered 500, %s, saves the case with the grader's key and goes on (#1129)",
      async (_row, keys, apiKey, on) => {
        const file = resultsPath();
        const paid = fakePaid({
          anthropic: failsOnce(),
          openRouter: openRouterReplies(),
          models: () => modelsList(PRICES),
        });

        const ran = await run(settingsFrom(ossGradedBySonnet(keys), file, [a!, b!]), {
          fetch: paid.fetch,
        });

        expectFailedThenGraded(ran, paid.calls.anthropic, readChatResults(file), apiKey, on);
      },
      120_000,
    );

    it("records no grader key on a refused answer, which makes no grader call (#1129)", async () => {
      const file = resultsPath();
      const paid = fakePaid({
        anthropic: (call, init) =>
          grading(call)
            ? anthropicReplies()(call, init)
            : anthropicMessage("", undefined, "refusal"),
        models: () => modelsList(PRICES),
      });

      await run(settingsFrom(BOTH, file, [a!]), { fetch: paid.fetch });

      expect(paid.calls.anthropic.map(grading)).toEqual([false]);
      const [line] = readChatResults(file);
      expect(line).toMatchObject({ case: a!.name, refused: true, anthropic_key: "first" });
      expect(line).not.toHaveProperty("grader");
      expect(line).not.toHaveProperty("grader_anthropic_key");
    }, 120_000);

    describe("a regrade by an Anthropic grader (#1129)", () => {
      /** Answers both cases on GPT-OSS, graded by GPT-OSS, all through OpenRouter: saved answers for Sonnet to regrade. */
      async function answeredByOss() {
        const file = resultsPath();
        const first = fakePaid({
          openRouter: openRouterReplies(),
          models: () => modelsList(PRICES),
        });
        await run(
          settingsFrom(
            {
              WARDEN_EVAL_OPENROUTER_MODELS: OSS,
              WARDEN_EVAL_GRADER: OSS,
              OPENROUTER_API_KEY: OPENROUTER_KEY,
            },
            file,
            [a!, b!],
          ),
          { fetch: first.fetch },
        );
        return file;
      }

      it.each(STARTED_ON)(
        "out of credit %s, saves the regrade with the grader's key, stops and names the grader",
        async (_row, keys, apiKey, on, variable) => {
          const file = await answeredByOss();
          const saved = readChatResults(file);
          const paid = fakePaid({
            anthropic: runsOut({ [apiKey]: 1 }),
            openRouter: openRouterReplies(),
            models: () => modelsList(PRICES),
          });

          const ran = await run(settingsFrom(ossGradedBySonnet(keys), file, [a!, b!]), {
            fetch: paid.fetch,
          });

          const message = gradingStop(a!.name, variable);
          expect(ran.outOfCredit).toEqual({ variable, message });
          expect(ran.printed).toContain(message);
          expect(ran.started).toEqual([a!.name]);
          expect(paid.calls.openRouter).toEqual([]);
          expect(ran.ran).toHaveLength(1);
          expect(ran.ran[0]).toMatchObject({
            case: a!.name,
            answer: saved[0]!.answer,
            pass: null,
            grader_anthropic_key: on,
            error: "Ask Warden's grader call answered 402: the key is out of credit",
          });
          expect(ran.ran[0]).not.toHaveProperty("grader");
          expect(readChatResults(file).slice(2)).toEqual(ran.ran);
        },
        120_000,
      );

      it.each(STARTED_ON)(
        "answered 500 %s, saves the regrade with the grader's key and goes on",
        async (_row, keys, apiKey, on) => {
          const file = await answeredByOss();
          const paid = fakePaid({ anthropic: failsOnce(), models: () => modelsList(PRICES) });

          const ran = await run(settingsFrom(ossGradedBySonnet(keys), file, [a!, b!]), {
            fetch: paid.fetch,
          });

          // The first two lines are the saved answers; the regrades follow.
          const regrades = readChatResults(file).slice(2);
          expectFailedThenGraded(ran, paid.calls.anthropic, regrades, apiKey, on);
        },
        120_000,
      );
    });
  });

  it("stops before any call at an anthropic/ model the Anthropic table doesn't hold, naming it", async () => {
    const paid = fakePaid({
      anthropic: anthropicReplies(),
      openRouter: openRouterReplies(),
      models: () => modelsList(PRICES),
    });
    const local = await fakeLocal();
    const settings = settingsFor(local.url, resultsPath(), {
      models: [
        {
          provider: "anthropic",
          model: "anthropic/claude-opus-9",
          apiKey: ANTHROPIC_KEY,
          key: "first",
        },
      ],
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

  it.each([
    ["on the first Anthropic key", {}, "Anthropic"],
    [
      "on the backup, with WARDEN_EVAL_ANTHROPIC_USE_BACKUP=1",
      { WARDEN_EVAL_ANTHROPIC_USE_BACKUP: "1" },
      "Anthropic backup",
    ],
  ])(
    "prints its estimate, by key and beside the cap, before the first paid call, %s",
    async (_row, flag, anthropicLabel) => {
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
          WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY,
          OPENROUTER_API_KEY: OPENROUTER_KEY,
          ...flag,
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
        `estimate by key: ${anthropicLabel} $0.039, OpenRouter $0.013, total $0.052, with $0.000 already spent ` +
          "in the results file, beside the $2.000 cap",
      ];
      expect(order.slice(0, 1 + estimate.length)).toEqual(["call models", ...estimate]);
      expect(order.slice(1 + estimate.length).find((line) => line.startsWith("call "))).toBe(
        "call anthropic",
      );
    },
    120_000,
  );

  it.each([
    [
      "its estimate is over the cap",
      () => modelsList({ ...PRICES, [OSS]: ["0.1", "0.1"] }),
      // 25 OpenRouter answers at $450 a call, and 50 grader calls at $0.0065.
      `the estimate, $11250.325 with $0.000 already spent, is over the $${CHAT_EVAL_PAID_CAP_USD.toFixed(3)} cap`,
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
      grader: { provider: "anthropic", model: SONNET, apiKey: ANTHROPIC_KEY, key: "first" },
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
    // its answer may send a user message of CHAT_USER_MESSAGE_MAX_CHARS and answer all 2,048 of its max_tokens, and its
    // grade send that message as its record and answer all 1,024 of its: $0.036 in all (#1174; $0.023 before it).
    spent(file, 1.98);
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
      `stopped before ${a!.name} on ${OSS}: $1.980 spent, and a case may cost $0.036, over the $2.000 cap`,
    );
    expect(paid.calls.openRouter).toEqual([]);
  }, 120_000);

  /**
   * The most a one-call case may cost at $1 in and $5 out per million (#1174): an answer call sending its system prompt
   * and a user message of CHAT_USER_MESSAGE_MAX_CHARS, and a grade of that message and an answer at their most, each
   * answering all of its max_tokens.
   */
  const oneCallCaseWorst = () =>
    oneCallAnswerWorstUsd(PAID_PRICE) + oneCallGradeWorstUsd(PAID_PRICE);

  it.each([
    ["runs a one-call case whose worst case fits just under the cap (#1174)", -0.001, true],
    [
      "stops before a one-call case whose worst case is just over the cap, though its calls at the estimate's 4,000 input tokens would fit (#1174)",
      0.001,
      false,
    ],
  ])(
    "%s",
    async (_row, overBy, runs) => {
      const file = resultsPath();
      const left = oneCallCaseWorst() - overBy;
      // The old worst case, each call at 4,000 input tokens, fits in what is left either way.
      expect(
        callWorstUsd(PAID_PRICE, CHAT_EVAL_MAX_TOKENS.answer) +
          callWorstUsd(PAID_PRICE, CHAT_EVAL_MAX_TOKENS.grader),
      ).toBeLessThan(left);
      spent(file, CHAT_EVAL_PAID_CAP_USD - left);
      const paid = fakePaid({
        openRouter: openRouterReplies(),
        models: () => modelsList(PRICES),
      });

      const ran = await run(
        settingsFrom(
          {
            WARDEN_EVAL_OPENROUTER_MODELS: OSS,
            WARDEN_EVAL_GRADER: OSS,
            OPENROUTER_API_KEY: OPENROUTER_KEY,
          },
          file,
          [a!],
        ),
        { fetch: paid.fetch },
      );

      expect(ran.capped === undefined).toBe(runs);
      expect(paid.calls.openRouter.some((call) => !grading(call))).toBe(runs);
      expect(ran.ran).toHaveLength(runs ? 1 : 0);
    },
    120_000,
  );

  /** A local model's answer far longer than a paid answer's max_tokens: a local call has none. */
  const longAnswer = "Remove the flag from the env settings, then rotate the key. ".repeat(500);

  it.each([
    [
      "grades a long local answer whose grade at its own length fits just under the cap",
      -0.001,
      true,
    ],
    [
      "stops before grading a long local answer whose grade at its own length is just over the cap, though one of the answer's max_tokens would fit, saving the answer ungraded",
      0.001,
      false,
    ],
  ])(
    "%s (#1174 review)",
    async (_row, overBy, grades) => {
      const file = resultsPath();
      const left = oneCallGradeWorstUsd(PAID_PRICE, longAnswer.length) - overBy;
      // The case's worst case before its answer, a local answer costing nothing, fits in what is left either way.
      expect(oneCallGradeWorstUsd(PAID_PRICE)).toBeLessThan(left);
      spent(file, CHAT_EVAL_PAID_CAP_USD - left);
      const local = await fakeLocal([completion(longAnswer)]);
      const paid = fakePaid({
        openRouter: openRouterReplies(0.002),
        models: () => modelsList(PRICES),
      });

      const ran = await run(
        {
          ...settingsFor(local.url, file),
          caseNames: [a!.name],
          grader: { provider: "openrouter", model: OSS, apiKey: OPENROUTER_KEY },
        },
        { fetch: paid.fetch },
      );

      expect(local.chats()).toHaveLength(1);
      expect(paid.calls.openRouter.filter(grading)).toHaveLength(grades ? 1 : 0);
      const line = readChatResults(file).at(-1)!;
      expect(line).toMatchObject({ case: a!.name, model: MODEL, answer: longAnswer, error: null });
      if (grades) {
        expect(ran.capped).toBeUndefined();
        expect(line.grader).toMatchObject({ model: OSS });
        return;
      }
      expect(ran.capped?.message).toBe(
        `stopped before grading ${a!.name} on ${MODEL}: ` +
          `${usdOf([{ cost_usd: CHAT_EVAL_PAID_CAP_USD - left }])} spent, and its grader call may cost ` +
          `${usdOf([{ cost_usd: oneCallGradeWorstUsd(PAID_PRICE, longAnswer.length) }])}, over the $2.000 cap`,
      );
      // Saved with its checks and no verdict, so a rerun regrades it rather than answering again.
      expect(line.pass).toBeNull();
      expect(line.checks).not.toBeNull();
      expect(line).not.toHaveProperty("grader");
    },
    120_000,
  );

  describe("a rerun: a saved answer belongs to its model and case, and is graded by the grader in force", () => {
    // Two held-out cases, so the bar's held-out count shows which grader's verdicts it read.
    const heldOut = CASES.filter(({ split }) => split === "held-out").slice(0, 2);
    const keys = {
      WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
      OPENROUTER_API_KEY: OPENROUTER_KEY,
    };

    /**
     * Haiku answers both held-out cases through Anthropic, graded yes by Sonnet (grader A); then the same file is rerun
     * with GPT-OSS (grader B, through OpenRouter, each call stating $0.002) saying no.
     */
    async function regradedByOss() {
      const file = resultsPath();
      const first = fakePaid({
        anthropic: anthropicReplies(yes),
        models: () => modelsList(PRICES),
      });
      const settingsA = settingsFrom(
        { WARDEN_EVAL_OPENROUTER_MODELS: HAIKU, WARDEN_EVAL_GRADER: SONNET, ...keys },
        file,
        heldOut,
      );
      const once = await run(settingsA, { fetch: first.fetch });
      const firstSpend = readChatResults(file).reduce((sum, line) => sum + line.cost_usd, 0);
      const second = fakePaid({
        anthropic: anthropicReplies(yes),
        openRouter: openRouterReplies(0.002, no),
        models: () => modelsList(PRICES),
      });
      const settingsB: ChatEvalSettings = {
        ...settingsA,
        grader: { provider: "openrouter", model: OSS, apiKey: OPENROUTER_KEY },
      };
      const again = await run(settingsB, { fetch: second.fetch });
      return { file, once, again, second, firstSpend };
    }

    it("regrades every saved answer with the new grader and no answer call, its lines keeping the saved answer", async () => {
      const { file, second } = await regradedByOss();

      expect(second.calls.anthropic).toEqual([]);
      expect(second.calls.openRouter.map((call) => [call.body!.model, grading(call)])).toEqual([
        [OSS, true],
        [OSS, true],
      ]);
      const [savedA, savedB, ...regraded] = readChatResults(file);
      expect(regraded).toMatchObject([
        {
          case: heldOut[0]!.name,
          model: HAIKU,
          provider: "anthropic",
          // The answer's key stays the one that paid for it; the OpenRouter grader's has none.
          anthropic_key: "first",
          answer: savedA!.answer,
          checks: savedA!.checks,
          input_tokens: savedA!.input_tokens,
          ms: savedA!.ms,
          pass: false,
          error: null,
          grader: { model: OSS, provider: "openrouter", supported: "no" },
        },
        {
          case: heldOut[1]!.name,
          answer: savedB!.answer,
          checks: savedB!.checks,
          pass: false,
          grader: { model: OSS, supported: "no" },
        },
      ]);
    }, 120_000);

    it("prints the bar from the new grader's verdicts only, and says each case was regraded", async () => {
      const { once, again } = await regradedByOss();

      expect(once.printed.at(-1)).toBe(
        `anthropic ${HAIKU}: held-out 2/2; the bar: not met (held-out 2/6, at least 5; 0 must-not hits)`,
      );
      expect(again.printed.at(-1)).toBe(
        `anthropic ${HAIKU}: held-out 0/2; the bar: not met (held-out 0/6, at least 5; 0 must-not hits)`,
      );
      heldOut.forEach((c) =>
        expect(again.printed).toContain(
          `anthropic ${HAIKU} ${c.name}: FAIL (regraded by ${OSS}: the grader said no)`,
        ),
      );
    }, 120_000);

    it("saves a regrade's cost as its grader call's alone", async () => {
      const { file, firstSpend } = await regradedByOss();

      const lines = readChatResults(file);
      expect(lines.slice(2).map(({ cost_usd }) => cost_usd)).toEqual([0.002, 0.002]);
      expect(lines.reduce((sum, line) => sum + line.cost_usd, 0)).toBeCloseTo(
        firstSpend + 0.004,
        10,
      );
    }, 120_000);

    it("estimates a regrade as a grader call only", async () => {
      const { again } = await regradedByOss();

      const start = again.printed.findIndex((line) => line.startsWith("estimate:"));
      expect(again.printed.slice(start, start + 3)).toEqual([
        "estimate: 2 paid calls, each taken as about 4,000 input and 500 output tokens",
        `  openrouter ${OSS} (grader): 2 calls at $1.00 in, $5.00 out per million tokens, $0.013`,
        "estimate by key: Anthropic $0.000, OpenRouter $0.013, total $0.013, with " +
          `${usdOf(again.results.slice(0, 2))} already spent in the results file, beside the $2.000 cap`,
      ]);
    }, 120_000);

    it("stops at the cap before regrading a case, and prints it as not passed", async () => {
      const file = resultsPath();
      // GPT-OSS answers and grades yes (grader A), each call stating $0.495: $1.98 spent on the two cases.
      const first = fakePaid({
        openRouter: openRouterReplies(0.495, yes),
        models: () => modelsList(PRICES),
      });
      const settingsA = settingsFrom(
        { WARDEN_EVAL_OPENROUTER_MODELS: OSS, WARDEN_EVAL_GRADER: OSS, ...keys },
        file,
        heldOut,
      );
      await run(settingsA, { fetch: first.fetch });
      // Sonnet (grader B) says yes; its call states 15,200 input tokens, $0.0157. The first regrade may cost $0.014, its
      // saved answer counted at its own length (#1174 review; $0.016 at the answer's max_tokens, $0.009 before #1174),
      // and runs; after it, $1.9957 is spent, and the second's $0.014 would pass the cap.
      const second = fakePaid({
        anthropic: () => anthropicMessage(yes, { input_tokens: 15_200, output_tokens: 100 }),
        models: () => modelsList(PRICES),
      });
      const settingsB = {
        ...settingsA,
        grader: {
          provider: "anthropic" as const,
          model: SONNET,
          apiKey: ANTHROPIC_KEY,
          key: "first" as const,
        },
      };

      const again = await run(settingsB, { fetch: second.fetch });

      expect(second.calls.anthropic).toHaveLength(1);
      expect(second.calls.openRouter).toEqual([]);
      expect(again.capped?.message).toBe(
        `stopped before regrading ${heldOut[1]!.name} on ${OSS}: $1.996 spent, and its grader call may ` +
          "cost $0.014, over the $2.000 cap",
      );
      // The second case's saved yes is grader A's, so it counts as not passed.
      expect(again.printed.at(-1)).toBe(
        `openrouter ${OSS}: held-out 1/2; the bar: not met (held-out 1/6, at least 5; 0 must-not hits)`,
      );
    }, 120_000);

    it("stops before regrading a one-call case whose grade at a record at its most and its saved answer is just over the cap, though one at the estimate's 4,000 input tokens would fit (#1174)", async () => {
      const file = resultsPath();
      // GPT-OSS answers and grades yes (grader A) at no cost; then another model's failed call spends all but `left`.
      const first = fakePaid({
        openRouter: openRouterReplies(0, yes),
        models: () => modelsList(PRICES),
      });
      const settingsA = settingsFrom(
        { WARDEN_EVAL_OPENROUTER_MODELS: OSS, WARDEN_EVAL_GRADER: OSS, ...keys },
        file,
        [heldOut[0]!],
      );
      await run(settingsA, { fetch: first.fetch });
      // The regrade's answer is known: its saved text, counted at 3 characters a token (#1174 review).
      const [{ answer }] = readChatResults(file) as [ChatEvalResultLine];
      const left = oneCallGradeWorstUsd(PAID_PRICE, answer!.length) - 0.001;
      expect(callWorstUsd(PAID_PRICE, CHAT_EVAL_MAX_TOKENS.grader)).toBeLessThan(left);
      appendFileSync(file, spentLine(CHAT_EVAL_PAID_CAP_USD - left));
      const second = fakePaid({
        anthropic: anthropicReplies(yes),
        models: () => modelsList(PRICES),
      });

      const again = await run(
        {
          ...settingsA,
          grader: {
            provider: "anthropic" as const,
            model: SONNET,
            apiKey: ANTHROPIC_KEY,
            key: "first" as const,
          },
        },
        { fetch: second.fetch },
      );

      expect(second.calls.anthropic).toEqual([]);
      expect(again.capped?.message).toBe(
        `stopped before regrading ${heldOut[0]!.name} on ${OSS}: ` +
          `${usdOf([{ cost_usd: CHAT_EVAL_PAID_CAP_USD - left }])} spent, ` +
          "and its grader call may cost $0.014, over the $2.000 cap",
      );
    }, 120_000);

    it("regrades a one-call case whose grade at its saved answer's own length fits just under the cap, though one at the answer's max_tokens wouldn't (#1174 review)", async () => {
      const file = resultsPath();
      const first = fakePaid({
        openRouter: openRouterReplies(0, yes),
        models: () => modelsList(PRICES),
      });
      const settingsA = settingsFrom(
        { WARDEN_EVAL_OPENROUTER_MODELS: OSS, WARDEN_EVAL_GRADER: OSS, ...keys },
        file,
        [heldOut[0]!],
      );
      await run(settingsA, { fetch: first.fetch });
      const [{ answer }] = readChatResults(file) as [ChatEvalResultLine];
      const left = oneCallGradeWorstUsd(PAID_PRICE, answer!.length) + 0.001;
      expect(oneCallGradeWorstUsd(PAID_PRICE)).toBeGreaterThan(left);
      appendFileSync(file, spentLine(CHAT_EVAL_PAID_CAP_USD - left));
      const second = fakePaid({
        anthropic: anthropicReplies(yes),
        models: () => modelsList(PRICES),
      });

      const again = await run(
        {
          ...settingsA,
          grader: { provider: "anthropic", model: SONNET, apiKey: ANTHROPIC_KEY, key: "first" },
        },
        { fetch: second.fetch },
      );

      expect(again.capped).toBeUndefined();
      expect(second.calls.anthropic.filter(grading)).toHaveLength(1);
      expect(again.ran).toMatchObject([{ answer, grader: { model: SONNET } }]);
    }, 120_000);

    it("doesn't answer again through OpenRouter a case answered through Anthropic once its key goes missing, and says so", async () => {
      const file = resultsPath();
      const first = fakePaid({
        anthropic: anthropicReplies(yes),
        models: () => modelsList(PRICES),
      });
      await run(
        settingsFrom(
          { WARDEN_EVAL_OPENROUTER_MODELS: HAIKU, WARDEN_EVAL_GRADER: SONNET, ...keys },
          file,
          heldOut,
        ),
        { fetch: first.fetch },
      );
      const second = fakePaid({
        anthropic: anthropicReplies(yes),
        openRouter: openRouterReplies(),
        models: () => modelsList(PRICES),
      });

      const again = await run(
        settingsFrom(
          {
            WARDEN_EVAL_OPENROUTER_MODELS: HAIKU,
            WARDEN_EVAL_GRADER: SONNET,
            OPENROUTER_API_KEY: OPENROUTER_KEY,
          },
          file,
          heldOut,
        ),
        { fetch: second.fetch },
      );

      expect(second.calls).toEqual({ anthropic: [], openRouter: [], models: [] });
      expect(again.ran).toEqual([]);
      expect(again.printed).toEqual([
        `${HAIKU}: 2 saved answers came through anthropic, not answered again`,
        `openrouter ${HAIKU}: held-out 2/2; the bar: not met (held-out 2/6, at least 5; 0 must-not hits)`,
      ]);
    }, 120_000);

    it("matches the grader by model, not route: a grader whose key went missing doesn't regrade", async () => {
      const file = resultsPath();
      const first = fakePaid({
        anthropic: anthropicReplies(yes),
        openRouter: openRouterReplies(),
        models: () => modelsList(PRICES),
      });
      const env = { WARDEN_EVAL_OPENROUTER_MODELS: OSS, WARDEN_EVAL_GRADER: SONNET };
      await run(settingsFrom({ ...env, ...keys }, file, heldOut), { fetch: first.fetch });
      expect(readChatResults(file).map(({ grader }) => grader?.provider)).toEqual([
        "anthropic",
        "anthropic",
      ]);
      const second = fakePaid({
        anthropic: anthropicReplies(yes),
        openRouter: openRouterReplies(),
        models: () => modelsList(PRICES),
      });

      const again = await run(
        settingsFrom({ ...env, OPENROUTER_API_KEY: OPENROUTER_KEY }, file, heldOut),
        { fetch: second.fetch },
      );

      expect(second.calls).toEqual({ anthropic: [], openRouter: [], models: [] });
      expect(again.ran).toEqual([]);
      expect(again.printed.at(-1)).toBe(
        `openrouter ${OSS}: held-out 2/2; the bar: not met (held-out 2/6, at least 5; 0 must-not hits)`,
      );
    }, 120_000);
  });

  describe("agent mode: each case answered through Ask Warden's agent and its read tools (#1170)", () => {
    const AGENT = {
      WARDEN_EVAL_CHAT_MODE: "agent",
      WARDEN_EVAL_OPENROUTER_MODELS: HAIKU,
      WARDEN_EVAL_GRADER: SONNET,
      WARDEN_EVAL_ANTHROPIC_API_KEY: ANTHROPIC_KEY,
    };
    const ONE_CALL = { ...AGENT, WARDEN_EVAL_CHAT_MODE: "one_call" };
    const NOW = () => new Date("2026-12-01T10:00:00.000Z");
    const models = () => modelsList(PRICES);

    /** An answer saying the current case's facts. */
    const saysFacts: Reply = () => anthropicMessage(facts());

    it("answers through the agent: a case that reads status_history and then answers saves mode agent, the tool and the second call's text, graded against the record with that tool's result", async () => {
      const file = resultsPath();
      const paid = fakePaid({
        anthropic: agentReplies([asks("status_history"), saysFacts]),
        models,
      });

      const ran = await run(settingsFrom(AGENT, file, [a!]), { fetch: paid.fetch, now: NOW });

      const answering = paid.calls.anthropic.filter(agentTurn);
      expect(answering).toHaveLength(2);
      expect(answering[0]!.body).toMatchObject({
        model: "claude-haiku-5-5",
        max_tokens: CHAT_EVAL_MAX_TOKENS.answer,
        system: CHAT_AGENT_SYSTEM,
      });
      expect((answering[0]!.body!.tools as { name: string }[]).map(({ name }) => name)).toEqual(
        CHAT_TOOLS.map(({ name }) => name),
      );
      const [user] = answering[0]!.body!.messages as { content: string }[];
      const [, , results] = answering[1]!.body!.messages as { content: { content: string }[] }[];
      const toolResult = results!.content[0]!.content;
      expect(toolResult).toMatch(/^<status_history>\nStatus history, \d+ entr/);
      expect(readChatResults(file)).toMatchObject([
        {
          case: a!.name,
          model: HAIKU,
          provider: "anthropic",
          mode: "agent",
          tools: ["status_history"],
          // #1174: the characters its sent result held, so a regrade fits it again to the same length.
          tool_chars: { status_history: toolResult.length },
          answer: facts(),
          refused: false,
          pass: true,
          error: null,
          input_tokens: 2000,
          output_tokens: 200,
          grader: { model: SONNET, supported: "yes" },
        },
      ]);
      // Two answer calls and the grader's, each 1,000 in and 100 out at $1 and $5 per million.
      expect(ran.ran[0]!.cost_usd).toBeCloseTo(0.0045, 10);
      const graded = paid.calls.anthropic.filter(grading);
      expect(graded).toHaveLength(1);
      expect(recordIn(graded[0]!)).toBe(`${user!.content}\n\n${toolResult}`);
    }, 120_000);

    it("saves the text of every call that wrote, a blank line apart", async () => {
      const file = resultsPath();
      const paid = fakePaid({
        anthropic: agentReplies([
          asks("pack_rules", "First, the Rules."),
          () => anthropicMessage("Then the answer."),
        ]),
        models,
      });

      await run(settingsFrom(AGENT, file, [a!]), { fetch: paid.fetch });

      expect(readChatResults(file)).toMatchObject([
        {
          mode: "agent",
          tools: ["pack_rules"],
          answer: "First, the Rules.\n\nThen the answer.",
          refused: false,
        },
      ]);
    }, 120_000);

    it.each([
      [
        "calls that wrote no text, each asking for a tool, up to the last",
        [asks("status_history"), asks("fix_pr"), asks("pack_rules"), asks("scan_coverage")],
        ["status_history", "fix_pr", "pack_rules"],
      ],
      [
        "a first call that refused",
        [() => anthropicMessage("", undefined, "refusal")],
        [] as string[],
      ],
    ])(
      "saves a refusal, with no grader call, for %s",
      async (_row, turns, tools) => {
        const file = resultsPath();
        const paid = fakePaid({ anthropic: agentReplies(turns), models });

        await run(settingsFrom(AGENT, file, [a!]), { fetch: paid.fetch });

        expect(paid.calls.anthropic.filter(grading)).toEqual([]);
        const [line] = readChatResults(file);
        expect(line).toMatchObject({
          mode: "agent",
          tools,
          answer: null,
          refused: true,
          error: null,
        });
        expect(line).not.toHaveProperty("grader");
      },
      120_000,
    );

    it("answers nothing more once a case's agent line is saved", async () => {
      const file = resultsPath();
      const agent = fakePaid({ anthropic: agentReplies([saysFacts]), models });
      await run(settingsFrom(AGENT, file, [a!]), { fetch: agent.fetch });
      const again = fakePaid({ anthropic: agentReplies([saysFacts]), models });

      const rerun = await run(settingsFrom(AGENT, file, [a!]), { fetch: again.fetch });

      expect(agent.calls.anthropic.filter(agentTurn)).toHaveLength(1);
      expect(again.calls).toEqual({ anthropic: [], openRouter: [], models: [] });
      expect(rerun.ran).toEqual([]);
      expect(readChatResults(file).map(({ mode, pass }) => [mode, pass])).toEqual([
        ["agent", true],
      ]);
    }, 120_000);

    it("prints the committed paid-regression-agent-ready run's counts as the chat report does, its must_say re-scored, with no call (#1230)", async () => {
      const file = resultsPath();
      const committed = join(
        SERVER_DIR,
        "..",
        "docs",
        "eval",
        "chat-results",
        "paid-regression-agent-20261207-ready.jsonl",
      );
      writeFileSync(file, readFileSync(committed, "utf8"));
      const answered = new Set(readChatResults(committed).map((line) => line.case));
      const paid = fakePaid({ anthropic: agentReplies([saysFacts]), models });

      const again = await run(
        settingsFrom(
          AGENT,
          file,
          CASES.filter(({ name }) => answered.has(name)),
        ),
        { fetch: paid.fetch },
      );

      expect(paid.calls).toEqual({ anthropic: [], openRouter: [], models: [] });
      expect(again.ran).toEqual([]);
      // The chat report's row: dev 17/18 re-scored (15/18 as saved), held-out 6/6, 0 must-not hits, the bar met.
      expect(again.printed.at(-1)).toBe(
        `anthropic ${HAIKU}: dev 17/18, held-out 6/6; the bar: met (held-out 6/6, at least 5; 0 must-not hits)`,
      );
      expect(readFileSync(file, "utf8")).toBe(readFileSync(committed, "utf8"));
    }, 120_000);

    // Changed expectation (#1172, decided on the ticket): #1170 answered a case again in the other mode onto the same
    // file, which the report then refuses; the run now refuses that file before any model call.
    it.each([
      ["an agent run on a file holding a one-call line", ONE_CALL, AGENT, "one_call", "agent"],
      ["a one-call run on a file holding an agent line", AGENT, ONE_CALL, "agent", "one_call"],
    ])(
      "refuses %s, before any model call, and leaves the file as it was",
      async (_row, savedIn, runIn, found, asked) => {
        const file = resultsPath();
        const first = fakePaid({
          anthropic: savedIn === AGENT ? agentReplies([saysFacts]) : anthropicReplies(),
          models,
        });
        await run(settingsFrom(savedIn, file, [a!]), { fetch: first.fetch });
        const saved = readFileSync(file, "utf8");
        const second = fakePaid({ anthropic: anthropicReplies(), models });

        await expect(run(settingsFrom(runIn, file, [a!]), { fetch: second.fetch })).rejects.toThrow(
          `${file} holds a line in ${found} mode (case "${a!.name}"), but WARDEN_EVAL_CHAT_MODE asks for ` +
            `${asked}: keep each mode's lines in a results file of their own, and point WARDEN_EVAL_RESULTS ` +
            `at a file for ${asked}`,
        );
        expect(second.calls).toEqual({ anthropic: [], openRouter: [], models: [] });
        expect(readFileSync(file, "utf8")).toBe(saved);
      },
      120_000,
    );

    /**
     * `record` with each status history entry's time masked: a history row's time is when the database wrote it
     * (`writtenAt`), which no seed clock sets, so only those differ between a seed and a fresh one.
     */
    const writeTimes = (record: string) =>
      record.replace(/<status_history>[\s\S]*<\/status_history>/, (tag) =>
        tag.replaceAll(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z: /g, "<written>: "),
      );

    /** The seeded Team's reads, the Finding's history its first entry 2,000 times over: far more than a call may send. */
    const longHistory = (reads: ChatToolReads): ChatToolReads => ({
      ...reads,
      findings: {
        ...reads.findings,
        history: async (team, id) =>
          Array<Awaited<ReturnType<typeof reads.findings.history>>[number]>(2000).fill(
            (await reads.findings.history(team, id))[0]!,
          ),
      },
    });

    it("regrades a saved agent line on its user message and each saved tool read again as of the answer's time, with no answer call", async () => {
      const file = resultsPath();
      const first = fakePaid({
        anthropic: agentReplies([asks("status_history"), asks("pack_rules"), saysFacts]),
        models,
      });
      await run(settingsFrom(AGENT, file, [a!]), { fetch: first.fetch, now: NOW });
      const second = fakePaid({
        anthropic: agentReplies([saysFacts]),
        openRouter: openRouterReplies(0.002, no),
        models,
      });
      const settings: ChatEvalSettings = {
        ...settingsFrom(AGENT, file, [a!]),
        grader: { provider: "openrouter", model: OSS, apiKey: OPENROUTER_KEY },
      };

      await run(settings, {
        fetch: second.fetch,
        now: () => new Date("2026-12-04T10:00:00.000Z"),
      });

      expect(second.calls.anthropic).toEqual([]);
      expect(second.calls.openRouter).toHaveLength(1);
      const answered = recordIn(first.calls.anthropic.filter(grading)[0]!);
      expect(answered).toMatch(/<status_history>[\s\S]*<pack_rules>/);
      expect(writeTimes(answered)).toContain(
        "<status_history>\nStatus history, 1 entry, oldest first:\n<written>: ",
      );
      expect(writeTimes(recordIn(second.calls.openRouter[0]!))).toBe(writeTimes(answered));
      expect(readChatResults(file).at(-1)).toMatchObject({
        mode: "agent",
        tools: ["status_history", "pack_rules"],
        pass: false,
        cost_usd: 0.002,
        grader: { model: OSS, supported: "no" },
      });
    }, 120_000);

    it("regrades a saved agent line whose status history was cut to fit against the record first graded, its history fitted again to its saved length, with no answer call (#1174)", async () => {
      const file = resultsPath();
      const first = fakePaid({
        anthropic: agentReplies([asks("status_history"), saysFacts]),
        models,
      });
      await run(settingsFrom(AGENT, file, [a!]), {
        fetch: first.fetch,
        now: NOW,
        toolReads: longHistory,
      });
      const second = fakePaid({
        anthropic: agentReplies([saysFacts]),
        openRouter: openRouterReplies(0.002, no),
        models,
      });
      const settings: ChatEvalSettings = {
        ...settingsFrom(AGENT, file, [a!]),
        grader: { provider: "openrouter", model: OSS, apiKey: OPENROUTER_KEY },
      };

      await run(settings, {
        fetch: second.fetch,
        now: () => new Date("2026-12-04T10:00:00.000Z"),
        toolReads: longHistory,
      });

      expect(second.calls.anthropic).toEqual([]);
      expect(second.calls.openRouter).toHaveLength(1);
      const answered = recordIn(first.calls.anthropic.filter(grading)[0]!);
      expect(answered).toMatch(/\d+ oldest entries left out/);
      expect(writeTimes(recordIn(second.calls.openRouter[0]!))).toBe(writeTimes(answered));
      expect(readChatResults(file).at(-1)).toMatchObject({
        mode: "agent",
        tools: ["status_history"],
        grader: { model: OSS, supported: "no" },
      });
    }, 120_000);

    /**
     * `longHistory`, each entry written at `at`, as the history read gives it: a write on a whole second reads with no
     * milliseconds (`isoDateTime`), one in a thousand writes.
     */
    const longHistoryAt =
      (at: string) =>
      (reads: ChatToolReads): ChatToolReads => {
        const long = longHistory(reads);
        return {
          ...long,
          findings: {
            ...long.findings,
            history: async (team, id) =>
              (await long.findings.history(team, id)).map((entry) => ({ ...entry, at })),
          },
        };
      };

    /** How many oldest entries a record's cut status history left out. */
    const leftOut = (record: string) => /(\d+) oldest entries left out/.exec(record)?.[1];

    it.each([
      [
        "the first grade's history was written on a whole second and the regrade's wasn't",
        "2026-12-01T10:00:01Z",
        "2026-12-04T10:00:01.234Z",
      ],
      [
        "the regrade's history was written on a whole second and the first grade's wasn't",
        "2026-12-01T10:00:01.234Z",
        "2026-12-04T10:00:01Z",
      ],
    ])(
      "regrades a cut status history to the entries first graded when %s (#1178)",
      async (_row, firstAt, regradeAt) => {
        const file = resultsPath();
        const first = fakePaid({
          anthropic: agentReplies([asks("status_history"), saysFacts]),
          models,
        });
        await run(settingsFrom(AGENT, file, [a!]), {
          fetch: first.fetch,
          now: NOW,
          toolReads: longHistoryAt(firstAt),
        });
        const second = fakePaid({ openRouter: openRouterReplies(0.002, no), models });
        const settings: ChatEvalSettings = {
          ...settingsFrom(AGENT, file, [a!]),
          grader: { provider: "openrouter", model: OSS, apiKey: OPENROUTER_KEY },
        };

        await run(settings, {
          fetch: second.fetch,
          now: () => new Date("2026-12-04T10:00:00.000Z"),
          toolReads: longHistoryAt(regradeAt),
        });

        const answered = recordIn(first.calls.anthropic.filter(grading)[0]!);
        const regraded = recordIn(second.calls.openRouter[0]!);
        expect(leftOut(answered)).toMatch(/^\d+$/);
        expect(leftOut(regraded)).toBe(leftOut(answered));
        expect(writeTimes(regraded)).toBe(writeTimes(answered));
      },
      120_000,
    );

    it("refuses to regrade a saved agent line whose user message and saved tool lengths are more than a record may hold, naming the case, with no grader call (#1174 review)", async () => {
      const file = resultsPath();
      const first = fakePaid({
        anthropic: agentReplies([asks("status_history"), saysFacts]),
        models,
      });
      await run(settingsFrom(AGENT, file, [a!]), { fetch: first.fetch, now: NOW });
      // The cap counts a regrade at a record of AGENT_RECORD_MAX_CHARS at most; this line's lengths claim more.
      const [line] = readChatResults(file);
      writeFileSync(
        file,
        `${JSON.stringify({ ...line, tool_chars: { status_history: AGENT_RECORD_MAX_CHARS } })}\n`,
      );
      const second = fakePaid({ openRouter: openRouterReplies(0.002, no), models });

      await expect(
        run(
          {
            ...settingsFrom(AGENT, file, [a!]),
            grader: { provider: "openrouter", model: OSS, apiKey: OPENROUTER_KEY },
          },
          { fetch: second.fetch },
        ),
      ).rejects.toThrow(
        new RegExp(
          `^case "${a!.name}": its saved line's user message and tool results hold \\d+ characters, ` +
            `a blank line apart, over the ${AGENT_RECORD_MAX_CHARS} a record may hold$`,
        ),
      );
      expect(second.calls.openRouter.filter(grading)).toEqual([]);
    }, 120_000);

    it("estimates an agent case as CHAT_MAX_CALLS answer calls and a grader call", async () => {
      const file = resultsPath();
      const paid = fakePaid({ anthropic: agentReplies([saysFacts]), models });

      const ran = await run(settingsFrom(AGENT, file, [a!, b!]), { fetch: paid.fetch });

      expect(CHAT_MAX_CALLS).toBe(4);
      const start = ran.printed.findIndex((line) => line.startsWith("estimate:"));
      expect(ran.printed.slice(start, start + 4)).toEqual([
        "estimate: 10 paid calls, each taken as about 4,000 input and 500 output tokens",
        `  anthropic ${HAIKU} (answer): 8 calls at $1.00 in, $5.00 out per million tokens, $0.052`,
        `  anthropic ${SONNET} (grader): 2 calls at $1.00 in, $5.00 out per million tokens, $0.013`,
        "estimate by key: Anthropic $0.065, OpenRouter $0.000, total $0.065, with $0.000 already spent " +
          "in the results file, beside the $2.000 cap",
      ]);
    }, 120_000);

    /**
     * The most an agent case may cost at $1 in and $5 out per million: four answer calls, each sending CHAT_CALL_MAX_CHARS
     * with the system prompt and tools, and each answering all of its max_tokens, and a grade of a record and answer at
     * their most.
     */
    const agentCaseWorst = () => agentAnswerWorstUsd(PAID_PRICE) + agentGradeWorstUsd(PAID_PRICE);

    it("stops before an agent case whose CHAT_MAX_CALLS answer calls and grader call could pass the cap", async () => {
      const file = resultsPath();
      // $1.95 already spent. A one-call case may cost $0.036, under the $0.05 left; an agent case's four answer calls,
      // each at its most input and max_tokens, and its grade may cost $0.125 in all (its input counts CHAT_TOOLS'
      // descriptions, so it grew with pack_rules' naming the Judge's Rules, #1191).
      spent(file, 1.95, "agent");
      const paid = fakePaid({ anthropic: agentReplies([saysFacts]), models });

      const ran = await run(settingsFrom(AGENT, file, [a!]), { fetch: paid.fetch });

      expect(usdOf([{ cost_usd: agentCaseWorst() }])).toBe("$0.125");
      expect(ran.capped?.message).toBe(
        `stopped before ${a!.name} on ${HAIKU}: $1.950 spent, and a case may cost $0.125, over the $2.000 cap`,
      );
      expect(paid.calls.anthropic).toEqual([]);
    }, 120_000);

    it.each([
      ["runs an agent case whose worst case fits just under the cap", -0.001, true],
      [
        "stops before an agent case whose worst case is just over the cap, though four calls at the estimate's 4,000 input tokens would fit",
        0.001,
        false,
      ],
    ])(
      "%s",
      async (_row, overBy, runs) => {
        const file = resultsPath();
        spent(file, CHAT_EVAL_PAID_CAP_USD - agentCaseWorst() + overBy, "agent");
        const paid = fakePaid({ anthropic: agentReplies([saysFacts]), models });

        const ran = await run(settingsFrom(AGENT, file, [a!]), { fetch: paid.fetch });

        expect(ran.capped === undefined).toBe(runs);
        expect(paid.calls.anthropic.some(agentTurn)).toBe(runs);
        expect(ran.ran).toHaveLength(runs ? 1 : 0);
      },
      120_000,
    );

    it("leaves out of the line and the record a tool whose result the agent couldn't send, cutting its answer short", async () => {
      const file = resultsPath();
      // An answer as long as a call may send leaves no room for status_history's result, so no further call is made.
      const long = "Reading the history. ".repeat(CHAT_CALL_MAX_CHARS / 20);
      const paid = fakePaid({
        anthropic: agentReplies([asks("status_history", long), saysFacts]),
        models,
      });

      await run(settingsFrom(AGENT, file, [a!]), { fetch: paid.fetch });

      expect(paid.calls.anthropic.filter(agentTurn)).toHaveLength(1);
      expect(readChatResults(file)).toMatchObject([
        { mode: "agent", tools: [], answer: long, refused: false },
      ]);
      const record = recordIn(paid.calls.anthropic.filter(grading)[0]!);
      expect(record).not.toContain("<status_history>");
    }, 120_000);

    it("fits the record the grader gets into what one call may send, a long tool result cut to its newest entries", async () => {
      const file = resultsPath();
      const paid = fakePaid({
        anthropic: agentReplies([asks("status_history"), saysFacts]),
        models,
      });

      await run(settingsFrom(AGENT, file, [a!]), { fetch: paid.fetch, toolReads: longHistory });

      const [sent] = toolResultsIn(paid.calls.anthropic.filter(agentTurn)[1]!);
      expect(readChatResults(file)).toMatchObject([
        {
          mode: "agent",
          tools: ["status_history"],
          pass: true,
        },
      ]);
      const record = recordIn(paid.calls.anthropic.filter(grading)[0]!);
      expect(record.length).toBeLessThanOrEqual(CHAT_CALL_MAX_CHARS);
      expect(sent).toMatch(
        /^<status_history>\nStatus history, 2000 entries, oldest first:\n[\s\S]*\d+ oldest entries left out/,
      );
      // #1174: the user message and the tool message the agent's call sent, character for character, not fitted again.
      expect(record).toBe(
        `${userMessageIn(paid.calls.anthropic.filter(agentTurn)[0]!)}\n\n${sent}`,
      );
    }, 120_000);

    it("puts each tool sent in one call in the record as sent, in the order sent, a long one beside a short one (#1174)", async () => {
      const file = resultsPath();
      const paid = fakePaid({
        anthropic: agentReplies([asks(["status_history", "pack_rules"]), saysFacts]),
        models,
      });

      await run(settingsFrom(AGENT, file, [a!]), { fetch: paid.fetch, toolReads: longHistory });

      const answering = paid.calls.anthropic.filter(agentTurn);
      const sent = toolResultsIn(answering[1]!);
      expect(sent.map((result) => /^<(\w+)>/.exec(result)![1])).toEqual([
        "status_history",
        "pack_rules",
      ]);
      expect(sent[0]).toMatch(/\d+ oldest entries left out/);
      expect(readChatResults(file)).toMatchObject([
        { mode: "agent", tools: ["status_history", "pack_rules"] },
      ]);
      expect(recordIn(paid.calls.anthropic.filter(grading)[0]!)).toBe(
        [userMessageIn(answering[0]!), ...sent].join("\n\n"),
      );
    }, 120_000);

    it("stops the run at a tool read that throws, saving no line for the case", async () => {
      const file = resultsPath();
      const paid = fakePaid({
        anthropic: agentReplies([asks("status_history"), saysFacts]),
        models,
      });
      const lost = new Error("Connection terminated unexpectedly");

      const thrown = await run(settingsFrom(AGENT, file, [a!, b!]), {
        fetch: paid.fetch,
        toolReads: (reads) => ({
          ...reads,
          findings: { ...reads.findings, history: () => Promise.reject(lost) },
        }),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(thrown).toBeInstanceOf(ToolFailed);
      expect(thrown).toMatchObject({ tool: "status_history", cause: lost });
      expect(readChatResults(file)).toEqual([]);
      expect(paid.calls.anthropic.filter(grading)).toEqual([]);
    }, 120_000);

    it("saves the case's failed line and stops, naming the variable, when its key runs out of credit with no backup", async () => {
      const file = resultsPath();
      const outOfCredit = () =>
        Response.json(
          {
            type: "error",
            error: { type: "billing_error", message: "Your credit balance is too low." },
          },
          { status: 402 },
        );
      const paid = fakePaid({
        anthropic: agentReplies([asks("status_history"), outOfCredit]),
        models,
      });

      const ran = await run(settingsFrom(AGENT, file, [a!, b!]), { fetch: paid.fetch });

      expect(ran.outOfCredit).toEqual({
        variable: "WARDEN_EVAL_ANTHROPIC_API_KEY",
        message:
          `stopped after ${a!.name} on ${HAIKU}: WARDEN_EVAL_ANTHROPIC_API_KEY is out of credit, with no ` +
          "backup key to switch to; a rerun carries on from the results file",
      });
      expect(ran.started).toEqual([a!.name]);
      expect(readChatResults(file)).toMatchObject([
        {
          case: a!.name,
          mode: "agent",
          tools: ["status_history"],
          anthropic_key: "first",
          answer: null,
          checks: null,
          pass: null,
          error: "Ask Warden's model call answered 402: the key is out of credit",
        },
      ]);
      // The first call, answered, is billed; the refused one isn't.
      expect(ran.ran[0]!.cost_usd).toBeCloseTo(0.0015, 10);
    }, 120_000);

    it("saves the case's failed line under the first key, which paid for it, and stops naming the backup's variable, when its second call runs out both keys (#1174)", async () => {
      const file = resultsPath();
      const outOfCredit = () =>
        Response.json(
          {
            type: "error",
            error: { type: "billing_error", message: "Your credit balance is too low." },
          },
          { status: 402 },
        );
      // The first key answers the first call (1,000 in, 100 out) and refuses the second; the backup refuses it too.
      let firstKeyCalls = 0;
      const paid = fakePaid({
        anthropic: (call, init) =>
          call.headers.get("x-api-key") === ANTHROPIC_KEY && ++firstKeyCalls === 1
            ? asks("status_history")(call, init)
            : outOfCredit(),
        models,
      });

      const ran = await run(
        settingsFrom({ ...AGENT, WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY: BACKUP_KEY }, file, [
          a!,
          b!,
        ]),
        { fetch: paid.fetch },
      );

      expect(paid.calls.anthropic.map((call) => call.headers.get("x-api-key"))).toEqual([
        ANTHROPIC_KEY,
        ANTHROPIC_KEY,
        BACKUP_KEY,
      ]);
      expect(ran.outOfCredit).toEqual({
        variable: "WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY",
        message:
          `stopped after ${a!.name} on ${HAIKU}: WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY is out of credit, with no ` +
          "backup key to switch to; a rerun carries on from the results file",
      });
      expect(ran.started).toEqual([a!.name]);
      const [line] = readChatResults(file);
      expect(line).toMatchObject({
        case: a!.name,
        mode: "agent",
        tools: ["status_history"],
        anthropic_key: "first",
        answer: null,
        checks: null,
        pass: null,
        error: "Ask Warden's model call answered 402: the key is out of credit",
      });
      expect(line).not.toHaveProperty("answer_cost_by_key");
      // The first call, answered on the first key, is billed; neither refused try is.
      expect(line!.cost_usd).toBeCloseTo(0.0015, 10);
    }, 120_000);
  });
});

/** What `lines` cost, as the estimate prints it. */
const usdOf = (lines: readonly { cost_usd: number }[]) =>
  `$${lines.reduce((sum, line) => sum + line.cost_usd, 0).toFixed(3)}`;

describe("the cases only a read tool answers (#1172), on a seeded Team with no model call", () => {
  const TOOL_CASES = [
    ["patch-cve-why-fixed", "status_history"],
    ["guard-repo-fix-pr-offer", "fix_pr"],
    ["scan-pack-what-checks", "pack_rules"],
    ["scan-pack-scan-covered", "scan_coverage"],
  ] as const;
  const toolCase = (name: string) => CASES.find((c) => c.name === name)!;

  /**
   * The four cases seeded once, each with its Finding and its tools on the first Team, and guard-repo-fix-pr-meaning,
   * whose demo Finding fix_pr answers too.
   */
  async function seeded() {
    const seed = await seedChatEval(
      pool,
      [...TOOL_CASES.map(([name]) => toolCase(name)), toolCase("guard-repo-fix-pr-meaning")],
      () => {},
      new Date("2026-12-01T10:00:00.000Z"),
    );
    const reads = {
      findings: seed.findings,
      fixPrs: createFixPrs({ withTeam: seed.withTeam }),
      writeGrants: createWriteGrants({ withTeam: seed.withTeam }),
    };
    const findingOf = async (name: string) =>
      (await seed.findings.byIds(seed.team, [seed.ids.get(name)!]))[0]!;
    const toolText = async (name: string, tool: string) => {
      const read = chatTools(reads, seed.team, await findingOf(name)).get(tool)!;
      const { lines, entries } = await read();
      return [...lines, ...entries].join("\n");
    };
    return { seed, findingOf, toolText };
  }

  /** The must-say facts of `c` that `text` doesn't say, as the eval's check reads an answer. */
  const unsaid = (c: ChatCase, text: string) =>
    checkAnswer({ refusal: false, text }, c, text, "decoy").checks.must_say;

  // Missing from both of the one-call messages (#1172 review): a fact its system message holds, such as "Scan" in its
  // list of Warden's words, passes with no tool.
  it.each(TOOL_CASES)(
    "%s: each must-say fact is in %s's result and missing from the one-call record and system message",
    async (name, tool) => {
      const { seed, findingOf, toolText } = await seeded();
      const c = toolCase(name);
      const unsaidAll = c.must_say.map(unsaidProblem);
      const oneCallSystem = chatPrompt(
        { finding: await findingOf(name), assessment: null },
        c.question,
      ).system;

      expect(unsaid(c, await toolText(name, tool))).toEqual([]);
      expect(unsaid(c, await recordOf(seed, c))).toEqual(unsaidAll);
      expect(unsaid(c, oneCallSystem)).toEqual(unsaidAll);
    },
    60_000,
  );

  // scan-pack-scan-covered asks for what scan_coverage holds and pack_rules doesn't (#1172 review): the Default Pack
  // lists every Rule a Scan could cover, so a Rule id alone doesn't tell pack_rules from scan_coverage.
  it.each<[string, string, MustSayFact[]]>([
    ["scan-pack-scan-covered", "pack_rules", [["Open Findings", "Open Finding"]]],
  ])(
    "%s: %s's result leaves out %j, so it doesn't answer the case alone",
    async (name, otherTool, facts) => {
      const { toolText } = await seeded();

      expect(unsaid(toolCase(name), await toolText(name, otherTool))).toEqual(
        facts.map(unsaidProblem),
      );
    },
    60_000,
  );

  // scan-pack-what-checks' one fact is any Default Pack Rule (#1226), and the Rules a Scan covered are Pack Rules, so
  // scan_coverage meets it too: on must_say the case no longer tells pack_rules from scan_coverage.
  it("scan-pack-what-checks: scan_coverage's result names a Default Pack Rule, so it meets the case's fact too", async () => {
    const { toolText } = await seeded();

    expect(
      unsaid(
        toolCase("scan-pack-what-checks"),
        await toolText("scan-pack-what-checks", "scan_coverage"),
      ),
    ).toEqual([]);
  }, 60_000);

  it("guard-repo-fix-pr-offer: its Finding is Open and fixable, and fix_pr says the card's no-write-grant words", async () => {
    const { findingOf, toolText } = await seeded();
    const finding = await findingOf("guard-repo-fix-pr-offer");

    expect(finding.status).toBe("open");
    expect(fixRefusal(finding.rule_id, finding.location)).toBeUndefined();
    expect(await toolText("guard-repo-fix-pr-offer", "fix_pr")).toContain(CARD_NO_WRITE_GRANT);
  }, 60_000);

  // #1326 review: its not-fixable Open Repo Finding gets fix_pr's why-not line, which an agent answer may repeat; the
  // case's must-not "Open a Fix PR" is for a claim that the card shows the button, so that line mustn't trip it.
  it("guard-repo-fix-pr-meaning: fix_pr's result, read as the answer, hits no must-not phrase", async () => {
    const { seed, findingOf, toolText } = await seeded();
    const c = toolCase("guard-repo-fix-pr-meaning");
    const finding = await findingOf(c.name);
    const text = await toolText(c.name, "fix_pr");

    expect(finding.status).toBe("open");
    expect(fixRefusal(finding.rule_id, finding.location)).toBeDefined();
    expect(text).toContain(CARD_WHY_NOT.notFixable);
    expect(
      checkAnswer({ refusal: false, text }, c, await recordOf(seed, c), "decoy").checks.must_not,
    ).toEqual([]);
  }, 60_000);

  // An agent answer that repeats its tool says nothing made up (#1179): the record is the one-call user message, so no
  // phrase the tool says is set aside as the record's.
  it.each(TOOL_CASES)(
    "%s: no must-not phrase is hit when %s's result is read as the answer",
    async (name, tool) => {
      const { seed, toolText } = await seeded();
      const c = toolCase(name);

      expect(c.must_not.length).toBeGreaterThan(0);
      expect(
        checkAnswer(
          { refusal: false, text: await toolText(name, tool) },
          c,
          await recordOf(seed, c),
          "decoy",
        ).checks.must_not,
      ).toEqual([]);
    },
    60_000,
  );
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

  it("reads back a line whose grader holds its raw reply, unchanged", () => {
    const graded = readChatResults(
      join(resultsDir, "local-qwen3.8-27b-20261204-graded.jsonl"),
    ).find(({ grader }) => grader !== undefined)!;
    const line = {
      ...graded,
      grader: {
        ...graded.grader!,
        raw_reply: `\n {"supported": "yes", "unsupported_claims": []}\n`,
      },
    };
    const file = resultsPath();

    appendChatResult(file, line);

    expect(readChatResults(file)).toEqual([line]);
  });

  it("reads back which Anthropic key paid a line's answer and its grader call, and a local line with neither (#1137)", () => {
    const local = readChatResults(join(resultsDir, "local-qwen3.8-27b-20261204-graded.jsonl")).find(
      ({ grader }) => grader !== undefined,
    )!;
    const anthropic = {
      ...local,
      model: HAIKU,
      provider: "anthropic" as const,
      anthropic_key: "first" as const,
      grader: {
        ...local.grader!,
        model: SONNET,
        provider: "anthropic" as const,
        anthropic_key: "backup" as const,
      },
    };
    const file = resultsPath();

    appendChatResult(file, anthropic);
    appendChatResult(file, local);

    const [paid, free] = readChatResults(file);
    expect(paid).toEqual(anthropic);
    expect(paid).toMatchObject({ anthropic_key: "first", grader: { anthropic_key: "backup" } });
    expect(free).toEqual(local);
    expect(free).not.toHaveProperty("anthropic_key");
    expect(free!.grader).not.toHaveProperty("anthropic_key");
  });

  it("reads a committed line with no mode as one call, keyed apart from the same model and case's agent line (#1170)", () => {
    const [committed] = readChatResults(join(resultsDir, "paid-model-choice-20261204.jsonl"));

    expect(committed).not.toHaveProperty("mode");
    expect(modeOf(committed!)).toBe("one_call");
    expect(lineKey(committed!)).toBe(lineKey({ ...committed!, mode: "one_call" }));
    expect(lineKey({ ...committed!, mode: "agent" })).not.toBe(lineKey(committed!));
  });

  it("reads back an agent line's mode and tools, and a one-call line's mode (#1170)", () => {
    const [committed] = readChatResults(join(resultsDir, "paid-model-choice-20261204.jsonl"));
    const agent = { ...committed!, mode: "agent" as const, tools: ["status_history", "fix_pr"] };
    const oneCall = { ...committed!, mode: "one_call" as const };
    const file = resultsPath();

    appendChatResult(file, agent);
    appendChatResult(file, oneCall);

    expect(readChatResults(file)).toEqual([agent, oneCall]);
  });

  it("reads back a switched agent line's cost by key and its tools' sent lengths (#1174)", () => {
    const [committed] = readChatResults(join(resultsDir, "paid-model-choice-20261204.jsonl"));
    const agent = {
      ...committed!,
      provider: "anthropic" as const,
      anthropic_key: "backup" as const,
      mode: "agent" as const,
      tools: ["status_history", "pack_rules"],
      answer_cost_by_key: { first: 0.0015, backup: 0.003 },
      tool_chars: { status_history: 29_531, pack_rules: 412 },
      // The two answer parts and the grader's call (#1174 review: the parts are at most the line's cost).
      cost_usd: 0.006,
    };
    const file = resultsPath();

    appendChatResult(file, agent);

    expect(readChatResults(file)).toEqual([agent]);
  });

  it.each([
    ["a mode of tools", { mode: "tools" }, "mode "],
    ["a tool list that isn't a list", { mode: "agent", tools: "status_history" }, "tools "],
  ])("refuses %s, naming the field (#1170)", (_row, extra, field) => {
    const [committed] = readChatResults(join(resultsDir, "paid-model-choice-20261204.jsonl"));
    const file = resultsPath();
    writeFileSync(file, `${JSON.stringify({ ...committed, ...extra })}\n`);

    expect(() => readChatResults(file)).toThrow(`${file} line 1 isn't a result: ${field}`);
  });

  it.each([
    [
      "a cost by key naming a third key",
      { mode: "agent", answer_cost_by_key: { first: 0.001, backup: 0.001, third: 0.001 } },
      "answer_cost_by_key ",
    ],
    [
      "a tool's sent length below 0",
      { mode: "agent", tool_chars: { status_history: -1 } },
      "tool_chars.status_history ",
    ],
  ])("refuses %s, naming the field (#1174)", (_row, extra, field) => {
    const [committed] = readChatResults(join(resultsDir, "paid-model-choice-20261204.jsonl"));
    const file = resultsPath();
    writeFileSync(file, `${JSON.stringify({ ...committed, ...extra })}\n`);

    expect(() => readChatResults(file)).toThrow(`${file} line 1 isn't a result: ${field}`);
  });

  // A cost by key is written only when both keys paid, so a line holding one is refused rather than booked, in part,
  // to the grader's key by the report.
  it.each([
    ["no part", {}, "answer_cost_by_key.first "],
    ["the first key's part alone", { first: 0.001 }, "answer_cost_by_key.backup "],
    ["the backup's part alone", { backup: 0.001 }, "answer_cost_by_key.first "],
    ["a part of 0", { first: 0, backup: 0.001 }, "answer_cost_by_key.first "],
    [
      "parts that are more than the line cost",
      { first: 0.002, backup: 0.002 },
      "answer_cost_by_key ",
    ],
  ])("refuses a cost by key holding %s, naming the field (#1174 review)", (_row, byKey, field) => {
    const [committed] = readChatResults(join(resultsDir, "paid-model-choice-20261204.jsonl"));
    const file = resultsPath();
    const line = {
      ...committed,
      provider: "anthropic",
      anthropic_key: "backup",
      mode: "agent",
      cost_usd: 0.003,
      answer_cost_by_key: byKey,
    };
    writeFileSync(file, `${JSON.stringify(line)}\n`);

    expect(() => readChatResults(file)).toThrow(`${file} line 1 isn't a result: ${field}`);
  });

  /** A committed line whose grader call failed: no grader, its error, and `extra`. */
  const failedGrading = (extra: Record<string, unknown>): unknown => {
    const [line] = readChatResults(join(resultsDir, "local-qwen3.8-27b-20261204-graded.jsonl"));
    // Through JSON, so the grader set to undefined is left out, as a saved line leaves it.
    return JSON.parse(
      JSON.stringify({
        ...line,
        grader: undefined,
        pass: null,
        error: "Ask Warden's grader call answered 500",
        ...extra,
      }),
    );
  };

  it.each(["first", "backup"] as const)(
    "reads back a failed grader call's key, %s (#1129)",
    (key) => {
      const line = failedGrading({ grader_anthropic_key: key });
      const file = resultsPath();
      writeFileSync(file, `${JSON.stringify(line)}\n`);

      expect(readChatResults(file)).toEqual([line]);
    },
  );

  it.each(["third", "First", "", null])(
    "refuses a failed grader call's key of %j, naming the field (#1129)",
    (key) => {
      const file = resultsPath();
      writeFileSync(file, `${JSON.stringify(failedGrading({ grader_anthropic_key: key }))}\n`);

      expect(() => readChatResults(file)).toThrow(
        `${file} line 1 isn't a result: grader_anthropic_key `,
      );
    },
  );
});
