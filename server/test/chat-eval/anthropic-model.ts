// The chat eval's Anthropic model (spec #1072, slice 1c-i, #1082): a JudgeModel on Anthropic's Messages API, called
// with WARDEN_EVAL_ANTHROPIC_API_KEY for an `anthropic/` model when that key is set (the owner's rule; the eval only,
// the live chat stays on OpenRouter). The Judge's eval calls through it too (#556). Raw HTTP through `callJson`, as every other model call here is, so a test fakes it at the
// fetch boundary. A call that times out, loses its connection, answers non-2xx, answers no text or stops at its
// max_tokens throws ModelCallFailed naming the call, never the key, the prompt or the answer. A call refused as out of
// credit throws AnthropicOutOfCredit, and `switchingAnthropicModel` makes it again on the backup key (#1137).
import { z } from "zod";
import { CallFailed, callJson, failureCode, timedOut, type Fetch } from "../../src/http-call.ts";
import { CHAT_TOOLS, type AgentCall } from "../../src/modules/chat/chat-agent.ts";
import {
  answeredStatus,
  JUDGE_CALL_TIMEOUT_MS,
  ModelCallFailed,
  type AgentMessage,
  type JudgeModel,
  type ModelUsage,
  type ToolCall,
} from "../../src/modules/guard/judge-model.ts";
import type { AnthropicKey } from "./anthropic-keys.ts";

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
  constructor(message: string, usage: ModelUsage | undefined) {
    super(message, { usage });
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
    complete: (messages, schema) =>
      onStateKey(state, (apiKey) =>
        anthropicModel({ ...model, apiKey }).complete(messages, schema),
      ),
  };
}

/**
 * `attempt` on `state`'s key: refused as out of credit (AnthropicOutOfCredit) on the first key, with a backup to switch
 * to, it switches `state` to the backup and is made again on it; with no backup left, it marks `state.outOfCredit` and
 * throws.
 */
async function onStateKey<T>(
  state: AnthropicKeyState,
  attempt: (apiKey: string) => Promise<T>,
): Promise<T> {
  for (;;) {
    try {
      return await attempt(state.apiKey);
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
}

/**
 * Each paid model the eval may send to Anthropic directly: its OpenRouter slug, which the run names it by, and
 * Anthropic's model id, from Anthropic's models overview (aliases, with no date suffix).
 */
export const ANTHROPIC_MODEL_IDS: Readonly<Record<string, string>> = {
  "anthropic/claude-haiku-5.5": "claude-haiku-5-5",
  "anthropic/claude-sonnet-5.5": "claude-sonnet-5-5",
  "anthropic/claude-opus-5.5": "claude-opus-5-5",
};

/**
 * The part of a Messages answer the eval reads: its blocks (text, and a tool_use block's id and name), why it stopped
 * and its usage. Each block keeps every field it came with, so an agent's turn goes back as it was answered.
 */
const Message = z.object({
  content: z.array(
    z.looseObject({
      type: z.string(),
      text: z.string().optional(),
      id: z.string().optional(),
      name: z.string().optional(),
    }),
  ),
  stop_reason: z.string().nullish(),
  usage: z.unknown().optional(),
});

type Message = z.infer<typeof Message>;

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
  const id = modelId(slug);
  return {
    model: slug,
    paid: true,
    async complete(messages, schema) {
      const answer = await postMessages({
        apiKey,
        fetch,
        timeoutMs,
        step,
        body: {
          model: id,
          max_tokens: maxTokens,
          ...systemOf(messages),
          messages: messages
            .filter(({ role }) => role === "user")
            .map(({ content }) => ({ role: "user", content })),
          output_config: {
            effort: EFFORT,
            ...(schema === undefined
              ? {}
              : { format: { type: "json_schema", schema: schema.schema } }),
          },
        },
      });
      const { usage, stated } = usageOf(answer);
      if (answer?.stop_reason === "refusal") return { refusal: true, ...stated };
      const text = textOf(answer);
      if (text.trim() === "") throw new BilledCallFailed(`${step} answered no text`, usage);
      if (answer?.stop_reason === "max_tokens")
        throw new BilledCallFailed(`${step} stopped at its ${maxTokens}-token limit`, usage);
      return { refusal: false, content: text, ...stated };
    },
  };
}

/** Anthropic's model id for `slug`; throws naming a slug the table (`ANTHROPIC_MODEL_IDS`) doesn't hold. */
function modelId(slug: string): string {
  const id = ANTHROPIC_MODEL_IDS[slug];
  if (id === undefined)
    throw new Error(
      `${slug} isn't in the chat eval's Anthropic model table (ANTHROPIC_MODEL_IDS): add its Anthropic model id`,
    );
  return id;
}

/** The messages' system prompts, joined, as the request's `system`; none when they hold none. */
function systemOf(messages: readonly { role: string; content: string }[]) {
  const system = messages
    .filter(({ role }) => role === "system")
    .map(({ content }) => content)
    .join("\n\n");
  return system === "" ? {} : { system };
}

/** An answer's usage, and the field that states it on a ModelAnswer (none when it stated none). */
function usageOf(answer: Message | undefined) {
  const usage = answer === undefined ? undefined : readUsage(answer.usage);
  return { usage, stated: usage === undefined ? {} : { usage } };
}

/** An answer's text blocks, joined; empty for an answer that isn't a Messages answer. */
const textOf = (answer: Message | undefined) =>
  (answer?.content ?? [])
    .flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : []))
    .join("");

