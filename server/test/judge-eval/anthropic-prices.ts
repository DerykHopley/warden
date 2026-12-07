// What the Judge eval's calls on Anthropic's API cost (#556): Anthropic's answers state tokens, not cost, so each call is
// priced here from a fixed table of Anthropic's first-party prices, never from OpenRouter's models list, as a run on the
// Anthropic key makes no OpenRouter call of any kind.
import { JUDGE_RUN_CALL_BUDGET } from "../../src/modules/guard/judge.ts";
import type { ChatMessage, ModelUsage } from "../../src/modules/guard/judge-model.ts";
import { JUDGE_INPUT_TOKEN_CAP } from "../../src/modules/guard/judge-prompt.ts";
import { VERDICT_JSON_SCHEMA } from "../../src/modules/guard/judge-verdict.ts";
import type { Price } from "../chat-eval/paid.ts";

/**
 * The most each Anthropic call may answer, in tokens (`max_tokens`, thinking and text together): 8,192. The Judge's
 * answer is a short JSON verdict (a one- or two-sentence summary per broken Rule), about 600 to 2,000 tokens with its
 * low-effort thinking (#556's estimate), so this leaves about four times the top of that. The Judge's own call on
 * OpenRouter sends no limit; Anthropic's API needs one, and the models' 128K ceiling would charge a call that states no
 * usage (a 5xx, a timeout) $2.56 on Opus, two of them over half the $5 cap. An answer cut off here is saved as an
 * error and retried on the next pass.
 */
export const ANTHROPIC_MAX_TOKENS = 8_192;

const perMillion = (inputUsd: number, outputUsd: number): Price => ({
  inputUsd: inputUsd / 1e6,
  outputUsd: outputUsd / 1e6,
});

/**
 * Anthropic's first-party prices, in US dollars per token, for each model the eval may send to Anthropic's API (by its
 * OpenRouter slug): input, then output (thinking included), from Anthropic's pricing page.
 */
export const ANTHROPIC_PRICES: Readonly<Record<string, Price>> = {
  "anthropic/claude-haiku-5.5": perMillion(0.1, 0.5),
  "anthropic/claude-sonnet-5.5": perMillion(2, 10),
  "anthropic/claude-opus-5.5": perMillion(4, 20),
};

/** `slug`'s price; throws, naming the slug and the table, at one the table doesn't hold. */
export function anthropicPrice(slug: string): Price {
  const price = ANTHROPIC_PRICES[slug];
  if (price === undefined)
    throw new Error(
      `${slug} has no price in the Judge eval's Anthropic price table (ANTHROPIC_PRICES): add Anthropic's price`,
    );
  return price;
}

/** What a call sent: its messages, and the schema its answer was asked for in. */
export type AnthropicRequest = {
  messages: readonly ChatMessage[];
  schema?: { name: string; schema: Record<string, unknown> };
};

/**
 * One call's cost at `price`: its stated input and output tokens (`usage`). A count it didn't state is taken at the
 * most it could be: output at ANTHROPIC_MAX_TOKENS, input at one token for each UTF-8 byte of the messages and the
 * schema (a token holds at least a byte). The few tokens Anthropic adds around a structured-output request aren't
 * counted; the input bound, a token a byte against Anthropic's several bytes a token, covers them many times over.
 * Anthropic's errors and pricing pages don't say an errored call (a 5xx, a 408) isn't billed, so the harness charges
 * one that may have run (`mayBeBilled`) at this bound too.
 */
export function anthropicCallUsd(
  price: Price,
  usage: ModelUsage | undefined,
  { messages, schema }: AnthropicRequest,
): number {
  const sentBytes = () =>
    messages.reduce((total, { content }) => total + Buffer.byteLength(content), 0) +
    (schema === undefined ? 0 : Buffer.byteLength(JSON.stringify(schema.schema)));
  const input = usage?.inputTokens ?? sentBytes();
  const output = usage?.outputTokens ?? ANTHROPIC_MAX_TOKENS;
  return input * price.inputUsd + output * price.outputUsd;
}

/**
 * The Judge's largest request, as `anthropicCallUsd` counts a call that stated no usage: a prompt at
 * JUDGE_INPUT_TOKEN_CAP's most bytes (the Judge keeps its prompt's bytes divided by 3 within that cap, `promptTokens`;
 * a prompt of the one newest event, kept whatever its size, is under it too, as an event's text is cut to 4,000
 * characters), and the verdict schema.
 */
const LARGEST_JUDGE_REQUEST: AnthropicRequest = {
  messages: [{ role: "user", content: "x".repeat(3 * JUDGE_INPUT_TOKEN_CAP) }],
  schema: { name: "judge_verdict", schema: VERDICT_JSON_SCHEMA },
};

/**
 * The most one case on Anthropic may cost at `price`, before it runs: each of the run's JUDGE_RUN_CALL_BUDGET calls
 * sending the Judge's largest request and stating no usage, so charged its whole ANTHROPIC_MAX_TOKENS. The harness
 * takes a case not yet run at this, so it stops before a case that could pass the cap.
 */
export const anthropicCaseWorstUsd = (price: Price): number =>
  JUDGE_RUN_CALL_BUDGET * anthropicCallUsd(price, undefined, LARGEST_JUDGE_REQUEST);
