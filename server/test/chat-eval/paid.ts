// Ask Warden's eval, paid runs (spec #1072, slice 1c-i, #1082): each model built for the provider its key allows, the
// prices read from OpenRouter's public models list (no key, no data sent), the estimate printed before any paid call,
// and the cap. CHAT_EVAL_PAID_CAP_USD bounds a run as EVAL_PAID_CAP_USD bounds the Judge's: counting what the results
// file already spent, it refuses to start when the estimate could pass it, and stops before a case that could.
import { z } from "zod";
import { CallFailed, callJson, failureCode, type Fetch } from "../../src/http-call.ts";
import { mayBeBilled } from "../../src/modules/guard/judge.ts";
import {
  JUDGE_CALL_TIMEOUT_MS,
  localModel,
  OPENROUTER_BASE_URL,
  openRouterModel,
  type JudgeModel,
  type ModelUsage,
} from "../../src/modules/guard/judge-model.ts";
import { EVAL_LOCAL_CALL_TIMEOUT_MS } from "../judge-eval/harness.ts";
import { CHAT_MODEL_CALL } from "../../src/modules/chat/answers.ts";
import {
  CHAT_CALL_MAX_CHARS,
  CHAT_MAX_CALLS,
  type AgentCall,
} from "../../src/modules/chat/chat-agent.ts";
import {
  CHAT_AGENT_SYSTEM,
  CHAT_USER_MESSAGE_MAX_CHARS,
} from "../../src/modules/chat/chat-prompt.ts";
import { graderPrompt } from "./grader.ts";
import {
  ANTHROPIC_TOOLS,
  anthropicAgentCall,
  anthropicModel,
  BilledCallFailed,
  switchingAnthropicModel,
  type AnthropicKeyState,
} from "./anthropic-model.ts";
import type { ChatEvalModel } from "./settings.ts";

/** The most a run spends on paid calls (answers and grading, Anthropic's and OpenRouter's), counting the file's. */
export const CHAT_EVAL_PAID_CAP_USD = 2;

/**
 * The OpenRouter providers a model's calls are pinned to (`provider.only`, in place of OPENROUTER_PROVIDER's Anthropic),
 * beside its other terms: GPT-6 Luna on Azure, whose OpenAI endpoints keep data for safety review (spec #1072, Q9).
 * Since #1731 an unpinned model Anthropic doesn't serve gets no endpoint.
 */
export const OPENROUTER_PINS: Readonly<Record<string, readonly string[]>> = {
  "openai/gpt-6-luna": ["azure"],
};

/** What the estimate takes one call to send and answer, in tokens. */
export const ESTIMATE_TOKENS = { input: 4000, output: 500 } as const;

/**
 * The most a paid call may answer, in tokens (`max_tokens`: thinking or reasoning, billed as output, and text
 * together): an answer is a short paragraph (the longest in the local graded run stated 932 output tokens), a verdict
 * shorter. A call cut off there fails, and its case runs again on a rerun.
 */
export const CHAT_EVAL_MAX_TOKENS = { answer: 2048, grader: 1024 } as const;

/** OpenRouter's public models list: every model with its prices. */
export const OPENROUTER_MODELS_URL = `${OPENROUTER_BASE_URL}/models`;

/** A model's price, in US dollars per token. */
export type Price = { inputUsd: number; outputUsd: number };

/** A model's key in the run's maps: its provider and name. */
export const modelKey = (model: Pick<ChatEvalModel, "provider" | "model">) =>
  JSON.stringify([model.provider, model.model]);

/**
 * The JudgeModel behind `model`, naming its calls `step`; an `anthropic` one throws at a slug its table lacks, and,
 * given the run's `keys`, calls on its key and switches to the backup when that runs out of credit
 * (`switchingAnthropicModel`). A paid one's calls ask for at most `maxTokens`; a local one's are free, and unbounded as
 * before.
 */
