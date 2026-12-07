// What the Judge eval's calls on Anthropic's API cost (#556): Anthropic's answers state tokens, not cost, so each call is
// priced here from a fixed table of Anthropic's first-party prices, never from OpenRouter's models list, as a run on the
// Anthropic key makes no OpenRouter call of any kind.
import type { ChatMessage, ModelUsage } from "../../src/modules/guard/judge-model.ts";
import type { Price } from "../chat-eval/paid.ts";

/**
 * The most each Anthropic call may answer, in tokens (`max_tokens`, thinking and text together). The Judge's own call
 * sends no limit, so the model's own ceiling applies; Anthropic's API needs one, so the eval asks for that ceiling:
 * 128K output tokens on Haiku, Sonnet and Opus 5.5 (Anthropic's models overview).
 */
export const ANTHROPIC_MAX_TOKENS = 128_000;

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
 * counted; the output bound, 128K tokens against a Judge answer's estimated 600 to 2,000, covers them many times over.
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
