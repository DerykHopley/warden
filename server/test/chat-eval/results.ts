// Ask Warden's eval results (spec #1072, slice 1b): one JSON line per case answered on a model, added to the results
// file before the next case, so a stopped run keeps what it did and the next one carries on from it. The grader and
// report of slice 1c (#1082) read the same file through `readChatResults`.
import { appendFileSync, readFileSync } from "node:fs";
import { z } from "zod";
import { CASE_SPLITS, firstIssue } from "../judge-eval/eval-cases.ts";
import { EVAL_PROVIDERS } from "../judge-eval/settings.ts";
import { CHAT_STRATA } from "./cases.ts";
import { CHAT_CHECKS, type ChatCheckName } from "./check.ts";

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

/** One case's answer on one model, and its checks. */
export const ChatEvalResultLine = z.strictObject({
  model: z.string().min(1),
  provider: z.enum(EVAL_PROVIDERS),
  case: z.string().min(1),
  stratum: z.enum(CHAT_STRATA),
  split: z.enum(CASE_SPLITS),
  /** The answer's text; null when the model refused or the call failed. */
  answer: z.string().nullable(),
  refused: z.boolean(),
  /** Each check's problems, empty when it passed (`checkAnswer`); null when the call failed. */
  checks: Checks.nullable(),
  /** Whether every check passed; null when the call failed (`error` says why). */
  pass: z.boolean().nullable(),
  /** What the call's usage stated; null when it stated none. */
  input_tokens: Count.nullable(),
  output_tokens: Count.nullable(),
  /** What the call cost: always 0 for a local model. */
  cost_usd: z.number().nonnegative(),
  /** From the question to the answer. */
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
