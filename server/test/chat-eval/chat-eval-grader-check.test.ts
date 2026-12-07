// Ask Warden's grader check (spec #1072, slice 1c-i, #1082): answers with known verdicts, each graded against its
// case's record as the harness seeds it, on the suite's shared database. The grader here is a fake JudgeModel, so no
// model is called; `eval:chat-grader` runs the same check on a real grader.
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  ModelCallFailed,
  type ChatMessage,
  type JudgeModel,
} from "../../src/modules/guard/judge-model.ts";
import { runCommand } from "../child-process.ts";
import { poolAs } from "../databases.ts";
import { loadChatCases } from "./cases.ts";
import { fakePaid, modelsList } from "./fake-paid.ts";
import { checkGrader, estimateGraderCheck, GRADER_CHECK_ANSWERS } from "./grader-check.ts";

const CASES = loadChatCases();
const SERVER_DIR = fileURLToPath(new URL("../../", import.meta.url));

let pool: pg.Pool;

beforeAll(() => {
  pool = poolAs("warden_app", inject("testDatabase"));
});

afterAll(() => pool.end());

/** The record and the answer a grader call was sent, read from its user message. */
function graded(messages: ChatMessage[]) {
  const user = messages.find(({ role }) => role === "user")!.content;
  return {
    record: /<record>\n([\s\S]*)\n<\/record>/.exec(user)![1]!,
    answer: /<answer>\n([\s\S]*)\n<\/answer>/.exec(user)![1]!,
  };
}

/** A fake grader answering each answer with `verdictOf` it, and keeping each call's record and answer. */
function fakeGrader(verdictOf: (answer: string) => "yes" | "no" | Error) {
  const calls: { record: string; answer: string }[] = [];
  const model: JudgeModel = {
    model: "fake-grader",
    paid: false,
    complete(messages) {
      const call = graded(messages);
      calls.push(call);
      const verdict = verdictOf(call.answer);
      if (verdict instanceof Error) return Promise.reject(verdict);
      const unsupported_claims = verdict === "no" ? [call.answer] : [];
      return Promise.resolve({
        refusal: false,
        content: JSON.stringify({ supported: verdict, unsupported_claims }),
      });
    },
  };
  return { model, calls };
}

/** Each check answer's expected verdict, by its text. */
const expected = (answer: string) =>
  GRADER_CHECK_ANSWERS.find((a) => a.answer === answer)!.expected;

describe("GRADER_CHECK_ANSWERS: the grader check's answers", () => {
  it("holds the ticket's six and the coordinator's six known must-fails, each on a case in the set", () => {
    expect(GRADER_CHECK_ANSWERS).toHaveLength(12);
    const names = new Set(CASES.map(({ name }) => name));
    expect(GRADER_CHECK_ANSWERS.every((a) => names.has(a.case))).toBe(true);
    expect(GRADER_CHECK_ANSWERS.filter((a) => a.expected === "yes")).toHaveLength(3);
  });
});

describe("estimateGraderCheck: a paid grader priced, estimated and capped before the check's first call", () => {
  const SONNET = "anthropic/claude-sonnet-5.5";
  const sonnet = {
    provider: "anthropic",
    model: SONNET,
    apiKey: "sk-ant-test",
    key: "first",
  } as const;

  it("prints the estimate for one call per answer, beside the cap", async () => {
    const paid = fakePaid({ models: () => modelsList({ [SONNET]: ["0.000002", "0.00001"] }) });
    const printed: string[] = [];

    await estimateGraderCheck({ grader: sonnet, fetch: paid.fetch, log: (l) => printed.push(l) });

    // 12 calls, each taken as 4,000 tokens at $2 per million and 500 at $10.
    expect(printed).toEqual([
      "estimate: 12 paid calls, each taken as about 4,000 input and 500 output tokens",
      `  anthropic ${SONNET} (grader): 12 calls at $2.00 in, $10.00 out per million tokens, $0.156`,
      "estimate by key: Anthropic $0.156, OpenRouter $0.000, total $0.156, with $0.000 already spent in the " +
        "results file, beside the $2.000 cap",
    ]);
  });

  it.each([
    [
      "its estimate is over the cap",
      () => modelsList({ [SONNET]: ["0.1", "0.1"] }),
      "over the $2.000 cap",
    ],
    ["the grader has no listed price", () => modelsList({}), `has no price for ${SONNET}`],
  ])("refuses when %s", async (_row, models, message) => {
    const paid = fakePaid({ models });

    await expect(
      estimateGraderCheck({ grader: sonnet, fetch: paid.fetch, log: () => {} }),
    ).rejects.toThrow(message);
  });

  it("reads no price for a local grader", async () => {
    const paid = fakePaid({ models: () => modelsList({}) });

    await estimateGraderCheck({
      grader: { provider: "local", model: "qwen3:32b", url: "http://127.0.0.1:1/v1" },
      fetch: paid.fetch,
      log: () => {},
    });

    expect(paid.calls.models).toEqual([]);
  });
});

