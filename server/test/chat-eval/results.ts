// Ask Warden's eval results (spec #1072, slice 1b): one JSON line per case answered on a model, added to the results
// file before the next case, so a stopped run keeps what it did and the next one carries on from it. The grader and
// report of slice 1c (#1082) read the same file through `readChatResults`.
import { appendFileSync, readFileSync } from "node:fs";
import { z } from "zod";
import { CASE_SPLITS, firstIssue } from "../judge-eval/eval-cases.ts";
import { CHAT_STRATA } from "./cases.ts";
import { CHAT_CHECKS, type ChatCheckName } from "./check.ts";
import {
  ANTHROPIC_KEYS,
  CHAT_EVAL_MODES,
  CHAT_EVAL_PROVIDERS,
  type AnthropicKey,
  type ChatEvalMode,
  type ChatEvalModel,
  type ChatEvalProvider,
} from "./settings.ts";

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

/** Which of the eval's Anthropic keys paid for a call (#1137): absent off Anthropic, and on a line from before #1137. */
const AnthropicKeyField = z.enum(ANTHROPIC_KEYS).optional();

/** The Anthropic key that paid for a line's or a grader's call: an `anthropic` one written before #1137 was on the first. */
export const anthropicKeyOf = (paid: {
  provider: ChatEvalProvider;
  anthropic_key?: AnthropicKey | undefined;
}): AnthropicKey | undefined =>
  paid.provider === "anthropic" ? (paid.anthropic_key ?? "first") : undefined;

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
  /** Which Anthropic key paid for its call (#1137), on an `anthropic` grader; a line from before it was on the first. */
  anthropic_key: AnthropicKeyField,
});

/** A results line's fields, before the check across them (`ChatEvalResultLine`). */
const ResultLineFields = z.strictObject({
  model: z.string().min(1),
  provider: z.enum(CHAT_EVAL_PROVIDERS),
  /** Which Anthropic key paid for the answer's call (#1137), on an `anthropic` line; a line from before it was on the first. */
  anthropic_key: AnthropicKeyField,
  case: z.string().min(1),
  /** How the case was answered (#1170): in one call, or through the agent; a line from before it has none (`modeOf`). */
  mode: z.enum(CHAT_EVAL_MODES).optional(),
  /** On an agent line (#1170), the tools the agent read, each once, in the order read; a one-call line has none. */
  tools: z.array(z.string().min(1)).optional(),
  /**
   * On an agent line (#1174), each tool's result as the agent's call sent it, in characters, so a regrade fits it again
   * to the same length; a line written before #1174 has none, and is regraded on each tool fitted to the record.
   */
  tool_chars: z.record(z.string().min(1), Count).optional(),
  /**
   * What each Anthropic key paid for the answer's calls (#1174), when both did (an agent case that switched keys
   * mid-case): `anthropic_key` names the backup. Absent when one key paid them all, as on a line from before #1174.
   * Both parts are above 0, and together at most `cost_usd` (#1174 review): `costByKey` books the rest to the grader.
   */
  answer_cost_by_key: z
    .strictObject({ first: z.number().positive(), backup: z.number().positive() })
    .optional(),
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
   * Which Anthropic key a failed grader call was on (#1129), on an `anthropic` grader: a line with a verdict holds it in
   * `grader.anthropic_key` instead. Absent off Anthropic, with no grader call, and on a line from before #1129.
   */
  grader_anthropic_key: AnthropicKeyField,
  /**
   * What that failed grader call cost (#1371), part of `cost_usd`; 0 when it failed before any priced reply. Set only
   * with `grader_anthropic_key`, never beside a verdict, which holds its cost in `grader.cost_usd`; absent on a line
   * from before #1371.
   */
  grader_cost_usd: Cost.optional(),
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

/** How far a part of a line's cost, summed apart from it, may pass it: a float's rounding, in USD. */
const ROUNDING_USD = 1e-9;

/**
 * One case's answer on one model, its checks and, from #1082, the grader's verdict. Its answer's cost by key (#1174
 * review) and its failed grader call's cost (#1371) are each at most its cost, give or take ROUNDING_USD. The failed
 * grader call's cost comes only with its key, and never beside a verdict (#1371 review).
 */
export const ChatEvalResultLine = ResultLineFields.refine(
  ({ answer_cost_by_key: byKey, cost_usd }) =>
    byKey === undefined || byKey.first + byKey.backup <= cost_usd + ROUNDING_USD,
  { path: ["answer_cost_by_key"], message: "holds more than the line's cost_usd" },
)
  .refine(
    ({ grader_cost_usd: graderCost, cost_usd }) =>
      graderCost === undefined || graderCost <= cost_usd + ROUNDING_USD,
    { path: ["grader_cost_usd"], message: "is more than the line's cost_usd" },
  )
  .refine(
    ({ grader_cost_usd: graderCost, grader_anthropic_key: key }) =>
      graderCost === undefined || key !== undefined,
    { path: ["grader_cost_usd"], message: "is set without grader_anthropic_key" },
  )
  .refine(
    ({ grader_cost_usd: graderCost, grader }) => graderCost === undefined || grader === undefined,
    { path: ["grader_cost_usd"], message: "is set beside a grader verdict" },
  );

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

/** A model as the current-line rule tells models apart: its name and who answers it. */
type ModelRef = Pick<ChatEvalModel, "provider" | "model">;

/** Whether a model is local or paid: a paid model is one model whichever route (Anthropic or OpenRouter) took it. */
export const kindOf = (provider: ChatEvalProvider) => (provider === "local" ? "local" : "paid");

/** How a line was answered: its `mode`, or one call for a line written before #1170, which has none. */
export const modeOf = (line: Pick<ChatEvalResultLine, "mode">): ChatEvalMode =>
  line.mode ?? "one_call";

/**
 * The model, case and mode a line is the result of, not the route: a later line for the same one replaces it. A local
 * model stays apart from a paid one of the same name, and an agent answer from a one-call one (#1170).
 */
export const lineKey = (line: Pick<ChatEvalResultLine, "provider" | "model" | "case" | "mode">) =>
  JSON.stringify([kindOf(line.provider), line.model, line.case, modeOf(line)]);

/**
 * Whether `graded` is the verdict of `grader`: the same model, matched by model rather than route. No grader (`null`,
 * the eval report's run from before the grader) graded nothing.
 */
export const gradedBy = (graded: ChatEvalResultLine["grader"], grader: ModelRef | null) =>
  graded !== undefined &&
  grader !== null &&
  graded.model === grader.model &&
  kindOf(graded.provider) === kindOf(grader.provider);

/**
 * Each (model, case)'s current line on a run whose grader is `grader`: its latest, except that a line with no answer
 * (a failed answer call) never replaces one holding an answer, as a saved answer isn't answered again; and a line with
 * an error (a failed grader call) never replaces an error-free one `grader` graded, as that verdict still stands. The
 * eval run (`runChatEval`) and its report (`renderChatReport`) both read lines through it, so they can't disagree.
 */
export function currentLines(
  results: readonly ChatEvalResultLine[],
  grader: ModelRef | null,
): Map<string, ChatEvalResultLine> {
  const current = new Map<string, ChatEvalResultLine>();
  for (const line of results) {
    const key = lineKey(line);
    const held = current.get(key);
    const keepsAnswer = line.checks === null && held !== undefined && held.checks !== null;
    const keepsVerdict =
      line.error !== null &&
      held !== undefined &&
      held.error === null &&
      gradedBy(held.grader, grader);
    if (!keepsAnswer && !keepsVerdict) current.set(key, line);
  }
  return current;
}
