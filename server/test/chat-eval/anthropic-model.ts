// The chat eval's Anthropic model (spec #1072, slice 1c-i, #1082): a JudgeModel on Anthropic's Messages API, called
// with WARDEN_EVAL_ANTHROPIC_API_KEY for an `anthropic/` model when that key is set (the owner's rule; the eval only,
// the live chat stays on OpenRouter). Raw HTTP through `callJson`, as every other model call here is, so a test fakes it at the
// fetch boundary. A call that times out, loses its connection, answers non-2xx, answers no text or stops at its
// max_tokens throws ModelCallFailed naming the call, never the key, the prompt or the answer. A call refused as out of
// credit throws AnthropicOutOfCredit, and `switchingAnthropicModel` makes it again on the backup key (#1137).
import { z } from "zod";
import { CallFailed, callJson, failureCode, timedOut, type Fetch } from "../../src/http-call.ts";
import {
  answeredStatus,
  JUDGE_CALL_TIMEOUT_MS,
  ModelCallFailed,
  type JudgeModel,
  type ModelUsage,
} from "../../src/modules/guard/judge-model.ts";
import type { AnthropicKey } from "./settings.ts";

/** Anthropic's Messages API. */
export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";

/**
 * The API version each call names (`anthropic-version`): the latest, which Anthropic's versioning page
 * (platform.claude.com/docs/en/api/versioning) recommends; 2023-06-01 is still served. It drops `temperature`, `top_p`
 * and `top_k`, which no call here sends (#1102).
 */
const ANTHROPIC_VERSION = "2026-10-21";

/**
 * How hard each call thinks (`output_config.effort`): low, as an answer is a short paragraph and a verdict shorter.
 * Haiku and Sonnet 5.5 think adaptively by default, and thinking is billed as output within `max_tokens`.
 */
const EFFORT = "low";

/**
 * A call Anthropic ran, and billed, that gave no answer to use: no text, or text cut off at its `max_tokens`. It holds
 * the usage the answer stated, so the run charges what was billed rather than an estimate. Retried on a rerun.
 */
export class BilledCallFailed extends ModelCallFailed {
  override name = "BilledCallFailed";
  readonly usage: ModelUsage | undefined;
  constructor(message: string, usage: ModelUsage | undefined) {
    super(message);
    this.usage = usage;
  }
}

/**
 * Anthropic's billing error: its errors page (platform.claude.com/docs/en/api/errors) documents it as a 402 whose
 * `error.type` is `billing_error`. Either one marks the answer.
 */
const BILLING_STATUS = 402;
const BillingError = z.object({ error: z.object({ type: z.literal("billing_error") }) });

/**
 * The older form of it, still seen from an out-of-credit key: a 400 whose `error.message` says the credit balance is too
 * low ("Your credit balance is too low to access the Anthropic API…"). Any other 400 is a failed call, as before.
 */
const BAD_REQUEST_STATUS = 400;
const CreditTooLow = z.object({
  error: z.object({ message: z.string().regex(/credit balance is too low/i) }),
});

/** Whether a non-2xx answer says the key's account is out of credit. */
const outOfCredit = (status: number, body: unknown) =>
  status === BILLING_STATUS ||
  BillingError.safeParse(body).success ||
  (status === BAD_REQUEST_STATUS && CreditTooLow.safeParse(body).success);

/**
 * Anthropic answered its billing error (#1137): the key's account is out of credit. Not billed, and not retried on the
 * same key; the run switches to the backup key, or stops (`runChatEval`).
 */
export class AnthropicOutOfCredit extends ModelCallFailed {
  override name = "AnthropicOutOfCredit";
  constructor(step: string, status: number) {
    super(`${step} answered ${status}: the key is out of credit`, { retry: false, billed: false });
  }
}

/**
 * Which Anthropic key a run's calls are on (#1137), shared by every Anthropic model in it: `on` and its `apiKey`, the
 * `backup` to switch to (none once switched, or when the run started on the backup), the key that ran out of credit
 * with no backup left (`outOfCredit`, for the run to stop at), and what to do as it switches (`onSwitch`). Never printed.
 */
export type AnthropicKeyState = {
  on: AnthropicKey;
  apiKey: string;
  backup: string | undefined;
  outOfCredit: AnthropicKey | undefined;
  onSwitch: () => void;
};

/**
 * `anthropicModel` on `state`'s key: a call refused as out of credit (AnthropicOutOfCredit) on the first key, with a
 * backup to switch to, switches every model sharing `state` to the backup and is made again on it. Refused with no
 * backup left, it marks `state.outOfCredit` and throws. Throws, before any call, at a slug the table doesn't hold.
 */
export function switchingAnthropicModel({
  state,
  ...model
}: Omit<Parameters<typeof anthropicModel>[0], "apiKey"> & {
  state: AnthropicKeyState;
}): JudgeModel {
  const checked = anthropicModel({ ...model, apiKey: state.apiKey });
  return {
    model: checked.model,
    paid: checked.paid,
    async complete(messages, schema) {
      for (;;) {
        try {
          return await anthropicModel({ ...model, apiKey: state.apiKey }).complete(
            messages,
            schema,
          );
        } catch (error) {
          if (!(error instanceof AnthropicOutOfCredit)) throw error;
          if (state.on === "backup" || state.backup === undefined) {
            state.outOfCredit = state.on;
            throw error;
          }
          state.on = "backup";
          state.apiKey = state.backup;
          state.backup = undefined;
          state.onSwitch();
        }
      }
    },
  };
}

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
 * (`ANTHROPIC_MODEL_IDS`) doesn't hold. Each call asks for at most `maxTokens` (thinking and text) at low effort. The
 * messages' system prompt goes in `system`; a schema asks for JSON output in its shape (`output_config.format`). Its
 * answers state tokens, not cost: the run prices them. `step` names the call in its failures.
 */
export function anthropicModel({
  apiKey,
  slug,
  maxTokens,
  fetch = globalThis.fetch,
  timeoutMs = JUDGE_CALL_TIMEOUT_MS,
  step,
}: {
  apiKey: string;
  slug: string;
  maxTokens: number;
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
              max_tokens: maxTokens,
              ...(system === "" ? {} : { system }),
              messages: messages
                .filter(({ role }) => role === "user")
                .map(({ content }) => ({ role: "user", content })),
              output_config: {
                effort: EFFORT,
                ...(schema === undefined
                  ? {}
                  : { format: { type: "json_schema", schema: schema.schema } }),
              },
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
      if (!answer.ok) {
        if (outOfCredit(answer.status, answer.body))
          throw new AnthropicOutOfCredit(step, answer.status);
        throw answeredStatus(step, answer.status);
      }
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
      if (text.trim() === "") throw new BilledCallFailed(`${step} answered no text`, usage);
      if (message.success && message.data.stop_reason === "max_tokens")
        throw new BilledCallFailed(`${step} stopped at its ${maxTokens}-token limit`, usage);
      return { refusal: false, content: text, ...stated };
    },
  };
}