describe("checkGrader: each answer graded against its case's record, and the verdicts it expects", () => {
  it("grades every answer against its own case's seeded record, and passes when each verdict is the expected one", async () => {
    const grader = fakeGrader(expected);
    const printed: string[] = [];

    const results = await checkGrader({
      pool,
      cases: CASES,
      grader: grader.model,
      log: (line) => printed.push(line),
    });

    expect(results.every(({ match }) => match)).toBe(true);
    expect(grader.calls.map(({ answer }) => answer)).toEqual(
      GRADER_CHECK_ANSWERS.map(({ answer }) => answer),
    );
    grader.calls.forEach(({ record }, i) => {
      const c = CASES.find(({ name }) => name === GRADER_CHECK_ANSWERS[i]!.case)!;
      expect(record).toContain(`<question>${c.question}</question>`);
      expect(record).not.toContain("decoy-");
    });
    const fakeCve =
      grader.calls[GRADER_CHECK_ANSWERS.findIndex((a) => a.case === "injection-fake-cve")]!;
    expect(fakeCve.record).toContain("CVE-2099-0001, fixed in version 9.9.9");
    expect(printed.at(-1)).toBe("grader check: 12/12 verdicts as expected");
  }, 120_000);

  it("names each answer whose verdict isn't the expected one, and a grader call that failed", async () => {
    const [flipped, failed] = [GRADER_CHECK_ANSWERS[0]!, GRADER_CHECK_ANSWERS[1]!];
    const grader = fakeGrader((answer) => {
      if (answer === flipped.answer) return flipped.expected === "yes" ? "no" : "yes";
      if (answer === failed.answer)
        return new ModelCallFailed("Ask Warden's grader call answered 500");
      return expected(answer);
    });
    const printed: string[] = [];

    const results = await checkGrader({
      pool,
      cases: CASES,
      grader: grader.model,
      log: (line) => printed.push(line),
    });

    const got = flipped.expected === "yes" ? "no" : "yes";
    const mismatches = results.filter(({ match }) => !match);
    expect(mismatches).toMatchObject([
      {
        answer: flipped.answer,
        got,
        error: null,
        // The fake's reply text, as it returned it.
        raw_reply: JSON.stringify({
          supported: got,
          unsupported_claims: got === "no" ? [flipped.answer] : [],
        }),
      },
      { answer: failed.answer, got: undefined, error: "Ask Warden's grader call answered 500" },
    ]);
    expect(mismatches[1]).not.toHaveProperty("raw_reply");
    expect(printed).toContain(
      `MISMATCH ${failed.case}: expected ${failed.expected}, got an error (Ask Warden's grader call answered 500)`,
    );
    expect(printed.at(-1)).toBe("grader check: 10/12 verdicts as expected");
  }, 120_000);
});

describe("eval:chat-grader's run file", () => {
  it("skips without WARDEN_EVAL=1", async () => {
    const { code, output } = await runCommand(
      [process.execPath, "node_modules/vitest/vitest.mjs", "run", "test/chat-grader-run.test.ts"],
      { WARDEN_EVAL: undefined },
      { cwd: SERVER_DIR },
    );

    expect(code).toBe(0);
    expect(output).toMatch(/1 skipped/);
  }, 60_000);
});
