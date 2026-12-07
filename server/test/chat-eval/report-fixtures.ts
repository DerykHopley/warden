// Results lines for the eval report's tests (#1092): one valid `ChatEvalResultLine` per case, passing by default,
// graded by Sonnet through Anthropic, with what a test changes laid over it.
import { appendFileSync, writeFileSync } from "node:fs";
import type { ChatCase } from "./cases.ts";
import { CHAT_CHECKS, phrasings, type ChatChecks } from "./check.ts";
import { ChatEvalResultLine } from "./results.ts";

export const SONNET = "anthropic/claude-sonnet-5.5";
export const HAIKU = "anthropic/claude-haiku-5.5";
export const OSS = "openai/gpt-oss-120b";

/** Every check passed: no problem in any. */
export const noProblems = (): ChatChecks =>
  Object.fromEntries(CHAT_CHECKS.map((name) => [name, []])) as unknown as ChatChecks;

/** A grader field: Sonnet's yes through Anthropic, at $0.001, with what `change` sets laid over it. */
export const sonnetSaid = (
  change: Partial<NonNullable<ChatEvalResultLine["grader"]>> = {},
): NonNullable<ChatEvalResultLine["grader"]> => ({
  model: SONNET,
  provider: "anthropic",
  supported: "yes",
  unsupported_claims: [],
  cleared: [],
  cost_usd: 0.001,
  ...change,
});

/** An answer that says none of a case's must-say facts. */
const SAYS_NO_FACT = "Nothing to add.";

/**
 * The answer a line holds unless `change` sets one: since the report re-scores `must_say` on the saved answer (#1226),
 * it agrees with the line's saved `must_say`. It says each of `c`'s facts, in its first phrasing, when that saved
 * none missed, and none of them when it saved a miss.
 */
const answerFor = (c: ChatCase, change: Partial<ChatEvalResultLine>) =>
  (change.checks?.must_say.length ?? 0) > 0
    ? SAYS_NO_FACT
    : c.must_say.map((fact) => `${phrasings(fact)[0]}.`).join(" ");

/**
 * `c`'s line on Haiku through Anthropic, passing and graded by Sonnet, with `change` laid over it; checked. Its answer
 * agrees with its saved `must_say` (`answerFor`) unless `change` sets one.
 */
export const chatLine = (
  c: ChatCase,
  change: Partial<ChatEvalResultLine> = {},
): ChatEvalResultLine =>
  ChatEvalResultLine.parse({
    model: HAIKU,
    provider: "anthropic",
    case: c.name,
    stratum: c.stratum,
    split: c.split,
    answer: answerFor(c, change),
    refused: false,
    checks: noProblems(),
    pass: true,
    grader: sonnetSaid(),
    input_tokens: 4000,
    output_tokens: 300,
    cost_usd: 0.005,
    ms: 1000,
    error: null,
    at: "2026-12-04T08:00:00.000Z",
    ...change,
  });

/** The reply a grader gives for `verdict`, as `gradeAnswer` saves it since #1105. */
export const replyOf = (verdict: { supported: "yes" | "no"; unsupported_claims: string[] }) =>
  JSON.stringify(verdict);

/**
 * What a line laid over `chatLine` holds for a grader's no: a fail, with the grader's reply saved (#1105); `rawReply`
 * null leaves it out, as a line from before #1105 has none.
 */
export const saidNo = (
  claim = "a made-up claim",
  rawReply: string | null = replyOf({ supported: "no", unsupported_claims: [claim] }),
): Partial<ChatEvalResultLine> => ({
  pass: false,
  grader: sonnetSaid({
    supported: "no",
    unsupported_claims: [claim],
    ...(rawReply === null ? {} : { raw_reply: rawReply }),
  }),
});

/**
 * What a line laid over `chatLine` holds when a regrade of its saved answer failed at the grader call (`regrade` in
 * `harness.ts`): the saved answer and checks, no verdict, the grader's error, and the grader call's cost alone.
 */
export const failedRegrade = (costUsd: number, at: string): Partial<ChatEvalResultLine> => ({
  pass: null,
  grader: undefined,
  cost_usd: costUsd,
  error: "Ask Warden's grader call answered no valid verdict",
  at,
});

/** What a line laid over `chatLine` holds for a failed answer call: no answer, no checks, no pass, its error. */
export const failedCall = (error = "OpenRouter answered 429"): Partial<ChatEvalResultLine> => ({
  answer: null,
  checks: null,
  pass: null,
  grader: undefined,
  input_tokens: null,
  output_tokens: null,
  cost_usd: 0,
  error,
});

/** One line per case in `cases`, each `chatLine` with what `change` gives for that case. */
export const fullFile = (
  cases: readonly ChatCase[],
  change: (c: ChatCase) => Partial<ChatEvalResultLine> = () => ({}),
): ChatEvalResultLine[] => cases.map((c) => chatLine(c, change(c)));

/** Writes `lines` to `file` as JSON Lines. */
export function writeResults(file: string, lines: readonly ChatEvalResultLine[]): void {
  writeFileSync(file, "");
  for (const line of lines) appendFileSync(file, `${JSON.stringify(line)}\n`);
}
