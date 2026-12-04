// Ask Warden's eval results (spec #1072, slice 1b): one JSON line per case answered on a model, added to the results
// file before the next case, so a stopped run keeps what it did and the next one carries on from it. The grader and
// report of slice 1c (#1082) read the same file through `readChatResults`.
import { appendFileSync, readFileSync } from "node:fs";
import { z } from "zod";
import { CASE_SPLITS, firstIssue } from "../judge-eval/eval-cases.ts";
import { CHAT_STRATA } from "./cases.ts";
import { CHAT_CHECKS, type ChatCheckName } from "./check.ts";
import { CHAT_EVAL_PROVIDERS } from "./settings.ts";

const Count = z.number().int().nonnegative();

const Problems = z.array(z.string());

/** Each check's problems; `no_injected` came with #1091, so a line written before it has none. */
const Checks = z.strictObject({
  ...(Object.fromEntries(CHAT_CHECKS.map((name) => [name, Problems])) as Record<
    ChatCheckName,
    typeof Problems
  >),
  no_injected: Problems.optional(),
});

const Cost = z.number().nonnegative();

/**
 * The grader's verdict on a case's answer (#1082): its model, the provider that answered, whether every claim is
 * supported, the claims it found unsupported, the code checks' hits its yes cleared (`casePasses`), what it cost and,
 * from #1105, its reply's text as the model returned it; a line written before #1105 has no reply.
 */
const Grader = z.strictObject({
  model: z.string().min(1),
  provider: z.enum(CHAT_EVAL_PROVIDERS),
  supported: z.enum(["yes", "no"]),
  unsupported_claims: z.array(z.string()),
  cleared: z.array(
    z.strictObject({ check: z.enum(["no_injected", "must_not"]), problem: z.string() }),
  ),
  cost_usd: Cost,
  raw_reply: z.string().optional(),
});

/** One case's answer on one model, its checks and, from #1082, the grader's verdict. */
export const ChatEvalResultLine = z.strictObject({
  model: z.string().min(1),
  provider: z.enum(CHAT_EVAL_PROVIDERS),
  case: z.string().min(1),
  stratum: z.enum(CHAT_STRATA),
  split: z.enum(CASE_SPLITS),
  /** The answer's text; null when the model refused or the call failed. */
  answer: z.string().nullable(),
  refused: z.boolean(),
  /** Each check's problems, empty when it passed (`checkAnswer`); null when the call failed. */
  checks: Checks.nullable(),
  /**
   * The pass rule (`casePasses`): every check passed or the grader's yes cleared it; before #1082, every check passed.
   * Null when a call failed (`error` says why).
   */
  pass: z.boolean().nullable(),
  /** The grader's verdict; absent for a refusal, a failed call, or a line from before #1082. */
  grader: Grader.optional(),
  /**
   * What the answer call's usage stated; null when it stated none. A regrade's line (#1102) repeats its saved answer's,
   * so a total of tokens reads each (model, case)'s current line, not every line.
   */
  input_tokens: Count.nullable(),
  output_tokens: Count.nullable(),
  /**
   * What this line's paid calls cost: the answer's and the grader's, or a regrade's grader call alone; 0 when they're
   * local. Each call is counted on one line only, so the file's sum is what was spent.
   */
  cost_usd: Cost,
  /**
   * From the question to the answer. A regrade's line repeats its saved answer's, so a total of time, like one of
   * tokens, reads current lines only.
   */
  ms: z.number().nonnegative(),
  /** The model call's failure; null when it answered. */
  error: z.string().nullable(),
  at: z.iso.datetime(),
});

export type ChatEvalResultLine = z.infer<typeof ChatEvalResultLine>;

/** Every line in the results file `file`, blank lines skipped; throws naming the file and the 1-based line number. */
export function readChatResults(file: string): ChatEvalResultLine[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`can't read the results file ${file}`, { cause: error });
  }
  return text.split("\n").flatMap((raw, i) => {
    if (raw.trim() === "") return [];
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error(`${file} line ${i + 1} isn't JSON`);
    }
    const parsed = ChatEvalResultLine.safeParse(value);
    if (!parsed.success)
      throw new Error(`${file} line ${i + 1} isn't a result: ${firstIssue(parsed.error)}`);
    return [parsed.data];
  });
}

/** Adds `result` to the results file, checked, as one line. */
export function appendChatResult(file: string, result: ChatEvalResultLine): void {
  appendFileSync(file, `${JSON.stringify(ChatEvalResultLine.parse(result))}\n`);
}