export function chatEvalModel(
  model: ChatEvalModel,
  step: string,
  fetch: Fetch,
  maxTokens: number,
  keys?: AnthropicKeyState,
): JudgeModel {
  switch (model.provider) {
    case "local":
      return localModel({
        url: model.url,
        model: model.model,
        step,
        timeoutMs: EVAL_LOCAL_CALL_TIMEOUT_MS,
        allowLocalhost: true,
      });
    case "openrouter":
      return openRouterModel({
        apiKey: model.apiKey,
        model: model.model,
        only: OPENROUTER_PINS[model.model],
        maxTokens,
        fetch,
        step,
      });
    case "anthropic":
      return keys === undefined
        ? anthropicModel({ apiKey: model.apiKey, slug: model.model, maxTokens, fetch, step })
        : switchingAnthropicModel({ state: keys, slug: model.model, maxTokens, fetch, step });
  }
}

/**
 * The agent's model call for `model` in agent mode (#1170): Anthropic's Messages API with the read tools, on the run's
 * `keys`, switching to the backup as `chatEvalModel` does, each call asking for at most CHAT_EVAL_MAX_TOKENS.answer.
 * Throws at a model off Anthropic, or with no key state, which agent mode's settings never give
 * (`readChatEvalSettings`), and at a slug the Anthropic table lacks.
 */
export function chatEvalAgentCall(
  model: ChatEvalModel,
  fetch: Fetch,
  keys: AnthropicKeyState | undefined,
): AgentCall {
  if (model.provider !== "anthropic" || keys === undefined)
    throw new Error(
      `agent mode answers on Anthropic's API only, and ${model.model} would go to ${model.provider}`,
    );
  return anthropicAgentCall({
    state: keys,
    slug: model.model,
    maxTokens: CHAT_EVAL_MAX_TOKENS.answer,
    fetch,
    step: CHAT_MODEL_CALL,
  });
}

/** A price as the list states it: a decimal string at or above 0; "-1" (a router's dynamic price) is none. */
const Amount = z
  .string()
  .transform((text) => Number(text))
  .pipe(z.number().finite().nonnegative())
  .optional()
  .catch(undefined);

const ModelsList = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      pricing: z.object({ prompt: Amount, completion: Amount }).optional().catch(undefined),
    }),
  ),
});

const MODELS_LIST = "OpenRouter's models list";

/**
 * Each listed model's price, by slug, from OpenRouter's models list; a model with no usable price is left out. Throws
 * naming the list when it can't be read or isn't the expected shape.
 */
export async function readPrices(fetch: Fetch): Promise<Map<string, Price>> {
  let answer;
  try {
    answer = await callJson(fetch, {
      step: MODELS_LIST,
      url: OPENROUTER_MODELS_URL,
      init: { method: "GET" },
      timeoutMs: JUDGE_CALL_TIMEOUT_MS,
    });
  } catch (error) {
    if (!(error instanceof CallFailed)) throw error;
    throw new Error(
      `can't read ${MODELS_LIST} (${failureCode(error) ?? "an error"}), so the run can't price its paid calls`,
      { cause: error },
    );
  }
  if (!answer.ok)
    throw new Error(
      `${MODELS_LIST} answered ${answer.status}, so the run can't price its paid calls`,
    );
  const list = ModelsList.safeParse(answer.body);
  if (!list.success)
    throw new Error(
      `${MODELS_LIST} isn't the expected shape, so the run can't price its paid calls`,
    );
  return new Map(
    list.data.data.flatMap(({ id, pricing }) =>
      pricing?.prompt === undefined || pricing.completion === undefined
        ? []
        : [[id, { inputUsd: pricing.prompt, outputUsd: pricing.completion }] as const],
    ),
  );
}

/** What one call is taken to cost before it runs: ESTIMATE_TOKENS at `price`. */
export const callEstimateUsd = (price: Price) =>
  ESTIMATE_TOKENS.input * price.inputUsd + ESTIMATE_TOKENS.output * price.outputUsd;

