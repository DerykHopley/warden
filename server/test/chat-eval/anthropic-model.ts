// The chat eval's Anthropic model (spec #1072, slice 1c-i, #1082): a JudgeModel on Anthropic's Messages API, called
// with ANTHROPIC_API_KEY for an `anthropic/` model when that key is set (the owner's rule; the eval only, the live chat
// stays on OpenRouter). Raw HTTP through `callJson`, as every other model call here is, so a test fakes it at the
// fetch boundary. A call that times out, loses its connection, answers non-2xx or answers no text throws
// ModelCallFailed naming the call, never the key, the prompt or the answer.
import { z } from "zod";
import { CallFailed, callJson, failureCode, timedOut, type Fetch } from "../../src/http-call.ts";
import {
  answeredStatus,
  JUDGE_CALL_TIMEOUT_MS,
  ModelCallFailed,
  type JudgeModel,
  type ModelUsage,
} from "../../src/modules/guard/judge-model.ts";

/** Anthropic's Messages API. */
export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";

/** The API version each call names (`anthropic-version`). */
const ANTHROPIC_VERSION = "2026-10-21";

/** The most an answer may hold, in tokens: an Ask Warden answer is a short paragraph, a verdict shorter. */
const MAX_TOKENS = 4096;

/**
 * Each paid model the eval may send to Anthropic directly: its OpenRouter slug, which the run names it by, and
 * Anthropic's model id, from Anthropic's models overview (aliases, with no date suffix).
 */
export const ANTHROPIC_MODEL_IDS: Readonly<Record<string, string>> = {
  "anthropic/claude-haiku-5.5": "claude-haiku-5-5",
  "anthropic/claude-sonnet-5.5": "claude-sonnet-5-5",
};

/** The part of a Messages answer the eval reads: its text blocks, why it stopped and its usage. */
const Message = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  stop_reason: z.string().nullish(),
  usage: z.unknown().optional(),
});

const count = z.number().int().nonnegative().optional().catch(undefined);

/** A usage block's token counts, each kept only when it is a count: a bad field never fails the answer. */
const Usage = z.object({ input_tokens: count, output_tokens: count }).optional().catch(undefined);

function readUsage(usage: unknown): ModelUsage | undefined {
  const parsed = Usage.parse(usage);
  if (parsed === undefined) return undefined;
  return {
    ...(parsed.input_tokens === undefined ? {} : { inputTokens: parsed.input_tokens }),
    ...(parsed.output_tokens === undefined ? {} : { outputTokens: parsed.output_tokens }),
  };
}

/**
 * The model behind `slug` on Anthropic's Messages API, with `apiKey`. Throws, before any call, at a slug the table
 * (`ANTHROPIC_MODEL_IDS`) doesn't hold. The messages' system prompt goes in `system`; a schema asks for JSON output in
 * its shape (`output_config.format`). Its answers state tokens, not cost: the run prices them. `step` names the call in
 * its failures.
 */
export function anthropicModel({
  apiKey,
  slug,
  fetch = globalThis.fetch,
  timeoutMs = JUDGE_CALL_TIMEOUT_MS,
  step,
}: {
  apiKey: string;
  slug: string;
  fetch?: Fetch;
  timeoutMs?: number;
  step: string;
}): JudgeModel {
  const id = ANTHROPIC_MODEL_IDS[slug];
  if (id === undefined)
    throw new Error(
      `${slug} isn't in the chat eval's Anthropic model table (ANTHROPIC_MODEL_IDS): add its Anthropic model id`,
    );
  return {
    model: slug,
    paid: true,
    async complete(messages, schema) {
      const system = messages
        .filter(({ role }) => role === "system")
        .map(({ content }) => content)
        .join("\n\n");
      let answer;
      try {
        answer = await callJson(fetch, {
          step,
          url: ANTHROPIC_MESSAGES_URL,
          init: {
            method: "POST",
            headers: {
              "x-api-key": apiKey,
              "anthropic-version": ANTHROPIC_VERSION,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: id,
              max_tokens: MAX_TOKENS,
              ...(system === "" ? {} : { system }),
              messages: messages
                .filter(({ role }) => role === "user")
                .map(({ content }) => ({ role: "user", content })),
              ...(schema === undefined
                ? {}
                : { output_config: { format: { type: "json_schema", schema: schema.schema } } }),
            }),
          },
          timeoutMs,
        });
      } catch (error) {
        if (!(error instanceof CallFailed)) throw error;
        const cause = error.cause;
        throw new ModelCallFailed(
          timedOut(cause)
            ? error.message
            : `${step} failed: ${failureCode(cause) ?? (cause instanceof Error ? cause.name : "an error")}`,
        );
      }
      if (!answer.ok) throw answeredStatus(step, answer.status);
      const message = Message.safeParse(answer.body);
      const usage = message.success ? readUsage(message.data.usage) : undefined;
      const stated = usage === undefined ? {} : { usage };
      if (message.success && message.data.stop_reason === "refusal")
        return { refusal: true, ...stated };
      const text = message.success
        ? message.data.content
            .flatMap((block) =>
              block.type === "text" && block.text !== undefined ? [block.text] : [],
            )
            .join("")
        : "";
      if (text.trim() === "") throw new ModelCallFailed(`${step} answered no text`);
      return { refusal: false, content: text, ...stated };
    },
  };
}
