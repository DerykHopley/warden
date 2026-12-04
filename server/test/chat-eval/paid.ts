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
import { anthropicModel } from "./anthropic-model.ts";
import type { ChatEvalModel } from "./settings.ts";

/** The most a run spends on paid calls (answers and grading, Anthropic's and OpenRouter's), counting the file's. */
export const CHAT_EVAL_PAID_CAP_USD = 2;

/**
 * The OpenRouter providers a model's calls are pinned to (`provider.only`), beside OPENROUTER_PROVIDER's terms: GPT-6
 * Luna on Azure, whose OpenAI endpoints keep data for safety review (spec #1072, Q9).
 */
export const OPENROUTER_PINS: Readonly<Record<string, readonly string[]>> = {
  "openai/gpt-6-luna": ["azure"],
};

/** What the estimate takes one call to send and answer, in tokens. */
export const ESTIMATE_TOKENS = { input: 4000, output: 500 } as const;

/** OpenRouter's public models list: every model with its prices. */
export const OPENROUTER_MODELS_URL = `${OPENROUTER_BASE_URL}/models`;

/** A model's price, in US dollars per token. */
export type Price = { inputUsd: number; outputUsd: number };

/** A model's key in the run's maps: its provider and name. */
export const modelKey = (model: Pick<ChatEvalModel, "provider" | "model">) =>
  JSON.stringify([model.provider, model.model]);

/** The JudgeModel behind `model`, naming its calls `step`; an `anthropic` one throws at a slug its table lacks. */
export function chatEvalModel(model: ChatEvalModel, step: string, fetch: Fetch): JudgeModel {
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
        fetch,
        step,
      });
    case "anthropic":
      return anthropicModel({ apiKey: model.apiKey, slug: model.model, fetch, step });
  }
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

/** An amount in dollars, as the estimate and the cap print it. */
export const usd = (amount: number) => `$${amount.toFixed(3)}`;

/** One paid model's part in the estimate: what it does, how many calls, at what price. */
type Part = { model: ChatEvalModel; role: "answer" | "grader"; calls: number; price: Price };

const perMillion = (perToken: number) => `$${(perToken * 1_000_000).toFixed(2)}`;

/**
 * The estimate's printed lines and its total, for `parts` (each paid model's calls) with `spentUsd` already in the
 * results file. Throws, before any paid call, when the total could pass CHAT_EVAL_PAID_CAP_USD.
 */
export function estimate(parts: readonly Part[], spentUsd: number): string[] {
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
    `estimate by key: Anthropic ${usd(byKey("anthropic"))}, OpenRouter ${usd(byKey("openrouter"))}, ` +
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
 * What a paid call cost: OpenRouter's stated cost; for Anthropic's, its stated tokens at the listed price; otherwise,
 * and for a failure that may have been billed, its estimated cost. A local call, or a failure not billed, costs 0.
 */
export function callCostUsd(
  model: ChatEvalModel,
  price: Price | undefined,
  outcome: { usage: ModelUsage | undefined } | { error: unknown },
): number {
  if (model.provider === "local" || price === undefined) return 0;
  if ("error" in outcome) return mayBeBilled(outcome.error) ? callEstimateUsd(price) : 0;
  const { inputTokens, outputTokens, costUsd } = outcome.usage ?? {};
  if (model.provider === "openrouter" && costUsd !== undefined) return costUsd;
  if (model.provider === "anthropic" && inputTokens !== undefined && outputTokens !== undefined)
    return inputTokens * price.inputUsd + outputTokens * price.outputUsd;
  return callEstimateUsd(price);
}