/**
 * One call at ESTIMATE_TOKENS' input and all of its `maxTokens` as output, at `price`. Not a call's most, and not what
 * the cap counts: the run caps each case at its worst case (`oneCallAnswerWorstUsd`, `oneCallGradeWorstUsd` and the
 * agent's, #1174), whose input can pass 4,000 tokens. Kept as the figure the tests check those against.
 */
export const callWorstUsd = (price: Price, maxTokens: number) =>
  ESTIMATE_TOKENS.input * price.inputUsd + maxTokens * price.outputUsd;

/** Characters as the worst case counts them: 3 a token, rounded up, as the Judge's `promptTokens` counts text. */
const tokensOfChars = (chars: number) => Math.ceil(chars / 3);

/**
 * An answer of `calls` answer calls, each of all its max_tokens, in characters at 3 a token: what a grade's worst case
 * takes before the answer is known. A local model's call has no max_tokens, so once its answer is given, the grade's
 * worst case counts the answer's own text instead (#1174 review).
 */
const answerMaxChars = (calls: number) => 3 * calls * CHAT_EVAL_MAX_TOKENS.answer;

/**
 * Input a call sends beyond its messages and tools, in tokens: Anthropic's tool use system prompt (286 tokens for Haiku
 * and Sonnet 5.5), or a grader's structured-output prompt, and each message's framing, rounded up to an allowance.
 */
const ADDED_INPUT_TOKENS = 500;

/**
 * The most an agent case's record holds, in characters (#1170): as much as one agent call may send, so a record of
 * results the agent itself held whole holds them whole too.
 */
export const AGENT_RECORD_MAX_CHARS = CHAT_CALL_MAX_CHARS;

/**
 * The most characters an agent call's messages hold: CHAT_CALL_MAX_CHARS, or the first call's system and user messages
 * when those are longer, as the first call is made whatever their size.
 */
const AGENT_MESSAGES_MAX_CHARS = Math.max(
  CHAT_CALL_MAX_CHARS,
  CHAT_AGENT_SYSTEM.length + CHAT_USER_MESSAGE_MAX_CHARS,
);

/**
 * The most input tokens an agent case's answer call `call` (from 0) may send (#1170): its messages at their most, the
 * tool list, ADDED_INPUT_TOKENS, and each earlier call's whole output, its thinking sent back with its turn.
 */
export const agentCallInputTokens = (call: number) =>
  tokensOfChars(AGENT_MESSAGES_MAX_CHARS + JSON.stringify(ANTHROPIC_TOOLS).length) +
  ADDED_INPUT_TOKENS +
  call * CHAT_EVAL_MAX_TOKENS.answer;

/** The most an agent case's answer calls may cost (#1170): CHAT_MAX_CALLS of them, each at its most, at `price`. */
export const agentAnswerWorstUsd = (price: Price) =>
  Array.from({ length: CHAT_MAX_CALLS }, (_, call) => call).reduce(
    (sum, call) =>
      sum +
      agentCallInputTokens(call) * price.inputUsd +
      CHAT_EVAL_MAX_TOKENS.answer * price.outputUsd,
    0,
  );

/** The grader's prompt around an empty record and answer, in characters. */
const GRADER_PROMPT_CHARS = graderPrompt("", "").reduce(
  (sum, { content }) => sum + content.length,
  0,
);

/**
 * The most input tokens grading an agent case may send (#1170): the grader's prompt around a record of
 * AGENT_RECORD_MAX_CHARS and an answer of `answerChars` (by default, every answer call's max_tokens), and
 * ADDED_INPUT_TOKENS.
 */
export const agentGradeInputTokens = (answerChars = answerMaxChars(CHAT_MAX_CALLS)) =>
  tokensOfChars(GRADER_PROMPT_CHARS + AGENT_RECORD_MAX_CHARS + answerChars) + ADDED_INPUT_TOKENS;

/**
 * The most grading an agent case may cost (#1170): its input at its most, for an answer of `answerChars` when it's
 * known, and all of the grader's max_tokens.
 */
