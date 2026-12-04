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
import { checkGrader, GRADER_CHECK_ANSWERS } from "./grader-check.ts";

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

    expect(results.filter(({ match }) => !match)).toMatchObject([
      { answer: flipped.answer, got: flipped.expected === "yes" ? "no" : "yes", error: null },
      { answer: failed.answer, got: undefined, error: "Ask Warden's grader call answered 500" },
    ]);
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