/**
 * One request to the Messages API with `apiKey` and `body`: the answer, or undefined when it isn't a Messages answer.
 * Throws ModelCallFailed naming `step` at a timeout, a lost connection or a non-2xx, and AnthropicOutOfCredit at the
 * billing error; never the key.
 */
async function postMessages({
  apiKey,
  fetch,
  timeoutMs,
  step,
  body,
}: {
  apiKey: string;
  fetch: Fetch;
  timeoutMs: number;
  step: string;
  body: Record<string, unknown>;
}): Promise<Message | undefined> {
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
        body: JSON.stringify(body),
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
  return message.success ? message.data : undefined;
}

/** Each request's tools (#1170): CHAT_TOOLS, each with its name, its description and an empty object input schema. */
export const ANTHROPIC_TOOLS = CHAT_TOOLS.map(({ name, description }) => ({
  name,
  description,
  input_schema: { type: "object", properties: {} },
}));

/**
 * The agent's messages as the Messages API takes them (#1170): the system prompts apart; a user message as its text;
 * an assistant turn as the blocks Anthropic answered for it (`answered`, by its first tool call's id), thinking
 * included, or, for a turn it holds none for, its text and tool_use blocks; and each run of tool messages as one user
 * turn of tool_result blocks, each holding its call's id.
 */
function wireMessages(
  messages: readonly AgentMessage[],
  answered: ReadonlyMap<string, readonly unknown[]>,
): Record<string, unknown>[] {
  const wire: Record<string, unknown>[] = [];
  for (const message of messages) {
    switch (message.role) {
      case "system":
        break;
      case "user":
        wire.push({ role: "user", content: message.content });
        break;
      case "assistant":
        wire.push({
          role: "assistant",
          content: answered.get(message.toolCalls[0]?.id ?? "") ?? [
            ...(message.content === "" ? [] : [{ type: "text", text: message.content }]),
            ...message.toolCalls.map(({ id, name }) => ({ type: "tool_use", id, name, input: {} })),
          ],
        });
        break;
      case "tool": {
        const result = {
          type: "tool_result",
          tool_use_id: message.toolCallId,
          content: message.content,
        };
        const held = wire.at(-1);
        if (held?.role === "user" && Array.isArray(held.content))
          (held.content as unknown[]).push(result);
        else wire.push({ role: "user", content: [result] });
        break;
      }
    }
  }
  return wire;
}

/**
 * The agent's call (`AgentCall`, #1170) on Anthropic's Messages API for `slug`, on `state`'s key, switching to the
 * backup as `switchingAnthropicModel` does. Each request is sent as `anthropicModel` sends one (version, low effort,
 * `maxTokens`), plus CHAT_TOOLS with empty input schemas, and tool choice "none" when the agent marks the call last.
 * An assistant turn goes back as the blocks Anthropic answered for it, thinking included: its docs ask for a tool-using
 * turn's thinking blocks unchanged. Its answer's tool_use blocks are its tool calls (the input as JSON text), its text
 * blocks its content, and a refusal stop a refusal. Throws BilledCallFailed, with the usage it stated, at an answer with
 * no text and no tool call, at a tool_use block with no id or name, and at a stop at its max_tokens; otherwise fails as
 * `anthropicModel` does. Throws, before
 * any call, at a slug the table doesn't hold.
 */
export function anthropicAgentCall({
  state,
  slug,
  maxTokens,
  fetch = globalThis.fetch,
  timeoutMs = JUDGE_CALL_TIMEOUT_MS,
  step,
}: {
  state: AnthropicKeyState;
  slug: string;
  maxTokens: number;
  fetch?: Fetch;
  timeoutMs?: number;
  step: string;
}): AgentCall {
  const id = modelId(slug);
  /** Each tool-using answer's blocks, as answered, by its first tool call's id. */
  const answered = new Map<string, readonly unknown[]>();
  return async (messages, options) => {
    const body = {
      model: id,
      max_tokens: maxTokens,
      ...systemOf(messages),
      messages: wireMessages(messages, answered),
      tools: ANTHROPIC_TOOLS,
      ...(options.toolChoice === "none" ? { tool_choice: { type: "none" } } : {}),
      output_config: { effort: EFFORT },
    };
    const answer = await onStateKey(state, (apiKey) =>
      postMessages({ apiKey, fetch, timeoutMs, step, body }),
    );
    const { usage, stated } = usageOf(answer);
    if (answer?.stop_reason === "refusal") return { refusal: true, ...stated };
    const text = textOf(answer);
    const toolUses = (answer?.content ?? []).filter(({ type }) => type === "tool_use");
    // Its blocks go back unchanged on the next call, and Anthropic refuses a tool_use block with no tool_result: one
    // with no id or name to answer by fails the call rather than going back unanswered.
    if (toolUses.some(({ id, name }) => id === undefined || name === undefined))
      throw new BilledCallFailed(`${step} answered a tool_use block with no id or name`, usage);
    const toolCalls: ToolCall[] = toolUses.map((block) => ({
      id: block.id!,
      name: block.name!,
      arguments: JSON.stringify(block.input ?? {}),
    }));
    if (text.trim() === "" && toolCalls.length === 0)
      throw new BilledCallFailed(`${step} answered no text`, usage);
    if (answer?.stop_reason === "max_tokens")
      throw new BilledCallFailed(`${step} stopped at its ${maxTokens}-token limit`, usage);
    if (toolCalls.length === 0) return { refusal: false, content: text, ...stated };
    answered.set(toolCalls[0]!.id, answer!.content);
    return { refusal: false, content: text, toolCalls, ...stated };
  };
}