export const agentGradeWorstUsd = (price: Price, answerChars?: number) =>
  agentGradeInputTokens(answerChars) * price.inputUsd +
  CHAT_EVAL_MAX_TOKENS.grader * price.outputUsd;

/**
 * The most input tokens a one-call case's answer call may send (#1174): its system prompt and a user message of
 * CHAT_USER_MESSAGE_MAX_CHARS, and ADDED_INPUT_TOKENS. The one-call system prompt is the agent's less its tools
 * paragraph, so CHAT_AGENT_SYSTEM's length bounds it.
 */
export const oneCallAnswerInputTokens = () =>
  tokensOfChars(CHAT_AGENT_SYSTEM.length + CHAT_USER_MESSAGE_MAX_CHARS) + ADDED_INPUT_TOKENS;

/** The most a one-call case's answer call may cost (#1174): its input at its most, and all of its max_tokens. */
export const oneCallAnswerWorstUsd = (price: Price) =>
  oneCallAnswerInputTokens() * price.inputUsd + CHAT_EVAL_MAX_TOKENS.answer * price.outputUsd;

/**
 * The most input tokens grading a one-call case may send (#1174): the grader's prompt around a record of
 * CHAT_USER_MESSAGE_MAX_CHARS (the user message the answer call sent) and an answer of `answerChars` (by default, the
 * answer call's max_tokens), and ADDED_INPUT_TOKENS.
 */
export const oneCallGradeInputTokens = (answerChars = answerMaxChars(1)) =>
  tokensOfChars(GRADER_PROMPT_CHARS + CHAT_USER_MESSAGE_MAX_CHARS + answerChars) +
  ADDED_INPUT_TOKENS;

/**
 * The most grading a one-call case may cost (#1174), and so a one-call regrade: its input at its most, for an answer of
 * `answerChars` when it's known (a saved answer, or one just given), and all of the grader's max_tokens.
 */
export const oneCallGradeWorstUsd = (price: Price, answerChars?: number) =>
  oneCallGradeInputTokens(answerChars) * price.inputUsd +
  CHAT_EVAL_MAX_TOKENS.grader * price.outputUsd;

/** An amount in dollars, as the estimate and the cap print it. */
export const usd = (amount: number) => `$${amount.toFixed(3)}`;

/** One paid model's part in the estimate: what it does, how many calls, at what price. */
type Part = { model: ChatEvalModel; role: "answer" | "grader"; calls: number; price: Price };

const perMillion = (perToken: number) => `$${(perToken * 1_000_000).toFixed(2)}`;

/**
 * The estimate's printed lines and its total, for `parts` (each paid model's calls) with `spentUsd` already in the
 * results file; the Anthropic part is named "Anthropic backup" when the run starts on the backup key (#1137). Throws,
 * before any paid call, when the total could pass CHAT_EVAL_PAID_CAP_USD.
 */
export function estimate(parts: readonly Part[], spentUsd: number): string[] {
  const anthropicLabel = parts.some(
    ({ model }) => model.provider === "anthropic" && model.key === "backup",
  )
    ? "Anthropic backup"
    : "Anthropic";
  const cost = (part: Part) => part.calls * callEstimateUsd(part.price);
  const byKey = (provider: ChatEvalModel["provider"]) =>
    parts
      .filter((part) => part.model.provider === provider)
      .reduce((sum, part) => sum + cost(part), 0);
  const total = byKey("anthropic") + byKey("openrouter");
  const calls = parts.reduce((sum, part) => sum + part.calls, 0);
  const lines = [
    `estimate: ${calls} paid calls, each taken as about ${ESTIMATE_TOKENS.input.toLocaleString("en")} input and ` +
      `${ESTIMATE_TOKENS.output} output tokens`,
    ...parts.map(
      (part) =>
        `  ${part.model.provider} ${part.model.model} (${part.role}): ${part.calls} calls at ` +
        `${perMillion(part.price.inputUsd)} in, ${perMillion(part.price.outputUsd)} out per million tokens, ` +
        `${usd(cost(part))}`,
    ),
    `estimate by key: ${anthropicLabel} ${usd(byKey("anthropic"))}, OpenRouter ${usd(byKey("openrouter"))}, ` +
      `total ${usd(total)}, with ${usd(spentUsd)} already spent in the results file, beside the ` +
      `${usd(CHAT_EVAL_PAID_CAP_USD)} cap`,
  ];
  if (spentUsd + total > CHAT_EVAL_PAID_CAP_USD)
    throw new EstimateOverCap(
      lines,
      `the estimate, ${usd(total)} with ${usd(spentUsd)} already spent, is over the ` +
        `${usd(CHAT_EVAL_PAID_CAP_USD)} cap (CHAT_EVAL_PAID_CAP_USD): run fewer models or cases`,
    );
  return lines;
}

/**
 * Before any paid call: the paid models of `parts` that have calls to make, each priced from OpenRouter's models list,
 * and the estimate printed with `log`. Throws when the list can't be read or prices no such model, and, having printed
 * the estimate, when it is over the cap. Reads nothing when no paid model has a call to make.
 */
export async function priceAndEstimate({
  parts,
  spentUsd,
  fetch,
  log,
}: {
  parts: readonly Omit<Part, "price">[];
  spentUsd: number;
  fetch: Fetch;
  log: (line: string) => void;
}): Promise<Map<string, Price>> {
  const paid = parts.filter(({ model, calls }) => model.provider !== "local" && calls > 0);
  if (paid.length === 0) return new Map();
  const prices = pricesFor(
    paid.map(({ model }) => model),
    await readPrices(fetch),
  );
  try {
    estimate(
      paid.map((part) => ({ ...part, price: prices.get(modelKey(part.model))! })),
      spentUsd,
    ).forEach((line) => log(line));
  } catch (error) {
    if (error instanceof EstimateOverCap) error.lines.forEach((line) => log(line));
    throw error;
  }
  return prices;
}

/** The estimate is over the cap: the run starts no paid call. Holds the estimate's lines, for printing. */
export class EstimateOverCap extends Error {
  override name = "EstimateOverCap";
  readonly lines: string[];
  constructor(lines: string[], message: string) {
    super(message);
    this.lines = lines;
  }
}

/** Each paid model's price, by `modelKey`; throws naming a paid model the list holds no price for. */
export function pricesFor(
  models: readonly ChatEvalModel[],
  listed: ReadonlyMap<string, Price>,
): Map<string, Price> {
  return new Map(
    models
      .filter(({ provider }) => provider !== "local")
      .map((model) => {
        const price = listed.get(model.model);
        if (price === undefined)
          throw new Error(
            `${MODELS_LIST} has no price for ${model.model}, so the run can't estimate its calls: name a listed model`,
          );
        return [modelKey(model), price];
      }),
  );
}

/**
 * What a paid call cost: OpenRouter's stated cost; for Anthropic's, its stated tokens at the listed price, a billed
 * failure's too (BilledCallFailed); otherwise, and for any other failure that may have been billed, its estimated
 * cost. A local call, or a failure not billed, costs 0.
 */
export function callCostUsd(
  model: ChatEvalModel,
  price: Price | undefined,
  outcome: { usage: ModelUsage | undefined } | { error: unknown },
): number {
  if (model.provider === "local" || price === undefined) return 0;
  if ("error" in outcome && !mayBeBilled(outcome.error)) return 0;
  const usage =
    "error" in outcome
      ? outcome.error instanceof BilledCallFailed
        ? outcome.error.usage
        : undefined
      : outcome.usage;
  const { inputTokens, outputTokens, costUsd } = usage ?? {};
  if (model.provider === "openrouter" && costUsd !== undefined) return costUsd;
  if (model.provider === "anthropic" && inputTokens !== undefined && outputTokens !== undefined)
    return inputTokens * price.inputUsd + outputTokens * price.outputUsd;
  return callEstimateUsd(price);
}
